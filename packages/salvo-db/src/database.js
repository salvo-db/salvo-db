import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { homedir } from "node:os";
import { mkdir, open, readFile, rename, truncate, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

export const MAX_KEY_BYTES = 1024;
const ENCRYPTION_KEY_BYTES = 32;
const GCM_NONCE_BYTES = 12;
const GCM_TAG_BYTES = 16;
const RECORD_AAD_PREFIX = Buffer.from("salvo-db-record-v2:");
const KEY_REF_TYPE = "salvo-db-key-ref";
const KEY_REF_VERSION = 1;
const KEY_FETCH_TIMEOUT_MS = 5000;

export class CorruptDatabaseError extends Error {
  constructor(line, reason, cause) {
    super(
      `Invalid SALVO DB record at line ${line}: ${reason}`,
      cause === undefined ? undefined : { cause },
    );
    this.name = "CorruptDatabaseError";
  }
}

export class DatabaseClosedError extends Error {
  constructor() {
    super("This SALVO DB file is closing or has closed.");
    this.name = "DatabaseClosedError";
  }
}

export class DatabaseWriteError extends Error {
  constructor(cause) {
    super(
      "The write could not be confirmed. Close and reopen the database before continuing.",
      { cause },
    );
    this.name = "DatabaseWriteError";
  }
}

export class EncryptionKeyMissingError extends Error {
  constructor(keyPath, cause) {
    super(
      `No encryption key was found at ${JSON.stringify(keyPath)}. Run "salvo-db init" or configure SALVO_DB_KEY_FILE.`,
      { cause },
    );
    this.name = "EncryptionKeyMissingError";
  }
}

export class EncryptionKeyUnavailableError extends Error {
  constructor(keyPath, cause) {
    const detail = cause instanceof Error && cause.message ? ` (${cause.message})` : "";
    super(
      `The encryption key at ${JSON.stringify(keyPath)} is missing, changed, or unavailable; database access is locked${detail}. Restore the matching key source and reopen the database.`,
      { cause },
    );
    this.name = "EncryptionKeyUnavailableError";
  }
}

export class FileDatabase {
  #file;
  #encryptionKey;
  #keyPath;
  #keySource;
  #sequence;
  #values = new Map();
  #pendingWrites = Promise.resolve();
  #closing = false;
  #closed = false;
  #failed;
  #locked;
  #closePromise;

  constructor(databasePath, file, keyPath, encryptionKey, keySource, recoveredValues, sequence) {
    this.databasePath = databasePath;
    this.#file = file;
    this.#keyPath = keyPath;
    this.#encryptionKey = encryptionKey;
    this.#keySource = keySource;
    this.#values = recoveredValues;
    this.#sequence = sequence;
  }

  static async open(filePath, options = {}) {
    const databasePath = resolveDatabasePath(filePath, options);
    await mkdir(dirname(databasePath), { recursive: true });

    const keyPath = resolveKeyPath(databasePath, options.keyPath);
    const { encryptionKey, keySource } = await loadEncryptionKey(keyPath);
    try {
      const recovered = await recover(databasePath, encryptionKey);
      await verifyKeySource(keyPath, encryptionKey, keySource);
      const file = await open(databasePath, "a+");
      return new FileDatabase(
        databasePath,
        file,
        keyPath,
        encryptionKey,
        keySource,
        recovered.values,
        recovered.sequence,
      );
    } catch (error) {
      encryptionKey.fill(0);
      throw error;
    }
  }

  static async initializeKey(filePath, options = {}) {
    const databasePath = resolveDatabasePath(filePath, options);
    const keyPath = resolveKeyPath(databasePath, options.keyPath);
    const containsEncryptedRecords = await databaseContainsEncryptedRecords(databasePath);
    const importFrom = options.importFrom;
    const splitKey = options.splitKey;
    if (importFrom === undefined && splitKey === undefined && containsEncryptedRecords) {
      throw new Error(
        "This database already contains encrypted records. Restore its original key or provide a matching key; refusing to generate a replacement.",
      );
    }
    if (importFrom !== undefined && (typeof importFrom !== "string" || importFrom.length === 0)) {
      throw new TypeError("importFrom must be a non-empty path.");
    }
    if (splitKey !== undefined && (typeof splitKey !== "object" || splitKey === null || Array.isArray(splitKey))) {
      throw new TypeError("splitKey must be an object.");
    }
    if (importFrom !== undefined && splitKey !== undefined) {
      throw new TypeError("importFrom and splitKey cannot be combined.");
    }

    let encryptionKey;
    let keySource;
    let sourcePath;
    if (splitKey !== undefined) {
      keySource = normalizeSplitKeyReference(splitKey);
      encryptionKey = await fetchSplitKey(keySource, keyPath);
    } else {
      sourcePath = importFrom === undefined ? undefined : resolve(importFrom);
      encryptionKey =
        sourcePath === undefined
          ? randomBytes(ENCRYPTION_KEY_BYTES)
          : validateEncryptionKey(await readFile(sourcePath), sourcePath);
      keySource = { kind: "local" };
    }

    try {
      if (containsEncryptedRecords) {
        try {
          await recover(databasePath, encryptionKey);
        } catch (error) {
          if (
            error instanceof CorruptDatabaseError &&
            /record authentication failed/.test(error.message)
          ) {
            throw new Error(
              "The provided key does not authenticate this encrypted database; no key was installed.",
              { cause: error },
            );
          }
          throw error;
        }
      }

      if (sourcePath !== undefined && isSamePath(sourcePath, keyPath)) {
        return keyPath;
      }

      await saveNewKeyMaterial(keyPath, encryptionKey, keySource);
      return keyPath;
    } finally {
      encryptionKey.fill(0);
    }
  }

  async countEntries() {
    await this.#assertKeyFileCurrent();
    return this.#values.size;
  }

  async listKeys() {
    await this.#assertKeyFileCurrent();
    return Array.from(this.#values.keys()).sort();
  }

  async get(key) {
    await this.#assertKeyFileCurrent();
    assertKey(key);
    const value = this.#values.get(key);
    return value === undefined ? undefined : Buffer.from(value);
  }

  async put(key, value) {
    this.#assertOperational();
    assertKey(key);
    assertValue(value);

    const stableValue = Buffer.from(value);
    return this.#enqueue(async () => {
      await this.#assertKeyFileCurrent();
      const record = {
        version: 1,
        op: "put",
        key,
        value: stableValue.toString("base64"),
      };
      await this.#append(record);
      this.#values.set(key, stableValue);
    }).catch((error) => {
      stableValue.fill(0);
      throw error;
    });
  }

  async putIfAbsent(key, value) {
    this.#assertOperational();
    assertKey(key);
    assertValue(value);

    const stableValue = Buffer.from(value);
    return this.#enqueue(async () => {
      await this.#assertKeyFileCurrent();
      if (this.#values.has(key)) {
        stableValue.fill(0);
        return false;
      }

      await this.#append({
        version: 1,
        op: "put",
        key,
        value: stableValue.toString("base64"),
      });
      this.#values.set(key, stableValue);
      return true;
    }).catch((error) => {
      stableValue.fill(0);
      throw error;
    });
  }

  // Atomic compare-and-set. `matches` is evaluated inside the serialized write
  // queue against the current value (or undefined when the key is absent), so a
  // concurrent read-modify-write cannot interleave between the check and append.
  async putIf(key, value, matches) {
    this.#assertOperational();
    assertKey(key);
    assertValue(value);
    if (typeof matches !== "function") {
      throw new TypeError("matches must be a function.");
    }

    const stableValue = Buffer.from(value);
    return this.#enqueue(async () => {
      await this.#assertKeyFileCurrent();
      const current = this.#values.get(key);
      const matched = matches(current === undefined ? undefined : Buffer.from(current));
      if (matched !== true) {
        stableValue.fill(0);
        return false;
      }

      await this.#append({
        version: 1,
        op: "put",
        key,
        value: stableValue.toString("base64"),
      });
      this.#values.set(key, stableValue);
      return true;
    }).catch((error) => {
      stableValue.fill(0);
      throw error;
    });
  }

  async delete(key) {
    this.#assertOperational();
    assertKey(key);

    return this.#enqueue(async () => {
      await this.#assertKeyFileCurrent();
      if (!this.#values.has(key)) {
        return false;
      }

      await this.#append({ version: 1, op: "delete", key });
      return this.#values.delete(key);
    });
  }

  close() {
    if (this.#closePromise !== undefined) {
      return this.#closePromise;
    }

    this.#closing = true;
    this.#closePromise = this.#pendingWrites.then(async () => {
      this.#closed = true;
      try {
        await this.#file.close();
      } finally {
        this.#wipeInMemoryData();
      }
    });
    return this.#closePromise;
  }

  async assertKeyAvailable() {
    await this.#assertKeyFileCurrent();
  }

  #enqueue(operation) {
    this.#assertOperational();

    const result = this.#pendingWrites.then(async () => {
      if (this.#failed !== undefined) {
        throw this.#failed;
      }
      return operation();
    });

    this.#pendingWrites = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async #append(record) {
    const sequence = this.#sequence + 1;
    const encryptedRecord = encodeEncryptedRecord(record, this.#encryptionKey, sequence);
    try {
      await this.#file.appendFile(`${JSON.stringify(encryptedRecord)}\n`, "utf8");
      await this.#file.sync();
      this.#sequence = sequence;
    } catch (error) {
      const failure = new DatabaseWriteError(error);
      this.#failed = failure;
      throw failure;
    }
  }

  #assertOperational() {
    if (this.#locked !== undefined) {
      throw this.#locked;
    }
    if (this.#failed !== undefined) {
      throw this.#failed;
    }
    if (this.#closing || this.#closed) {
      throw new DatabaseClosedError();
    }
  }

  async #assertKeyFileCurrent() {
    this.#assertOperational();
    try {
      await verifyKeySource(this.#keyPath, this.#encryptionKey, this.#keySource);
    } catch (error) {
      this.#lock(error);
    }
  }

  #lock(cause) {
    this.#locked =
      cause instanceof EncryptionKeyUnavailableError
        ? cause
        : new EncryptionKeyUnavailableError(this.#keyPath, cause);
    this.#wipeInMemoryData();
    throw this.#locked;
  }

  #wipeInMemoryData() {
    this.#encryptionKey.fill(0);
    for (const value of this.#values.values()) {
      value.fill(0);
    }
    this.#values.clear();
  }
}

function assertKey(key) {
  if (typeof key !== "string" || key.length === 0) {
    throw new TypeError("key must be a non-empty string.");
  }
  if (Buffer.byteLength(key, "utf8") > MAX_KEY_BYTES) {
    throw new RangeError(`key must not exceed ${MAX_KEY_BYTES} UTF-8 bytes.`);
  }
}

function assertValue(value) {
  if (!(value instanceof Uint8Array)) {
    throw new TypeError("value must be a Uint8Array.");
  }
}

async function recover(databasePath, encryptionKey) {
  let bytes;
  try {
    bytes = await readFile(databasePath);
  } catch (error) {
    if (isMissingFile(error)) {
      return { values: new Map(), sequence: 0 };
    }
    throw error;
  }

  const finalNewline = bytes.lastIndexOf(0x0a);
  const completeLength = finalNewline + 1;
  const values = new Map();
  let offset = 0;
  let lineNumber = 0;
  let storageVersion;
  let sequence = 0;

  while (offset < completeLength) {
    const newline = bytes.indexOf(0x0a, offset);
    lineNumber += 1;
    const lineBytes = bytes.subarray(offset, newline);
    const line = lineBytes.toString("utf8");

    if (!Buffer.from(line, "utf8").equals(lineBytes)) {
      throw new CorruptDatabaseError(lineNumber, "record is not valid UTF-8");
    }

    const stored = parseStoredRecord(line, lineNumber, encryptionKey, sequence + 1);
    if (storageVersion !== undefined && storageVersion !== stored.version) {
      throw new CorruptDatabaseError(lineNumber, "database mixes record formats");
    }
    storageVersion = stored.version;
    if (stored.version === 2) {
      sequence = stored.sequence;
    }

    const record = stored.record;
    if (record.op === "put") {
      values.set(record.key, Buffer.from(record.value, "base64"));
    } else {
      values.delete(record.key);
    }
    offset = newline + 1;
  }

  if (storageVersion === 1) {
    await migrateLegacyDatabase(databasePath, values, encryptionKey);
    sequence = values.size;
  } else if (completeLength !== bytes.length) {
    await truncate(databasePath, completeLength);
    const repairedFile = await open(databasePath, "r+");
    try {
      await repairedFile.sync();
    } finally {
      await repairedFile.close();
    }
  }

  return { values, sequence };
}

function parseStoredRecord(line, lineNumber, encryptionKey, expectedSequence) {
  let value;
  try {
    value = JSON.parse(line);
  } catch (error) {
    throw new CorruptDatabaseError(lineNumber, "record is not valid JSON", error);
  }

  if (isRecord(value) && value.version === 1) {
    return { version: 1, record: validateRecord(value, lineNumber) };
  }
  if (!isRecord(value) || value.version !== 2) {
    throw new CorruptDatabaseError(lineNumber, "record header is invalid");
  }

  if (
    !hasExactKeys(value, ["version", "sequence", "nonce", "ciphertext", "tag"]) ||
    value.sequence !== expectedSequence ||
    typeof value.nonce !== "string" ||
    typeof value.ciphertext !== "string" ||
    typeof value.tag !== "string"
  ) {
    throw new CorruptDatabaseError(lineNumber, "encrypted record fields are invalid");
  }

  const nonce = decodeBase64(value.nonce, lineNumber, "nonce");
  const ciphertext = decodeBase64(value.ciphertext, lineNumber, "ciphertext");
  const tag = decodeBase64(value.tag, lineNumber, "authentication tag");
  if (nonce.byteLength !== GCM_NONCE_BYTES || tag.byteLength !== GCM_TAG_BYTES) {
    throw new CorruptDatabaseError(lineNumber, "encrypted record nonce or tag has an invalid size");
  }

  let plaintext;
  try {
    const decipher = createDecipheriv("aes-256-gcm", encryptionKey, nonce);
    decipher.setAAD(recordAad(value.sequence));
    decipher.setAuthTag(tag);
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch (error) {
    throw new CorruptDatabaseError(lineNumber, "record authentication failed", error);
  }

  const plaintextText = plaintext.toString("utf8");
  if (!Buffer.from(plaintextText, "utf8").equals(plaintext)) {
    throw new CorruptDatabaseError(lineNumber, "decrypted record is not valid UTF-8");
  }

  let record;
  try {
    record = JSON.parse(plaintextText);
  } catch (error) {
    throw new CorruptDatabaseError(lineNumber, "decrypted record is not valid JSON", error);
  }

  return {
    version: 2,
    sequence: value.sequence,
    record: validateRecord(record, lineNumber),
  };
}

function validateRecord(value, lineNumber) {
  if (!isRecord(value) || value.version !== 1 || typeof value.key !== "string") {
    throw new CorruptDatabaseError(lineNumber, "record header is invalid");
  }

  try {
    assertKey(value.key);
  } catch (error) {
    throw new CorruptDatabaseError(lineNumber, "record key is invalid", error);
  }

  if (value.op === "put") {
    if (
      !hasExactKeys(value, ["version", "op", "key", "value"]) ||
      typeof value.value !== "string"
    ) {
      throw new CorruptDatabaseError(lineNumber, "put record fields are invalid");
    }

    decodeBase64(value.value, lineNumber, "put value");
    return { version: 1, op: "put", key: value.key, value: value.value };
  }

  if (value.op === "delete" && hasExactKeys(value, ["version", "op", "key"])) {
    return { version: 1, op: "delete", key: value.key };
  }

  throw new CorruptDatabaseError(lineNumber, "operation or fields are invalid");
}

function encodeEncryptedRecord(record, encryptionKey, sequence) {
  const nonce = randomBytes(GCM_NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey, nonce);
  cipher.setAAD(recordAad(sequence));
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(record), "utf8"),
    cipher.final(),
  ]);
  return {
    version: 2,
    sequence,
    nonce: nonce.toString("base64"),
    ciphertext: ciphertext.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
  };
}

function recordAad(sequence) {
  return Buffer.concat([RECORD_AAD_PREFIX, Buffer.from(String(sequence), "ascii")]);
}

function decodeBase64(value, lineNumber, field) {
  const decoded = Buffer.from(value, "base64");
  if (decoded.toString("base64") !== value) {
    throw new CorruptDatabaseError(lineNumber, `${field} is not canonical base64`);
  }
  return decoded;
}

async function migrateLegacyDatabase(databasePath, values, encryptionKey) {
  const temporaryPath = join(
    dirname(databasePath),
    `.${basename(databasePath)}.${randomUUID()}.tmp`,
  );
  let file;
  let renamed = false;
  try {
    file = await open(temporaryPath, "wx", 0o600);
    let sequence = 0;
    for (const [key, value] of values) {
      sequence += 1;
      const record = {
        version: 1,
        op: "put",
        key,
        value: value.toString("base64"),
      };
      await file.appendFile(
        `${JSON.stringify(encodeEncryptedRecord(record, encryptionKey, sequence))}\n`,
        "utf8",
      );
    }
    await file.sync();
    await file.close();
    file = undefined;
    await rename(temporaryPath, databasePath);
    renamed = true;
  } finally {
    if (file !== undefined) {
      await file.close();
    }
    if (!renamed) {
      try {
        await unlink(temporaryPath);
      } catch (error) {
        if (!isMissingFile(error)) {
          throw error;
        }
      }
    }
  }
}

async function loadEncryptionKey(keyPath) {
  let bytes;
  try {
    bytes = await readFile(keyPath);
  } catch (error) {
    if (isMissingFile(error)) {
      throw new EncryptionKeyMissingError(keyPath, error);
    }
    throw error;
  }

  const keySource = parseKeySource(bytes, keyPath);
  if (keySource.kind === "local") {
    return { encryptionKey: validateEncryptionKey(bytes, keyPath), keySource };
  }

  const encryptionKey = await fetchSplitKey(keySource, keyPath);
  return { encryptionKey, keySource };
}

async function saveNewKeyMaterial(keyPath, encryptionKey, keySource) {
  const content = keySource.kind === "local"
    ? encryptionKey
    : Buffer.from(JSON.stringify(serializeKeyReference(keySource)) + "\n", "utf8");
  await mkdir(dirname(keyPath), { recursive: true, mode: 0o700 });
  let file;
  try {
    file = await open(keyPath, "wx", 0o600);
  } catch (error) {
    if (isAlreadyExists(error)) {
      throw new Error(
        `An encryption key already exists at ${JSON.stringify(keyPath)}; it was not changed.`,
        { cause: error },
      );
    }
    throw error;
  }

  try {
    await file.writeFile(content);
    await file.sync();
  } catch (error) {
    await file.close();
    file = undefined;
    try {
      await unlink(keyPath);
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        "The encryption key could not be saved or its partial file removed.",
      );
    }
    throw error;
  } finally {
    if (file !== undefined) {
      await file.close();
    }
  }
}

function parseKeySource(bytes, keyPath) {
  if (bytes.byteLength === ENCRYPTION_KEY_BYTES) {
    return { kind: "local" };
  }
  const text = bytes.toString("utf8");
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(
      `The encryption key at ${JSON.stringify(keyPath)} must be exactly ${ENCRYPTION_KEY_BYTES} bytes or a split-key reference JSON file.`,
    );
  }
  return normalizeSplitKeyReference(value);
}

function normalizeSplitKeyReference(value) {
  if (!isRecord(value) || value.type !== KEY_REF_TYPE || value.version !== KEY_REF_VERSION) {
    throw new TypeError("splitKey must be an object with type \"salvo-db-key-ref\" and version 1.");
  }
  if (typeof value.url !== "string" || value.url.length === 0) {
    throw new TypeError("splitKey.url must be a non-empty URL string.");
  }
  let url;
  try {
    url = new URL(value.url);
  } catch (error) {
    throw new TypeError("splitKey.url must be a valid URL.", { cause: error });
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new TypeError("splitKey.url must use http or https.");
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new TypeError("splitKey.url must not include credentials.");
  }
  const keyId = value.keyId;
  if (keyId !== undefined && (typeof keyId !== "string" || keyId.length === 0)) {
    throw new TypeError("splitKey.keyId must be a non-empty string when provided.");
  }
  const token = value.token;
  if (token !== undefined && (typeof token !== "string" || token.length === 0)) {
    throw new TypeError("splitKey.token must be a non-empty string when provided.");
  }
  // Experimental mode allows plain HTTP for LAN/dev use; CLI warns. Prefer HTTPS for non-loopback.
  const normalized = { kind: "remote", type: KEY_REF_TYPE, version: KEY_REF_VERSION, url: url.toString(), experimental: "split-key" };
  if (keyId !== undefined) normalized.keyId = keyId;
  if (token !== undefined) normalized.token = token;
  return normalized;
}

function serializeKeyReference(keySource) {
  const ref = { type: KEY_REF_TYPE, version: KEY_REF_VERSION, url: keySource.url };
  if (keySource.keyId !== undefined) ref.keyId = keySource.keyId;
  if (keySource.token !== undefined) ref.token = keySource.token;
  ref.experimental = "split-key";
  return ref;
}

async function fetchSplitKey(keySource, keyPath) {
  const token = keySource.token ?? process.env.SALVO_DB_KEY_SERVER_TOKEN;
  let response;
  try {
    response = await fetch(keySource.url, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(KEY_FETCH_TIMEOUT_MS),
    });
  } catch (error) {
    throw new EncryptionKeyUnavailableError(keyPath, error);
  }
  if (!response.ok) {
    throw new EncryptionKeyUnavailableError(
      keyPath,
      new Error(`Key server returned HTTP ${response.status}.`),
    );
  }
  let body;
  try {
    body = await response.json();
  } catch (error) {
    throw new EncryptionKeyUnavailableError(keyPath, error);
  }
  if (!isRecord(body) || typeof body.key !== "string") {
    throw new EncryptionKeyUnavailableError(keyPath, new Error("Key server response missing key."));
  }
  let key;
  try {
    key = decodeBase64Field(body.key, "key");
  } catch (error) {
    throw new EncryptionKeyUnavailableError(keyPath, error);
  }
  try {
    return validateEncryptionKey(key, keyPath);
  } catch (error) {
    key.fill(0);
    throw new EncryptionKeyUnavailableError(keyPath, error);
  }
}

function decodeBase64Field(value, field) {
  const decoded = Buffer.from(value, "base64");
  if (decoded.toString("base64") !== value) {
    throw new Error(`${field} is not canonical base64`);
  }
  return decoded;
}

function validateEncryptionKey(key, keyPath) {
  if (key.byteLength !== ENCRYPTION_KEY_BYTES) {
    throw new Error(
      `The encryption key at ${JSON.stringify(keyPath)} must be exactly ${ENCRYPTION_KEY_BYTES} bytes.`,
    );
  }
  return key;
}

async function verifyKeySource(keyPath, encryptionKey, keySource) {
  if (keySource.kind === "remote") {
    const remoteKey = await fetchSplitKey(keySource, keyPath);
    try {
      if (!timingSafeEqual(remoteKey, encryptionKey)) {
        throw new EncryptionKeyUnavailableError(keyPath);
      }
    } finally {
      remoteKey.fill(0);
    }
    return;
  }

  let fileKey;
  try {
    fileKey = await readFile(keyPath);
  } catch (error) {
    throw new EncryptionKeyUnavailableError(keyPath, error);
  }

  try {
    const parsed = parseKeySource(fileKey, keyPath);
    if (parsed.kind !== "local") {
      throw new EncryptionKeyUnavailableError(keyPath);
    }
    if (
      fileKey.byteLength !== ENCRYPTION_KEY_BYTES ||
      !timingSafeEqual(fileKey, encryptionKey)
    ) {
      throw new EncryptionKeyUnavailableError(keyPath);
    }
  } finally {
    fileKey.fill(0);
  }
}

function isLoopbackHostname(hostname) {
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1";
}

async function databaseContainsEncryptedRecords(databasePath) {
  let bytes;
  try {
    bytes = await readFile(databasePath);
  } catch (error) {
    if (isMissingFile(error)) {
      return false;
    }
    throw error;
  }

  const completeLength = bytes.lastIndexOf(0x0a) + 1;
  let offset = 0;
  let lineNumber = 0;
  while (offset < completeLength) {
    const newline = bytes.indexOf(0x0a, offset);
    lineNumber += 1;
    const lineBytes = bytes.subarray(offset, newline);
    const line = lineBytes.toString("utf8");
    if (!Buffer.from(line, "utf8").equals(lineBytes)) {
      throw new CorruptDatabaseError(lineNumber, "record is not valid UTF-8");
    }

    let record;
    try {
      record = JSON.parse(line);
    } catch (error) {
      throw new CorruptDatabaseError(lineNumber, "record is not valid JSON", error);
    }
    if (!isRecord(record) || (record.version !== 1 && record.version !== 2)) {
      throw new CorruptDatabaseError(lineNumber, "record header is invalid");
    }
    if (record.version === 2) {
      return true;
    }
    offset = newline + 1;
  }
  return false;
}

function resolveDatabasePath(filePath, options) {
  if (typeof filePath !== "string" || filePath.length === 0) {
    throw new TypeError("filePath must be a non-empty path.");
  }
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    throw new TypeError("options must be an object.");
  }
  return resolve(filePath);
}

function resolveKeyPath(databasePath, configuredKeyPath) {
  const keyPath =
    configuredKeyPath ?? process.env.SALVO_DB_KEY_FILE ?? defaultKeyPath(databasePath);
  if (typeof keyPath !== "string" || keyPath.length === 0) {
    throw new TypeError("keyPath must be a non-empty path.");
  }
  const resolvedKeyPath = resolve(keyPath);
  if (isSamePath(databasePath, resolvedKeyPath)) {
    throw new TypeError("The encryption key file must be separate from the database file.");
  }
  return resolvedKeyPath;
}

function defaultKeyPath(databasePath) {
  const keyId = createHash("sha256").update(databasePath).digest("hex");
  let keyRoot;
  if (process.platform === "win32") {
    keyRoot = process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local");
    return join(keyRoot, "SALVO DB", "keys", `${keyId}.key`);
  }
  if (process.platform === "darwin") {
    keyRoot = join(homedir(), "Library", "Application Support");
    return join(keyRoot, "SALVO DB", "keys", `${keyId}.key`);
  }
  keyRoot = process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config");
  return join(keyRoot, "salvo-db", "keys", `${keyId}.key`);
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(value, expectedKeys) {
  const actual = Object.keys(value).sort();
  const expected = [...expectedKeys].sort();
  return (
    actual.length === expected.length &&
    actual.every((key, index) => key === expected[index])
  );
}

function isMissingFile(error) {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "ENOENT"
  );
}

function isAlreadyExists(error) {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "EEXIST"
  );
}

function isSamePath(first, second) {
  return process.platform === "win32"
    ? first.toLowerCase() === second.toLowerCase()
    : first === second;
}

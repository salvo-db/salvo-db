import assert from "node:assert/strict";
import {
  appendFile,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  CorruptDatabaseError,
  EncryptionKeyUnavailableError,
  FileDatabase,
  MAX_KEY_BYTES,
} from "../src/database.js";

async function createHarness(t) {
  const directory = await mkdtemp(join(tmpdir(), "salvo-db-test-"));
  const databasePath = join(directory, "salvo.db");
  const keyPath = join(directory, "salvo.db.key");
  const databases = [];

  t.after(async () => {
    for (const database of databases) {
      await database.close();
    }
    await rm(directory, { recursive: true, force: true });
  });

  await FileDatabase.initializeKey(databasePath, { keyPath });

  return {
    directory,
    databasePath,
    keyPath,
    openDatabase: async (encryptionKeyPath = keyPath) => {
      const database = await FileDatabase.open(databasePath, {
        keyPath: encryptionKeyPath,
      });
      databases.push(database);
      return database;
    },
  };
}

test("stores, copies, deletes, and recovers byte values in the encrypted database file", async (t) => {
  const harness = await createHarness(t);
  const database = await harness.openDatabase();
  const input = Buffer.from([0, 1, 127, 255]);

  await database.put("binary", input);
  assert.equal(await database.countEntries(), 1);
  input.fill(0);

  const firstRead = await database.get("binary");
  assert.deepEqual(firstRead, Buffer.from([0, 1, 127, 255]));
  firstRead.fill(0);
  assert.deepEqual(await database.get("binary"), Buffer.from([0, 1, 127, 255]));

  await database.put("empty", new Uint8Array());
  assert.deepEqual(await database.get("empty"), Buffer.alloc(0));
  assert.equal(await database.delete("missing"), false);
  assert.equal(await database.delete("binary"), true);
  assert.equal(await database.countEntries(), 1);
  await database.close();

  const reopened = await harness.openDatabase();
  assert.equal(await reopened.get("binary"), undefined);
  assert.deepEqual(await reopened.get("empty"), Buffer.alloc(0));
  assert.deepEqual(
    (await readdir(harness.directory)).sort(),
    ["salvo.db", "salvo.db.key"],
  );
});

test("serializes concurrent writes and recovers each committed value", async (t) => {
  const harness = await createHarness(t);
  const database = await harness.openDatabase();

  await Promise.all(
    Array.from({ length: 24 }, (_, index) =>
      database.put(`key-${index}`, Buffer.from(`value-${index}`)),
    ),
  );
  await database.close();

  const storedRecords = (await readFile(harness.databasePath, "utf8"))
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(storedRecords.length, 24);
  assert.ok(
    storedRecords.every(
      (record, index) => record.version === 2 && record.sequence === index + 1,
    ),
  );
  assert.doesNotMatch(JSON.stringify(storedRecords), /key-0|value-0/);

  const reopened = await harness.openDatabase();
  for (let index = 0; index < 24; index += 1) {
    assert.deepEqual(
      await reopened.get(`key-${index}`),
      Buffer.from(`value-${index}`),
    );
  }
});

test("rejects invalid keys and values at runtime", async (t) => {
  const harness = await createHarness(t);
  const database = await harness.openDatabase();

  await assert.rejects(database.put("", Buffer.alloc(0)), TypeError);
  await assert.rejects(database.put("x".repeat(MAX_KEY_BYTES + 1), Buffer.alloc(0)), RangeError);
  await assert.rejects(database.put("key", "not bytes"), TypeError);
});

test("requires explicit key setup and never generates a key during database open", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "salvo-db-uninitialized-test-"));
  const databasePath = join(directory, "salvo.db");
  const keyPath = join(directory, "salvo.db.key");
  t.after(() => rm(directory, { recursive: true, force: true }));

  await assert.rejects(
    FileDatabase.open(databasePath, { keyPath }),
    (error) => error.name === "EncryptionKeyMissingError" && /salvo-db init/.test(error.message),
  );
  await assert.rejects(readFile(keyPath), { code: "ENOENT" });

  await FileDatabase.initializeKey(databasePath, { keyPath });
  assert.equal((await readFile(keyPath)).byteLength, 32);
  await assert.rejects(
    FileDatabase.initializeKey(databasePath, { keyPath }),
    /already exists/,
  );
});

test("imports an existing 32-byte key file without changing its bytes", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "salvo-db-key-import-test-"));
  const databasePath = join(directory, "salvo.db");
  const sourcePath = join(directory, "import.key");
  const targetPath = join(directory, "active.key");
  const sourceKey = randomBytes(32);
  t.after(() => rm(directory, { recursive: true, force: true }));

  await writeFile(sourcePath, sourceKey);
  await FileDatabase.initializeKey(databasePath, {
    keyPath: targetPath,
    importFrom: sourcePath,
  });
  assert.deepEqual(await readFile(targetPath), sourceKey);
});

test("locks and clears cached data when the active key file is moved", async (t) => {
  const harness = await createHarness(t);
  const database = await harness.openDatabase();
  await database.put("private", Buffer.from("cached value"));

  await rename(harness.keyPath, join(harness.directory, "moved.key"));
  await assert.rejects(
    database.get("private"),
    EncryptionKeyUnavailableError,
  );
  await assert.rejects(database.countEntries(), EncryptionKeyUnavailableError);
  await assert.rejects(
    database.put("another", Buffer.from("value")),
    EncryptionKeyUnavailableError,
  );
});

test("refuses replacement keys for encrypted data and verifies imported recovery keys", async (t) => {
  const harness = await createHarness(t);
  const database = await harness.openDatabase();
  await database.put("recoverable", Buffer.from("keep this value"));
  await database.close();

  const backupPath = join(harness.directory, "backup.key");
  await rename(harness.keyPath, backupPath);
  await assert.rejects(
    FileDatabase.initializeKey(harness.databasePath, { keyPath: harness.keyPath }),
    /refusing to generate a replacement/,
  );
  await assert.rejects(readFile(harness.keyPath), { code: "ENOENT" });

  const wrongKeyPath = join(harness.directory, "wrong.key");
  await writeFile(wrongKeyPath, randomBytes(32));
  await assert.rejects(
    FileDatabase.initializeKey(harness.databasePath, {
      keyPath: harness.keyPath,
      importFrom: wrongKeyPath,
    }),
    /does not authenticate/,
  );
  await assert.rejects(readFile(harness.keyPath), { code: "ENOENT" });

  await FileDatabase.initializeKey(harness.databasePath, {
    keyPath: harness.keyPath,
    importFrom: backupPath,
  });
  const reopened = await harness.openDatabase();
  assert.deepEqual(await reopened.get("recoverable"), Buffer.from("keep this value"));
});

test("discards an incomplete final record during recovery", async (t) => {
  const harness = await createHarness(t);
  const database = await harness.openDatabase();
  await database.put("kept", Buffer.from("committed"));
  await database.close();

  await appendFile(
    harness.databasePath,
    '{"version":1,"op":"put","key":"partial"',
    "utf8",
  );

  const reopened = await harness.openDatabase();
  assert.deepEqual(await reopened.get("kept"), Buffer.from("committed"));
  assert.equal(await reopened.get("partial"), undefined);

  const repairedFile = await readFile(harness.databasePath);
  assert.equal(repairedFile[repairedFile.length - 1], 0x0a);
});

test("migrates legacy plaintext records and keeps new record data encrypted", async (t) => {
  const harness = await createHarness(t);
  const legacyRecords = [
    { version: 1, op: "put", key: "private-key", value: Buffer.from("private-value").toString("base64") },
    { version: 1, op: "put", key: "remove-me", value: Buffer.from("deleted-secret").toString("base64") },
    { version: 1, op: "delete", key: "remove-me" },
  ];
  await appendFile(
    harness.databasePath,
    `${legacyRecords.map((record) => JSON.stringify(record)).join("\n")}\n`,
    "utf8",
  );

  const database = await harness.openDatabase();
  assert.deepEqual(await database.get("private-key"), Buffer.from("private-value"));
  assert.equal(await database.get("remove-me"), undefined);
  await database.close();

  const storedFile = await readFile(harness.databasePath, "utf8");
  assert.match(storedFile, /"version":2/);
  assert.doesNotMatch(storedFile, /private-key|private-value|deleted-secret|remove-me/);
  assert.equal((await readFile(harness.keyPath)).byteLength, 32);
});

test("rejects opening encrypted records with a different key file", async (t) => {
  const harness = await createHarness(t);
  const database = await harness.openDatabase();
  await database.put("protected", Buffer.from("secret"));
  await database.close();

  const wrongKeyPath = join(harness.directory, "wrong.key");
  await writeFile(wrongKeyPath, randomBytes(32));
  await assert.rejects(
    harness.openDatabase(wrongKeyPath),
    (error) => error instanceof CorruptDatabaseError && /authentication failed/.test(error.message),
  );
});

test("fails startup on a malformed complete record", async (t) => {
  const harness = await createHarness(t);
  await appendFile(harness.databasePath, "not-json\n", "utf8");

  await assert.rejects(harness.openDatabase(), CorruptDatabaseError);
});

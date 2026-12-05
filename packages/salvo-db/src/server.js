#!/usr/bin/env node
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { DatabaseWriteError, EncryptionKeyUnavailableError, FileDatabase } from "./database.js";
import { createAuth, AuthError } from "./auth.js";
import { createSql, SqlError } from "./sql.js";
import { loadMode } from "./mode.js";

export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 7410;
export const MAX_VALUE_BYTES = 1024 * 1024;

const keyPrefix = "/v1/kv/";
const dashboardDirectory = dirname(fileURLToPath(import.meta.url));
const dashboardAssets = new Map([
  ["/", { file: "dashboard.html", type: "text/html; charset=utf-8" }],
  ["/dashboard.css", { file: "dashboard.css", type: "text/css; charset=utf-8" }],
  ["/dashboard.js", { file: "dashboard.js", type: "text/javascript; charset=utf-8" }],
  ["/assets/salvo-db-dots.svg", { file: "../assets/salvo-db-dots.svg", type: "image/svg+xml" }],
]);

class HttpError extends Error {
  constructor(status, code, message, cause) {
    super(message, cause === undefined ? undefined : { cause });
    this.status = status;
    this.code = code;
  }
}

export async function startDatabaseServer(options = {}) {
  const host = options.host ?? DEFAULT_HOST;
  const port = options.port ?? Number(process.env.SALVO_DB_PORT ?? DEFAULT_PORT);
  const databasePath = resolve(
    options.databasePath ??
      process.env.SALVO_DB_FILE ??
      resolve(process.cwd(), "salvo.db"),
  );

  if (!["127.0.0.1", "::1", "localhost"].includes(host)) {
    throw new TypeError("The database service may only bind to loopback addresses.");
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new RangeError("SALVO_DB_PORT must be an integer from 0 to 65535.");
  }

  const database = await FileDatabase.open(databasePath, {
    keyPath: options.keyPath ?? process.env.SALVO_DB_KEY_FILE,
  });
  database.users = database.users ?? [];
  const mode = await loadMode(databasePath);
  database.mode = mode;

  const auth = createAuth(database, { secret: options.secret });
  const sql = createSql(database);

  const server = createServer((request, response) => {
    void routeRequest(request, response, database, auth, sql).catch((error) => {
      handleRequestError(error, response);
    });
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 5_000;

  try {
    await listen(server, host, port);
  } catch (error) {
    try {
      await database.close();
    } catch (closeError) {
      throw new AggregateError(
        [error, closeError],
        "The HTTP service could not start and its database file could not be closed.",
      );
    }
    throw error;
  }

  let closePromise;
  return {
    server,
    database,
    close() {
      if (closePromise === undefined) {
        closePromise = new Promise((resolveClose, rejectClose) => {
          server.close((error) => {
            if (error) {
              rejectClose(error);
            } else {
              resolveClose();
            }
          });
        }).then(() => database.close());
      }
      return closePromise;
    },
  };
}

function listen(server, host, port) {
  return new Promise((resolveListen, rejectListen) => {
    const onError = (error) => {
      server.off("listening", onListening);
      rejectListen(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolveListen();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });
}

function readRequestBody(request) {
  return new Promise((resolveBody, rejectBody) => {
    const contentLength = Number(request.headers["content-length"] ?? 0);
    if (Number.isFinite(contentLength) && contentLength > MAX_VALUE_BYTES) {
      request.resume();
      rejectBody(
        new HttpError(413, "value_too_large", `Values may not exceed ${MAX_VALUE_BYTES} bytes.`),
      );
      return;
    }

    const chunks = [];
    let length = 0;
    let rejected = false;

    request.on("data", (chunk) => {
      if (rejected) {
        return;
      }
      length += chunk.length;
      if (length > MAX_VALUE_BYTES) {
        rejected = true;
        chunks.length = 0;
        rejectBody(
          new HttpError(413, "value_too_large", `Values may not exceed ${MAX_VALUE_BYTES} bytes.`),
        );
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (!rejected) {
        resolveBody(Buffer.concat(chunks, length));
      }
    });
    request.on("error", (error) => {
      if (!rejected) {
        rejectBody(error);
      }
    });
    request.on("aborted", () => {
      if (!rejected) {
        rejectBody(new HttpError(400, "request_aborted", "Request body was interrupted."));
      }
    });
  });
}

async function readJsonBody(request) {
  const body = await readRequestBody(request);
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    throw new HttpError(400, "invalid_json", "The request body is not valid JSON.");
  }
}

function extractBearerToken(request) {
  const authorization = request.headers["authorization"];
  if (typeof authorization !== "string" || !authorization.startsWith("Bearer ")) {
    return undefined;
  }
  return authorization.slice("Bearer ".length).trim() || undefined;
}

function sendJson(response, status, value) {
  const body = Buffer.from(JSON.stringify(value, bigIntToString));
  response.writeHead(status, {
    "cache-control": "no-store",
    "content-type": "application/json; charset=utf-8",
    "content-length": body.byteLength,
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS",
    "access-control-allow-credentials": "true",
    "vary": "Origin",
  });
  response.end(body);
}

function bigIntToString(_key, value) {
  if (typeof value === "bigint") return value.toString();
  return value;
}

async function routeRequest(request, response, database, auth, sql) {
  if (request.method === "OPTIONS") {
    request.resume();
    response.writeHead(204, {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS",
      "access-control-allow-credentials": "true",
      "vary": "Origin",
      "cache-control": "no-store",
      "content-length": "0",
    });
    response.end();
    return;
  }
  const url = new URL(request.url ?? "/", "http://localhost");

  // Dashboard asset serving
  const dashboardAsset = dashboardAssets.get(url.pathname);
  if (dashboardAsset !== undefined) {
    if (request.method !== "GET" && request.method !== "HEAD") {
      request.resume();
      response.setHeader("allow", "GET, HEAD");
      sendJson(response, 405, {
        error: { code: "method_not_allowed", message: "Use GET to load the dashboard." },
      });
      return;
    }

    const body = await readFile(join(dashboardDirectory, dashboardAsset.file));
    response.writeHead(200, {
      "cache-control": "no-cache",
      "content-length": body.byteLength,
      "content-security-policy":
        "default-src 'self'; base-uri 'none'; form-action 'self'; object-src 'none'; frame-ancestors 'none'",
      "content-type": dashboardAsset.type,
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "access-control-allow-origin": "*",
      "access-control-allow-credentials": "true",
      "vary": "Origin",
    });
    response.end(request.method === "HEAD" ? undefined : body);
    return;
  }

  // Health endpoint (public)
  if (url.pathname === "/v1/health") {
    if (request.method !== "GET") {
      request.resume();
      response.setHeader("allow", "GET");
      sendJson(response, 405, {
        error: { code: "method_not_allowed", message: "Use GET for service health." },
      });
      return;
    }
    await database.assertKeyAvailable();
    sendJson(response, 200, {
      status: "ok",
      service: "salvo-db",
      storage: "single-file",
      api: "v1",
    });
    return;
  }

  // Stats endpoint (public)
  if (url.pathname === "/v1/stats") {
    if (request.method !== "GET") {
      request.resume();
      response.setHeader("allow", "GET");
      sendJson(response, 405, {
        error: { code: "method_not_allowed", message: "Use GET for database statistics." },
      });
      return;
    }
    const entries = await database.countEntries();
    const info = await stat(database.databasePath);
    sendJson(response, 200, {
      entries,
      databaseBytes: info.size,
      mode: database.mode ?? "kv",
    });
    return;
  }

  // Keys endpoint (public) — list all key names
  if (url.pathname === "/v1/keys") {
    if (request.method !== "GET") {
      request.resume();
      response.setHeader("allow", "GET");
      sendJson(response, 405, {
        error: { code: "method_not_allowed", message: "Use GET to list keys." },
      });
      return;
    }
    const keys = await database.listKeys();
    sendJson(response, 200, {
      count: keys.length,
      keys,
    });
    return;
  }

  // Auth routes (public)
  if (url.pathname === "/v1/auth/register") {
    if (request.method !== "POST") {
      request.resume();
      response.setHeader("allow", "POST");
      sendJson(response, 405, {
        error: { code: "method_not_allowed", message: "Use POST to register." },
      });
      return;
    }
    const body = await readJsonBody(request);
    try {
      const result = await auth.registerUser({ body });
      sendJson(response, 201, { user: result.user, token: result.token });
    } catch (error) {
      if (error instanceof AuthError) {
        sendJson(response, error.status, { error: { code: error.code, message: error.message } });
      } else {
        throw error;
      }
    }
    return;
  }

  if (url.pathname === "/v1/auth/login") {
    if (request.method !== "POST") {
      request.resume();
      response.setHeader("allow", "POST");
      sendJson(response, 405, {
        error: { code: "method_not_allowed", message: "Use POST to log in." },
      });
      return;
    }
    const body = await readJsonBody(request);
    try {
      const result = await auth.loginUser({ body });
      sendJson(response, 200, { token: result.token });
    } catch (error) {
      if (error instanceof AuthError) {
        sendJson(response, error.status, { error: { code: error.code, message: error.message } });
      } else {
        throw error;
      }
    }
    return;
  }

  // SQL endpoint (protected)
  if (url.pathname === "/v1/sql") {
    if (request.method !== "POST") {
      request.resume();
      response.setHeader("allow", "POST");
      sendJson(response, 405, {
        error: { code: "method_not_allowed", message: "Use POST for SQL execution." },
      });
      return;
    }
    const token = extractBearerToken(request);
    let authenticated = false;
    if (token !== undefined) {
      const authResult = auth.verifyToken(token);
      if (authResult === undefined) {
        request.resume();
        sendJson(response, 401, { error: { code: "invalid_token", message: "Invalid or expired token." } });
        return;
      }
      authenticated = true;
    }
    if (!authenticated && database.mode !== "sql") {
      // SQL without auth: just return not-implemented since SQL mode isn't active without auth
      sendJson(response, 501, { error: { code: "sql_not_implemented", message: "SQL mode requires authentication. Use /v1/auth/login or /v1/auth/register first." } });
      return;
    }
    const body = await readJsonBody(request);
    try {
      const result = await sql.executeSql({ body });
      sendJson(response, 200, result);
    } catch (error) {
      if (error instanceof SqlError) {
        sendJson(response, error.status, { error: { code: error.code, message: error.message } });
      } else if (error instanceof HttpError) {
        sendJson(response, error.status, { error: { code: error.code, message: error.message } });
      } else {
        sendJson(response, 500, { error: { code: "internal_error", message: error.message } });
      }
    }
    return;
  }

  // KV routes (optionally protected) - auth required only when a Bearer token is present
  const token = extractBearerToken(request);
  let authenticated = false;
  if (token !== undefined) {
    const authResult = auth.verifyToken(token);
    if (authResult === undefined) {
      request.resume();
      sendJson(response, 401, { error: { code: "invalid_token", message: "Invalid or expired token." } });
      return;
    }
    authenticated = true;
  }

  if (!url.pathname.startsWith(keyPrefix)) {
    request.resume();
    sendJson(response, 404, { error: { code: "not_found", message: "Route not found." } });
    return;
  }

  const encodedKey = url.pathname.slice(keyPrefix.length);
  if (encodedKey.length === 0 || encodedKey.includes("/")) {
    throw new HttpError(400, "invalid_key", "Provide one URL-encoded, non-empty key.");
  }

  let key;
  try {
    key = decodeURIComponent(encodedKey);
  } catch (error) {
    throw new HttpError(400, "invalid_key", "The key is not valid URL encoding.", error);
  }

  if (request.method === "PUT") {
    const ifNoneMatch = request.headers["if-none-match"];
    if (ifNoneMatch !== undefined && ifNoneMatch !== "*") {
      request.resume();
      throw new HttpError(
        400,
        "invalid_precondition",
        "Only If-None-Match: * is supported for conditional writes.",
      );
    }

    const ifMatch = request.headers["if-match"];
    const value = await readRequestBody(request);
    if (ifNoneMatch === "*") {
      if (!(await database.putIfAbsent(key, value))) {
        sendJson(response, 412, {
          error: {
            code: "key_exists",
            message: "The key already exists; confirm replacement before writing it again.",
          },
        });
        return;
      }
    } else if (ifMatch !== undefined) {
      // Atomic compare-and-set: the matcher is evaluated inside the
      // serialized write queue, so concurrent writers cannot interleave
      // between the check and the append.
      const matches = (current) => {
        if (ifMatch === "*") {
          return current !== undefined;
        }
        if (current === undefined) {
          return false;
        }
        const currentEtag = `W/"${createHash("sha256").update(current).digest("hex").slice(0, 32)}"`;
        return ifMatch === currentEtag;
      };
      const written = await database.putIf(key, value, matches);
      if (!written) {
        sendJson(response, 412, {
          error: {
            code: "precondition_failed",
            message: "The If-Match precondition failed; the resource was modified or is missing.",
          },
        });
        return;
      }
    } else {
      await database.put(key, value);
    }
    response.writeHead(204, { "cache-control": "no-store" });
    response.end();
    return;
  }

  if (request.method === "GET") {
    const value = await database.get(key);
    if (value === undefined) {
      sendJson(response, 404, { error: { code: "key_not_found", message: "Key not found." } });
      return;
    }
    const etag = `W/"${createHash("sha256").update(value).digest("hex").slice(0, 32)}"`;
    response.writeHead(200, {
      "cache-control": "no-store",
      "content-type": "application/octet-stream",
      "content-length": value.byteLength,
      etag,
      "access-control-allow-origin": "*",
      "access-control-allow-credentials": "true",
      "access-control-expose-headers": "etag",
      vary: "Origin",
    });
    response.end(value);
    return;
  }

  if (request.method === "DELETE") {
    if (!(await database.delete(key))) {
      sendJson(response, 404, { error: { code: "key_not_found", message: "Key not found." } });
      return;
    }
    response.writeHead(204, { "cache-control": "no-store" });
    response.end();
    return;
  }

  request.resume();
  response.setHeader("allow", "GET, PUT, DELETE");
  sendJson(response, 405, {
    error: { code: "method_not_allowed", message: "Use GET, PUT, or DELETE for a key." },
  });
}

function handleRequestError(error, response) {
  if (response.headersSent) {
    response.destroy();
    return;
  }

  if (error instanceof HttpError) {
    sendJson(response, error.status, {
      error: { code: error.code, message: error.message },
    });
    return;
  }

  if (error instanceof TypeError || error instanceof RangeError) {
    sendJson(response, 400, {
      error: { code: "invalid_input", message: error.message },
    });
    return;
  }

  if (error instanceof DatabaseWriteError) {
    writeServerError(error);
    sendJson(response, 503, {
      error: {
        code: "storage_unavailable",
        message: "The database could not confirm the write; reopen the service before retrying.",
      },
    });
    return;
  }

  if (error instanceof EncryptionKeyUnavailableError) {
    sendJson(response, 503, {
      error: {
        code: "encryption_key_unavailable",
        message: "The encryption key is missing or changed; database access has been locked.",
      },
    });
    return;
  }

  writeServerError(error);
  sendJson(response, 500, {
    error: { code: "internal_error", message: "The database service could not complete the request." },
  });
}

function writeServerError(error) {
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  process.stderr.write(`SALVO DB request error: ${message}\n`);
}

async function main() {
  const service = await startDatabaseServer();
  const address = service.server.address();
  const host = typeof address === "object" && address !== null ? address.address : "127.0.0.1";
  const port = typeof address === "object" && address !== null ? address.port : DEFAULT_PORT;
  process.stdout.write(
    `SALVO DB service ready at http://${host}:${port}\n` +
      `Database file: ${service.database.databasePath}\n` +
      "Single-file database service. Press Ctrl+C to stop.\n",
  );

  let stopping = false;
  const shutdown = (signal) => {
    if (stopping) {
      return;
    }
    stopping = true;
    process.stdout.write(`Stopping SALVO DB service (${signal})...\n`);
    service.close().then(
      () => {
        process.exitCode = 0;
      },
      (error) => {
        writeServerError(error);
        process.exitCode = 1;
      },
    );
  };
  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
}

const invokedPath = process.argv[1];
if (
  invokedPath !== undefined &&
  pathToFileURL(resolve(invokedPath)).href === import.meta.url
) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`SALVO DB service could not start: ${JSON.stringify(message)}\n`);
    process.exitCode = 1;
  });
}
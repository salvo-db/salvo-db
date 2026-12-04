#!/usr/bin/env node
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { closeSync, openSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const DEFAULT_KEY_SERVER_HOST = "127.0.0.1";
export const DEFAULT_KEY_SERVER_PORT = 7420;
const KEY_BYTES = 32;

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export async function startKeyServer(options = {}) {
  const host = options.host ?? DEFAULT_KEY_SERVER_HOST;
  const port = options.port ?? Number(process.env.SALVO_DB_KEY_SERVER_PORT ?? DEFAULT_KEY_SERVER_PORT);
  const keyFile = resolve(options.keyFile ?? process.env.SALVO_DB_KEY_SERVER_KEY_FILE ?? "salvo-db.key");
  const token = options.token ?? process.env.SALVO_DB_KEY_SERVER_TOKEN ?? undefined;
  const generate = options.generate === true;

  if (typeof host !== "string" || host.length === 0) {
    throw new TypeError("host must be a non-empty string.");
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new RangeError("port must be an integer from 0 to 65535.");
  }
  if (token !== undefined && (typeof token !== "string" || token.length === 0)) {
    throw new TypeError("token must be a non-empty string when provided.");
  }

  const encryptionKey = generate
    ? await createOrLoadGeneratedKey(keyFile)
    : validateKey(await readFile(keyFile), keyFile);

  const keyId = options.keyId ?? randomUUID();
  const route = `/v1/keys/${encodeURIComponent(keyId)}`;

  const server = createServer((request, response) => {
    void handle(request, response, { encryptionKey, route, token }).catch((error) => {
      if (!response.headersSent) {
        const status = error instanceof HttpError ? error.status : 500;
        const code = error instanceof HttpError ? error.code : "internal_error";
        const message = error instanceof HttpError ? error.message : "Key server request failed.";
        sendJson(response, status, { error: { code, message } });
      } else {
        response.destroy();
      }
    });
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 10_000;
  server.keepAliveTimeout = 5_000;

  try {
    await listen(server, host, port);
  } catch (error) {
    encryptionKey.fill(0);
    throw error;
  }

  let closePromise;
  return {
    server,
    keyFile,
    keyId,
    url: `http://${formatHost(host)}:${server.address().port}${route}`,
    close() {
      if (closePromise === undefined) {
        closePromise = new Promise((resolveClose, rejectClose) => {
          server.close((error) => {
            if (error) rejectClose(error);
            else resolveClose();
          });
        }).finally(() => encryptionKey.fill(0));
      }
      return closePromise;
    },
  };
}

async function handle(request, response, { encryptionKey, route, token }) {
  const url = new URL(request.url ?? "/", "http://localhost");
  if (url.pathname === "/v1/health") {
    if (request.method !== "GET") {
      response.setHeader("allow", "GET");
      throw new HttpError(405, "method_not_allowed", "Use GET for health.");
    }
    sendJson(response, 200, { status: "ok", service: "salvo-db-key-server", experimental: true });
    return;
  }

  if (url.pathname !== route) {
    throw new HttpError(404, "not_found", "Route not found.");
  }
  if (request.method !== "GET") {
    response.setHeader("allow", "GET");
    throw new HttpError(405, "method_not_allowed", "Use GET to fetch the key.");
  }
  if (token !== undefined) {
    const expected = `Bearer ${token}`;
    const actual = request.headers.authorization;
    if (typeof actual !== "string" || actual.length !== expected.length || !timingSafeEqual(Buffer.from(actual), Buffer.from(expected))) {
      response.setHeader("www-authenticate", "Bearer");
      throw new HttpError(401, "unauthorized", "A valid bearer token is required.");
    }
  }

  sendJson(response, 200, {
    type: "salvo-db-key",
    version: 1,
    experimental: "split-key",
    algorithm: "aes-256-gcm",
    key: encryptionKey.toString("base64"),
  });
}

function sendJson(response, status, value) {
  const body = Buffer.from(JSON.stringify(value));
  response.writeHead(status, {
    "cache-control": "no-store",
    "content-type": "application/json; charset=utf-8",
    "content-length": body.byteLength,
  });
  response.end(body);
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

async function createOrLoadGeneratedKey(keyFile) {
  try {
    return validateKey(await readFile(keyFile), keyFile);
  } catch (error) {
    if (!(typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT")) {
      throw error;
    }
  }
  const key = randomBytes(KEY_BYTES);
  await mkdir(dirname(keyFile), { recursive: true, mode: 0o700 });
  let file;
  try {
    file = await open(keyFile, "wx", 0o600);
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST") {
      key.fill(0);
      return validateKey(await readFile(keyFile), keyFile);
    }
    key.fill(0);
    throw error;
  }
  try {
    await file.writeFile(key);
    await file.sync();
  } catch (error) {
    try { await file.close(); } catch {}
    try { await unlink(keyFile); } catch {}
    key.fill(0);
    throw error;
  }
  await file.close();
  return key;
}

function validateKey(key, keyPath) {
  if (key.byteLength !== KEY_BYTES) {
    throw new Error(`The encryption key at ${JSON.stringify(keyPath)} must be exactly ${KEY_BYTES} bytes.`);
  }
  return Buffer.from(key);
}

function formatHost(host) {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

function readPid(pidFile) {
  try { return Number(readFileSync(pidFile, "utf8").trim()); } catch { return undefined; }
}

function removePid(pidFile, pid) {
  try {
    const current = readPid(pidFile);
    if (pid === undefined || current === pid) unlinkSync(pidFile);
  } catch {}
}

async function main() {
  const args = process.argv.slice(2);
  const options = { host: DEFAULT_KEY_SERVER_HOST, port: DEFAULT_KEY_SERVER_PORT, generate: false, daemon: true, daemonChild: false, stop: false, start: false };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--help" || arg === "-h") {
      process.stdout.write(
        "SALVO DB experimental key server\n\n" +
          "Usage: node src/key-server.js [--key-file PATH] [--host HOST] [--port PORT] [--token TOKEN] [--key-id ID] [--generate] [--start] [--foreground] [--stop] [--pid-file PATH] [--log-file PATH]\n\n" +
          "Serves a 32-byte SALVO DB encryption key over HTTP for EXPERIMENTAL split-key mode.\n" +
          "Starts as a background daemon by default (writes pid/log files next to the key file). Use --start to start explicitly, --foreground to keep attached.\n" +
          "Once a key file exists it is never regenerated or overwritten; the key is immutable.\n" +
          "Protect this service with network controls and TLS termination in real deployments.\n",
      );
      return;
    } else if (arg === "--key-file") {
      options.keyFile = args[++i];
    } else if (arg === "--host") {
      options.host = args[++i];
    } else if (arg === "--port") {
      options.port = Number(args[++i]);
    } else if (arg === "--token") {
      options.token = args[++i];
    } else if (arg === "--key-id") {
      options.keyId = args[++i];
    } else if (arg === "--generate") {
      options.generate = true;
    } else if (arg === "--daemon") {
      options.daemon = true;
    } else if (arg === "--foreground" || arg === "--no-daemon") {
      options.daemon = false;
    } else if (arg === "--daemon-child") {
      options.daemonChild = true;
    } else if (arg === "--stop") {
      options.stop = true;
    } else if (arg === "--start") {
      options.start = true;
    } else if (arg === "--pid-file") {
      options.pidFile = args[++i];
    } else if (arg === "--log-file") {
      options.logFile = args[++i];
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  const keyFile = resolve(options.keyFile ?? process.env.SALVO_DB_KEY_SERVER_KEY_FILE ?? "salvo-db.key");
  const pidFile = resolve(options.pidFile ?? keyFile + ".pid");
  const logFile = resolve(options.logFile ?? keyFile + ".log");
  options.keyFile = keyFile;

  if (options.stop) {
    const pid = readPid(pidFile);
    if (!pid) {
      process.stdout.write(`No running key server found (missing pid file: ${pidFile}).\n`);
      return;
    }
    try {
      process.kill(pid, "SIGTERM");
      process.stdout.write(`Stopped SALVO DB key server (pid ${pid}).\n`);
    } catch (error) {
      if (error && error.code === "ESRCH") {
        process.stdout.write(`Key server pid ${pid} is not running; removing stale pid file.\n`);
      } else {
        throw error;
      }
    }
    removePid(pidFile, pid);
    return;
  }

  if (options.daemon && !options.daemonChild) {
    const existing = readPid(pidFile);
    if (existing) {
      try { process.kill(existing, 0); process.stdout.write(`SALVO DB key server already running (pid ${existing}).\nLog: ${logFile}\nStop: salvo-db-key-server --key-file ${JSON.stringify(keyFile)} --stop\n`); return; } catch {}
      removePid(pidFile, existing);
    }
  }

  if (options.daemon && !options.daemonChild) {
    const childArgs = process.argv.slice(2).filter((a) => a !== "--daemon");
    if (!childArgs.includes("--daemon-child")) childArgs.push("--daemon-child");
    const out = openSync(logFile, "a");
    const err = openSync(logFile, "a");
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), ...childArgs], {
      detached: true,
      stdio: ["ignore", out, err],
      env: process.env,
    });
    child.unref();
    closeSync(out);
    closeSync(err);
    writeFileSync(pidFile, String(child.pid) + "\n");
    process.stdout.write(`SALVO DB key server daemon started (pid ${child.pid}).\nLog: ${logFile}\nPID file: ${pidFile}\nStop: salvo-db-key-server --key-file ${JSON.stringify(keyFile)} --stop\n`);
    return;
  }

  const service = await startKeyServer(options);
  if (options.daemonChild) writeFileSync(pidFile, String(process.pid) + "\n");
  process.stdout.write(
    `SALVO DB EXPERIMENTAL key server ready at ${service.url}\n` +
      `Key file: ${service.keyFile}\n` +
      (options.token ? "Bearer token auth: enabled\n" : "Bearer token auth: disabled\n") +
      "Warning: split-key mode is experimental. Use TLS/network controls for non-loopback use.\n",
  );
  const shutdown = (signal) => {
    process.stdout.write(`Stopping key server (${signal})...\n`);
    service.close().then(() => { removePid(pidFile, process.pid); process.exitCode = 0; }, (error) => {
      removePid(pidFile, process.pid);
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
  };
  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
}

function isInvokedAsMain() {
  const invokedPath = process.argv[1];
  if (invokedPath === undefined) {
    return false;
  }
  try {
    return realpathSync(resolve(invokedPath)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return pathToFileURL(resolve(invokedPath)).href === import.meta.url;
  }
}

if (isInvokedAsMain()) {
  main().catch((error) => {
    process.stderr.write(`SALVO DB key server could not start: ${JSON.stringify(error instanceof Error ? error.message : String(error))}\n`);
    process.exitCode = 1;
  });
}
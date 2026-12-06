import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, unlink } from "node:fs/promises";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { MAX_VALUE_BYTES, startDatabaseServer } from "../src/server.js";
import { FileDatabase } from "../src/database.js";
import { runCli, runCliWithServer } from "../src/cli.js";

async function startTestServer(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), "salvo-db-server-test-"));
  const databasePath = join(directory, "salvo.db");
  const keyPath = join(directory, "salvo.db.key");
  let service;
  t.after(async () => {
    if (service !== undefined) {
      await service.close();
    }
    await rm(directory, { recursive: true, force: true });
  });

  await FileDatabase.initializeKey(databasePath, { keyPath });
  service = await startDatabaseServer({
    databasePath,
    keyPath,
    port: 0,
    ...options,
  });
  const address = service.server.address();
  assert.ok(address && typeof address === "object");

  return {
    service,
    keyPath,
    baseUrl: `http://127.0.0.1:${address.port}`,
  };
}

test("versioned HTTP API persists binary values and reports file stats", async (t) => {
  const { baseUrl } = await startTestServer(t);
  const health = await fetch(`${baseUrl}/v1/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), {
    status: "ok",
    service: "salvo-db",
    storage: "single-file",
    api: "v1",
  });

  const key = "users/one";
  const value = Buffer.from([0, 1, 127, 255]);
  const put = await fetch(`${baseUrl}/v1/kv/${encodeURIComponent(key)}`, {
    method: "PUT",
    body: value,
  });
  assert.equal(put.status, 204);

  const get = await fetch(`${baseUrl}/v1/kv/${encodeURIComponent(key)}`);
  assert.equal(get.status, 200);
  assert.deepEqual(Buffer.from(await get.arrayBuffer()), value);
  assert.equal(get.headers.get("content-type"), "application/octet-stream");

  const stats = await fetch(`${baseUrl}/v1/stats`);
  const statsBody = await stats.json();
  assert.equal(statsBody.entries, 1);
  assert.ok(Number.isInteger(statsBody.databaseBytes) && statsBody.databaseBytes > 0);

  const deleted = await fetch(`${baseUrl}/v1/kv/${encodeURIComponent(key)}`, {
    method: "DELETE",
  });
  assert.equal(deleted.status, 204);
  assert.equal(
    (await fetch(`${baseUrl}/v1/kv/${encodeURIComponent(key)}`)).status,
    404,
  );
});

test("serves the dashboard and its local assets from the service root", async (t) => {
  const { baseUrl } = await startTestServer(t);
  const page = await fetch(`${baseUrl}/`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-type"), /text\/html/);
  assert.equal(page.headers.get("x-content-type-options"), "nosniff");
  assert.match(
    page.headers.get("content-security-policy"),
    /default-src 'self'/,
  );
  const markup = await page.text();
  assert.match(markup, /SALVO DB dashboard/);
  assert.match(markup, /\/dashboard\.css/);
  assert.match(markup, /\/dashboard\.js/);
  assert.match(markup, /\/assets\/salvo-db-dots\.svg/);

  for (const [asset, contentType] of [
    ["/dashboard.css", /text\/css/],
    ["/dashboard.js", /javascript/],
    ["/assets/salvo-db-dots.svg", /image\/svg\+xml/],
  ]) {
    const response = await fetch(`${baseUrl}${asset}`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), contentType);
    assert.ok((await response.text()).length > 0);
  }
});

test("returns clear errors for missing keys, bad paths, and large values", async (t) => {
  const { baseUrl } = await startTestServer(t);

  const missing = await fetch(`${baseUrl}/v1/kv/missing`);
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).error.code, "key_not_found");

  const badPath = await fetch(`${baseUrl}/v1/kv/%`);
  assert.equal(badPath.status, 400);

  const tooLarge = await fetch(`${baseUrl}/v1/kv/large`, {
    method: "PUT",
    body: Buffer.alloc(MAX_VALUE_BYTES + 1),
  });
  assert.equal(tooLarge.status, 413);
  assert.equal((await tooLarge.json()).error.code, "value_too_large");
});

test("conditional writes protect existing keys while ordinary PUT still replaces", async (t) => {
  const { baseUrl } = await startTestServer(t);
  const keyUrl = `${baseUrl}/v1/kv/protected`;
  const attempts = await Promise.all([
    fetch(keyUrl, {
      method: "PUT",
      headers: { "if-none-match": "*" },
      body: "first value",
    }),
    fetch(keyUrl, {
      method: "PUT",
      headers: { "if-none-match": "*" },
      body: "second value",
    }),
  ]);
  assert.deepEqual(
    attempts.map((response) => response.status).sort(),
    [204, 412],
  );

  const existing = await fetch(keyUrl);
  const existingValue = await existing.text();
  assert.ok(["first value", "second value"].includes(existingValue));

  const overwrite = await fetch(keyUrl, { method: "PUT", body: "API overwrite" });
  assert.equal(overwrite.status, 204);
  assert.equal(await (await fetch(keyUrl)).text(), "API overwrite");
});

test("ETag and If-Match provide optimistic concurrency control", async (t) => {
  const { baseUrl } = await startTestServer(t);
  const keyUrl = `${baseUrl}/v1/kv/etag-test`;

  // Create initial value
  let res = await fetch(keyUrl, { method: "PUT", body: "initial value" });
  assert.equal(res.status, 204);

  // GET returns an ETag
  const get1 = await fetch(keyUrl);
  assert.equal(get1.status, 200);
  const etag = get1.headers.get("etag");
  assert.ok(etag !== null && etag.startsWith('W/"') && etag.endsWith('"'));

  // Second GET returns the same ETag for unchanged content
  const get2 = await fetch(keyUrl);
  const etag2 = get2.headers.get("etag");
  assert.equal(etag2, etag);

  // PUT with wrong If-Match fails with 412
  res = await fetch(keyUrl, {
    method: "PUT",
    headers: { "if-match": `W/"deadbeef"` },
    body: "wrong etag",
  });
  assert.equal(res.status, 412);
  const wrongBody = await res.json();
  assert.equal(wrongBody.error.code, "precondition_failed");

  // PUT with correct If-Match succeeds
  res = await fetch(keyUrl, {
    method: "PUT",
    headers: { "if-match": etag },
    body: "updated value",
  });
  assert.equal(res.status, 204);

  // PUT with stale If-Match (after update) fails with 412
  res = await fetch(keyUrl, {
    method: "PUT",
    headers: { "if-match": etag },
    body: "stale value",
  });
  assert.equal(res.status, 412);
  const staleBody = await res.json();
  assert.equal(staleBody.error.code, "precondition_failed");

  // If-Match: * works when resource exists
  res = await fetch(keyUrl, {
    method: "PUT",
    headers: { "if-match": "*" },
    body: "wildcard match",
  });
  assert.equal(res.status, 204);

  // If-Match: * fails when resource does not exist
  res = await fetch(`${baseUrl}/v1/kv/nonexistent`, {
    method: "PUT",
    headers: { "if-match": "*" },
    body: "nonexistent",
  });
  assert.equal(res.status, 412);
  const wildcardBody = await res.json();
  assert.equal(wildcardBody.error.code, "precondition_failed");
});

test("concurrent writers sharing an If-Match etag result in exactly one success", async (t) => {
  const { baseUrl } = await startTestServer(t);
  const keyUrl = `${baseUrl}/v1/kv/race-index`;
  const key = "race-index";

  // Seed the key with 52 UUIDs
  const seed = JSON.stringify(Array.from({ length: 52 }, (_, i) => `uuid-${i}`));
  const create = await fetch(`${baseUrl}/v1/kv/${encodeURIComponent(key)}`, {
    method: "PUT",
    body: seed,
  });
  assert.equal(create.status, 204);

  // All 20 jobs GET the value (they should see the same etag)
  const etags = await Promise.all(
    Array.from({ length: 20 }, () => fetch(`${baseUrl}/v1/kv/${encodeURIComponent(key)}`)),
  );
  const etag = etags[0].headers.get("etag");
  assert.ok(etag !== null);
  for (const response of etags) {
    assert.equal(response.headers.get("etag"), etag);
  }

  // All 20 jobs PUT back with the same (now stale) etag
  const putResults = await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      fetch(`${baseUrl}/v1/kv/${encodeURIComponent(key)}`, {
        method: "PUT",
        headers: { "if-match": etag },
        body: JSON.stringify([...Array.from({ length: 52 }, (_, j) => `uuid-${j}`), `job-${i}`]),
      }),
    ),
  );
  const statuses = putResults.map((r) => r.status).sort();
  assert.deepEqual(statuses, [204, ...Array(19).fill(412)]);

  // Exactly one job's addition survives; the other 19 got 412 and can re-read/retry
  const final = await (await fetch(`${baseUrl}/v1/kv/${encodeURIComponent(key)}`)).text();
  const parsed = JSON.parse(final);
  assert.equal(parsed.length, 53);
  assert.ok(parsed.slice(0, 52).every((id, j) => id === `uuid-${j}`));
  assert.match(parsed[52], /^job-\d+$/);
});

test("locks API reads and health when the active encryption key is removed", async (t) => {
  const { baseUrl, keyPath, service } = await startTestServer(t);
  await service.database.put("private", Buffer.from("sensitive value"));
  await unlink(keyPath);

  const read = await fetch(`${baseUrl}/v1/kv/private`);
  assert.equal(read.status, 503);
  assert.equal((await read.json()).error.code, "encryption_key_unavailable");

  const health = await fetch(`${baseUrl}/v1/health`);
  assert.equal(health.status, 503);
  assert.equal((await health.json()).error.code, "encryption_key_unavailable");
});

test("only binds to loopback addresses", async () => {
  await assert.rejects(
    startDatabaseServer({
      databasePath: join(tmpdir(), "salvo-db-reject-external.db"),
      host: "0.0.0.0",
      port: 0,
    }),
    TypeError,
  );
});

test("Developer Console controls the running service through HTTP", async (t) => {
  const { service, baseUrl } = await startTestServer(t);
  const input = Readable.from([
    "status\n",
    "put greeting hello from the console\n",
    "get greeting\n",
    "inspect\n",
    "delete greeting\ny\n",
    "exit\n",
  ]);
  const output = new PassThrough();
  const chunks = [];
  output.on("data", (chunk) => chunks.push(Buffer.from(chunk)));

  await runCli({
    input,
    output,
    databasePath: service.database.databasePath,
    baseUrl,
    color: false,
    terminalWidth: 80,
  });

  const transcript = Buffer.concat(chunks).toString("utf8");
  assert.match(transcript, /DEVELOPER CONSOLE/);
  assert.match(transcript, /● ONLINE/);
  assert.match(transcript, /Saved "greeting"/);
  assert.match(transcript, /"hello from the console"/);
  assert.match(transcript, /Entries\s+1/);
  assert.match(transcript, /Deleted "greeting"/);
});

test("Developer Console starts its service and exposes the dashboard URL", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "salvo-db-cli-service-test-"));
  const databasePath = join(directory, "salvo.db");
  const keyPath = join(directory, "salvo.db.key");
  t.after(() => rm(directory, { recursive: true, force: true }));
  await FileDatabase.initializeKey(databasePath, { keyPath });

  const input = Readable.from(["status\n", "put greeting started together\n", "exit\n"]);
  const output = new PassThrough();
  const chunks = [];
  output.on("data", (chunk) => chunks.push(Buffer.from(chunk)));

  await runCliWithServer({
    input,
    output,
    databasePath,
    keyPath,
    port: 0,
    color: false,
    terminalWidth: 80,
  });

  const transcript = Buffer.concat(chunks).toString("utf8");
  assert.match(transcript, /DASHBOARD/);
  assert.match(transcript, /http:\/\/127\.0\.0\.1:\d+\//);
  assert.match(transcript, /● ONLINE/);
  assert.match(transcript, /Saved "greeting"/);

  const database = await FileDatabase.open(databasePath, { keyPath });
  try {
    assert.equal((await database.get("greeting")).toString("utf8"), "started together");
  } finally {
    await database.close();
  }
});

test("encryption init prompts for a key workflow and generates a local key", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "salvo-db-init-test-"));
  const databasePath = join(directory, "salvo.db");
  const keyPath = join(directory, "salvo.db.key");
  t.after(() => rm(directory, { recursive: true, force: true }));

  const cliPath = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const child = spawn(process.execPath, [cliPath, "init"], {
    env: {
      ...process.env,
      SALVO_DB_FILE: databasePath,
      SALVO_DB_KEY_FILE: keyPath,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const outputChunks = [];
  const errorChunks = [];
  child.stdout.on("data", (chunk) => outputChunks.push(Buffer.from(chunk)));
  child.stderr.on("data", (chunk) => errorChunks.push(Buffer.from(chunk)));
  child.stdin.end("\n");

  const [exitCode] = await once(child, "close");
  const output = Buffer.concat(outputChunks).toString("utf8");
  assert.equal(
    exitCode,
    0,
    Buffer.concat(errorChunks).toString("utf8"),
  );
assert.match(output, /AES-256-GCM/);
  assert.match(output, /Generate a new local key/);
  assert.match(output, /EXPERIMENTAL split key/);
  assert.equal((await readFile(keyPath)).byteLength, 32);
});

test("auth register creates user and returns token", async (t) => {
  const { baseUrl } = await startTestServer(t);

  const register = await fetch(`${baseUrl}/v1/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "alice", password: "secret123" }),
  });
  assert.equal(register.status, 201);
  const body = await register.json();
  assert.ok(body.user);
  assert.equal(body.user.name, "alice");
  assert.ok(!("passwordHash" in body.user));
  assert.ok(!("salt" in body.user));
  assert.ok(body.token && typeof body.token === "string");
});

test("auth register rejects duplicate username", async (t) => {
  const { baseUrl } = await startTestServer(t);

  await fetch(`${baseUrl}/v1/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "bob", password: "secret123" }),
  });

  const second = await fetch(`${baseUrl}/v1/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "bob", password: "different" }),
  });
  assert.equal(second.status, 409);
  assert.equal((await second.json()).error.code, "username_exists");
});

test("auth login succeeds with correct credentials and fails with wrong password", async (t) => {
  const { baseUrl } = await startTestServer(t);

  await fetch(`${baseUrl}/v1/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "charlie", password: "password123" }),
  });

  const login = await fetch(`${baseUrl}/v1/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "charlie", password: "password123" }),
  });
  assert.equal(login.status, 200);
  const loginBody = await login.json();
  assert.ok(loginBody.token && typeof loginBody.token === "string");

  const badLogin = await fetch(`${baseUrl}/v1/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "charlie", password: "wrong" }),
  });
  assert.equal(badLogin.status, 401);
  assert.equal((await badLogin.json()).error.code, "invalid_credentials");
});

test("auth case-insensitive username lookup", async (t) => {
  const { baseUrl } = await startTestServer(t);

  await fetch(`${baseUrl}/v1/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "UserName", password: "secret123" }),
  });

  const loginLower = await fetch(`${baseUrl}/v1/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "username", password: "secret123" }),
  });
  assert.equal(loginLower.status, 200);
  assert.ok((await loginLower.json()).token);

  const loginUpper = await fetch(`${baseUrl}/v1/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "USERNAME", password: "secret123" }),
  });
  assert.equal(loginUpper.status, 200);
  assert.ok((await loginUpper.json()).token);
});

test("auth persists across server restart via key-based storage", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "salvo-db-auth-persist-"));
  const databasePath = join(directory, "salvo.db");
  const keyPath = join(directory, "salvo.db.key");
  t.after(() => rm(directory, { recursive: true, force: true }));

  await FileDatabase.initializeKey(databasePath, { keyPath });

  // First server instance: register user
  let service = await startDatabaseServer({ databasePath, keyPath, port: 0 });
  const baseUrl = `http://127.0.0.1:${service.server.address().port}`;

  await fetch(`${baseUrl}/v1/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "persistent", password: "secret123" }),
  });
  await service.close();

  // Second server instance: login should work (user stored in DB)
  service = await startDatabaseServer({ databasePath, keyPath, port: 0 });
  const baseUrl2 = `http://127.0.0.1:${service.server.address().port}`;

  const login = await fetch(`${baseUrl2}/v1/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "persistent", password: "secret123" }),
  });
  assert.equal(login.status, 200);
  assert.ok((await login.json()).token);

  await service.close();
});

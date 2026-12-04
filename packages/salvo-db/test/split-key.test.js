import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { FileDatabase } from "../src/database.js";
import { startKeyServer } from "../src/key-server.js";

test("experimental split key: stores key reference and opens DB via key server", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "salvo-db-split-key-"));
  const dbPath = join(directory, "salvo.db");
  const keyRefPath = join(directory, "salvo.keyref.json");
  const keyFile = join(directory, "master.key");
  let keyServer;
  let db;
  t.after(async () => {
    if (db) await db.close();
    if (keyServer) await keyServer.close();
    await rm(directory, { recursive: true, force: true });
  });

  keyServer = await startKeyServer({ host: "127.0.0.1", port: 0, keyFile, generate: true, token: "test-token" });
  const result = await FileDatabase.initializeKey(dbPath, {
    keyPath: keyRefPath,
    splitKey: { type: "salvo-db-key-ref", version: 1, url: keyServer.url, token: "test-token" },
  });
  assert.equal(result, keyRefPath);

  const ref = JSON.parse(await readFile(keyRefPath, "utf8"));
  assert.equal(ref.type, "salvo-db-key-ref");
  assert.equal(ref.url, keyServer.url);
  assert.equal(ref.token, "test-token");
  assert.match(JSON.stringify(ref), /split-key/);

  db = await FileDatabase.open(dbPath, { keyPath: keyRefPath });
  await db.put("greeting", Buffer.from("hello"));
  assert.deepEqual(await db.get("greeting"), Buffer.from("hello"));
  await db.close();
  db = undefined;

  const reopened = await FileDatabase.open(dbPath, { keyPath: keyRefPath });
  db = reopened;
  assert.deepEqual(await reopened.get("greeting"), Buffer.from("hello"));
});

test("experimental split key: wrong token or missing server locks access", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "salvo-db-split-key-fail-"));
  const dbPath = join(directory, "salvo.db");
  const keyRefPath = join(directory, "salvo.keyref.json");
  const keyFile = join(directory, "master.key");
  let keyServer;
  t.after(async () => {
    if (keyServer) await keyServer.close().catch(() => {});
    await rm(directory, { recursive: true, force: true });
  });

  keyServer = await startKeyServer({ host: "127.0.0.1", port: 0, keyFile, generate: true, token: "secret" });
  await FileDatabase.initializeKey(dbPath, {
    keyPath: keyRefPath,
    splitKey: { type: "salvo-db-key-ref", version: 1, url: keyServer.url, token: "secret" },
  });

  const badRefPath = join(directory, "bad.json");
  await writeFile(badRefPath, JSON.stringify({ type: "salvo-db-key-ref", version: 1, url: keyServer.url, token: "wrong" }));
  await assert.rejects(FileDatabase.open(dbPath, { keyPath: badRefPath }), /missing, changed, or unavailable/);
});
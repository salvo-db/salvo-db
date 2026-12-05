import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { FileDatabase } from "../src/database.js";
import { createSql } from "../src/sql.js";

async function createHarness(t) {
  const directory = await mkdtemp(join(tmpdir(), "salvo-db-sql-test-"));
  const databasePath = join(directory, "salvo.db");
  const keyPath = join(directory, "salvo.db.key");
  t.after(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  await FileDatabase.initializeKey(databasePath, { keyPath });
  const database = await FileDatabase.open(databasePath, { keyPath });
  return { database, databasePath, keyPath };
}

test("createSql executes basic table operations", async (t) => {
  const { database } = await createHarness(t);
  const sql = createSql(database);
  const execute = (query) => sql.executeSql({ body: { query } });

  let result = await execute("CREATE TABLE users (id INT, name TEXT, email TEXT)");
  assert.equal(result.ok, true);

  result = await execute("INSERT INTO users VALUES (1, 'Alice', 'alice@example.com')");
  assert.equal(result.ok, true);

  result = await execute("INSERT INTO users VALUES (2, 'Bob', 'bob@example.com')");
  assert.equal(result.ok, true);

  result = await execute("SELECT * FROM users");
  assert.equal(result.ok, true);
  assert.equal(result.count, 2);
  assert.deepEqual(result.rows[0], { row: { id: 1, name: "Alice", email: "alice@example.com" } });

  result = await execute("SELECT name, email FROM users");
  assert.equal(result.ok, true);
  assert.deepEqual(result.rows[0], { name: "Alice", email: "alice@example.com" });

  result = await execute("DELETE FROM users");
  assert.equal(result.ok, true);
  assert.equal(result.deleted, 2);

  result = await execute("SELECT * FROM users");
  assert.equal(result.count, 0);

  result = await execute("DROP TABLE users");
  assert.equal(result.ok, true);

  // Table no longer exists
  await assert.rejects(execute("SELECT * FROM users"), (e) => e.code === "table_not_found");

  await database.close();
});

test("createSql executes constant SELECT expressions without FROM", async (t) => {
  const { database } = await createHarness(t);
  const sql = createSql(database);
  const execute = (query) => sql.executeSql({ body: { query } });

  let result = await execute("SELECT 1;");
  assert.equal(result.ok, true);
  assert.equal(result.count, 1);
  assert.deepEqual(result.rows[0], { "1": 1 });

  result = await execute("SELECT 1 + 2, 'hello', true, null");
  assert.deepEqual(result.rows[0], {
    "1 + 2": 3,
    "'hello'": "hello",
    "true": true,
    "null": null,
  });

  result = await execute("SELECT (2 + 3) * 4");
  assert.deepEqual(result.rows[0], { "(2 + 3) * 4": 20 });

  await assert.rejects(
    execute("SELECT 1 / 0"),
    (e) => e.code === "unsupported_expression",
  );

  await database.close();
});

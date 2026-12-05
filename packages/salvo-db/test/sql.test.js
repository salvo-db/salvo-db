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

test("createSql enforces schema types on INSERT", async (t) => {
  const { database } = await createHarness(t);
  const sql = createSql(database);
  const execute = (query) => sql.executeSql({ body: { query } });

  // Create table with typed columns
  await execute("CREATE TABLE users (id INTEGER, name TEXT, email TEXT)");

  // Valid INSERT with integer id and string values
  let result = await execute("INSERT INTO users VALUES (1, 'Alice', 'alice@example.com')");
  assert.equal(result.ok, true);

  // Insert null values - stores real null, not string "null"
  result = await execute("INSERT INTO users VALUES (2, null, null)");
  assert.equal(result.ok, true);

  // Verify real null via SELECT
  result = await execute("SELECT * FROM users");
  assert.equal(result.rows[1].row.name, null);
  assert.equal(result.rows[1].row.email, null);

  // Type enforcement: string into INTEGER column throws error
  await assert.rejects(
    execute("INSERT INTO users VALUES ('x', 'Bob', null)"),
    (e) => e.code === "type_error",
  );

  // Type enforcement: non-string into TEXT column throws error
  await assert.rejects(
    execute("INSERT INTO users VALUES (3, 123, null)"),
    (e) => e.code === "type_error",
  );

  await database.close();
});

test("createSql evaluates BigInt expressions with exact precision", async (t) => {
  const { database } = await createHarness(t);
  const sql = createSql(database);
  const execute = (query) => sql.executeSql({ body: { query } });

  // BigInt multiplication - exact result (BigInt literal preserved)
  let result = await execute("SELECT 999999999999999999 * 999999999999999999");
  assert.equal(result.ok, true);
  assert.equal(result.rows[0]["999999999999999999 * 999999999999999999"], 999999999999999998000000000000000001n);

  // BigInt addition
  result = await execute("SELECT 999999999999999999 + 1");
  assert.equal(result.ok, true);
  assert.equal(result.rows[0]["999999999999999999 + 1"], 1000000000000000000n);

  // Small int arithmetic still works as Number
  result = await execute("SELECT 1 + 2");
  assert.deepEqual(result.rows[0], { "1 + 2": 3 });

  // Division by zero guard
  await assert.rejects(execute("SELECT 1 / 0"), (e) => e.code === "unsupported_expression");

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

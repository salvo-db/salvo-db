import assert from "node:assert/strict";
import test from "node:test";
import { FileDatabase } from "salvo-db";
import { startDatabaseServer } from "salvo-db/server";

test("exposes database and service through npm package exports", () => {
  assert.equal(typeof FileDatabase.open, "function");
  assert.equal(typeof startDatabaseServer, "function");
});

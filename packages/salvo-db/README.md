# SALVO DB

![SALVO DB dot logo](assets/salvo-db-dots.svg)

SALVO DB is a JavaScript ES module package for a single-file key-value database
and its local HTTP service. It has no runtime npm dependencies.

## Run the service

From this directory:

```powershell
npm install
npm run cli -- init
npm start
```

The service listens on `127.0.0.1:7410` and stores data in `salvo.db` in the
current working directory. It stays running until stopped with Ctrl+C. Set
`SALVO_DB_PORT` or `SALVO_DB_FILE` before starting to choose another port or
database file. The interactive `npm run cli` also offers key setup on first
run; non-interactive `npm start` requires initialization beforehand.

Open `http://127.0.0.1:7410/` for the local dashboard. It shows service health,
entry count, and database file size, and lets you read, write, and delete
UTF-8 text values. Dashboard writes capture the `ETag` on read and use
`If-Match` for conditional writes, preventing lost updates from concurrent
edits. Dashboard writes create a key only if it does not exist;
replacing a value requires an explicit confirmation. Direct API `PUT` requests
retain their normal replace behavior unless they use `If-None-Match: *`.

The service exposes a versioned HTTP API:

- `GET /v1/health`
- `GET /v1/stats`
- `PUT /v1/kv/<url-encoded-key>` with raw bytes in the request body
- `GET /v1/kv/<url-encoded-key>` — returns an `ETag` header
- `DELETE /v1/kv/<url-encoded-key>`

## Conditional writes (ETag / If-Match)

SALVO DB v0.2.0 adds optimistic concurrency control for `PUT` requests:

- `GET /v1/kv/<key>` returns an `ETag` header (a weak SHA-256 hash of the value).
- `PUT /v1/kv/<key>` with `If-Match: W/"<etag>"` succeeds only if the stored
  value still matches that ETag. Returns `412 Precondition Failed` otherwise.
- `PUT /v1/kv/<key>` with `If-Match: *` requires the resource to exist.
- `PUT /v1/kv/<key>` with `If-None-Match: *` creates the key only if it does not exist.

This prevents the classic read-modify-write race condition where concurrent
clients all read the same value, modify it, and write back — only the last
writer would previously survive. With `If-Match`, exactly one writer succeeds
and the others get `412` and can re-read and retry.

### Example

```bash
# Get a value and its ETag
GET /v1/kv/notes:index
# ETag: W/"abc123..."

# Write only if unchanged
PUT /v1/kv/notes:index
If-Match: W/"abc123..."
# 204 on success, 412 if someone else modified it first
```

## SQL compatibility

SALVO DB includes a minimal SQL engine accessible via `POST /v1/sql`
(authentication required). Supported statements:

- `CREATE TABLE <name> (<col> <type>, ...)` — create a table
- `INSERT INTO <table> VALUES (v1, v2, ...)` — insert a row
- `SELECT *|<cols> FROM <table>` — read rows
- `DELETE FROM <table>` — remove all rows
- `DROP TABLE <table>` — remove a table

Tables are stored as key-value records internally and persist across service
restarts. Values can be strings, numbers, booleans, or null. Set up SQL like
this:

```bash
# Register + login to get a bearer token
POST /v1/auth/register   { "name": "alice", "password": "secret" }
POST /v1/auth/login      { "name": "alice", "password": "secret" }
# Returns: { "token": "..." }

# Use SQL with the bearer token
POST /v1/sql
Authorization: Bearer <token>
{ "query": "CREATE TABLE users (id INT, name TEXT, email TEXT);" }

POST /v1/sql
Authorization: Bearer <token>
{ "query": "INSERT INTO users VALUES (1, 'Alice', 'alice@example.com');" }

POST /v1/sql
Authorization: Bearer <token>
{ "query": "SELECT * FROM users;" }
# Returns: { "ok": true, "rows": [{ "id": 1, "name": "Alice", "email": "alice@example.com" }], "count": 1 }
```

Values are limited to 1 MiB per HTTP request. The service binds to loopback;
remote access is not enabled by default.

## Encryption and backups

Database records use AES-256-GCM, with a fresh random nonce and authenticated
sequence number for each record. The cipher is fixed for this storage format;
the key and value are encrypted together, so they do not appear in the database
file.

Initialize encryption explicitly with `salvo-db init` (or `npm run cli -- init`).
The setup prompts you to generate a 32-byte key locally or import an existing
32-byte key file. No key is created when the database is opened. An interactive
first run of `npm run cli` offers the same setup; non-interactive service startup
prints instructions instead.

Generated keys are stored separately in the user's configuration directory.
Imported key files are copied there. Set `SALVO_DB_KEY_FILE` to choose the
active key-file path, or pass `{ keyPath }` to `FileDatabase.open()` and
`FileDatabase.initializeKey()`. Back up the database and key file securely.
Losing the key makes the data unrecoverable; copying only `salvo.db` to another
machine is not sufficient.

On first open, an existing plaintext v1 database is atomically rewritten into
the encrypted format. Back up the database before upgrading. The migration
preserves current values but compacts prior changes and deleted records.

The server checks that the configured key file still exists and matches before
database operations and health/stat requests. If it is removed or replaced,
the running process locks access and clears its retained key and cached values;
restore the matching key and restart to unlock it. This is fail-closed process
behavior, not a guarantee that values already returned to a caller or copies in
process memory can be revoked.
Encryption at rest does not encrypt data while it is in process memory or
protect a database when both the file and its key are accessible to an attacker.
The HTTP service remains loopback-only; encrypted peer networking is not
implemented.

## Developer Console

Run `npm run cli` to start the database service and Developer Console together.
The dashboard is available at `http://127.0.0.1:7410/` while the console is
running. Exiting the console also stops its service. For a service without the
console, run `npm start`.

The console supports `status`, `inspect`, `put`, `get`, and confirmed `delete`
commands. The project SVG dot mark is rendered as orange ASCII art.

## Package API

```js
import { FileDatabase } from "salvo-db";

await FileDatabase.initializeKey("./salvo.db");
const database = await FileDatabase.open("./salvo.db");
try {
  await database.put("greeting", Buffer.from("hello"));
  const value = await database.get("greeting");
  await database.delete("greeting");
} finally {
  await database.close();
}
```

`salvo.db` is the single data file; its encryption key is stored separately.
Call `await FileDatabase.initializeKey("./salvo.db")` before the first open;
pass `{ importFrom: "./backup.key" }` to import an existing key. Set
`{ keyPath: "./salvo.db.key" }` on both methods to manage the key location
explicitly. Successful writes are synced before they resolve.
Restarting authenticates and replays complete records; an incomplete final
record is discarded and a malformed or unauthenticated record is reported as
corruption.

### Conditional write API

```js
// Atomic compare-and-set inside the write queue
const written = await database.putIf(key, value, (current) => {
  if (!current) return false;
  const currentEtag = weakSha256(current);
  return currentEtag === expectedEtag;
});
if (!written) {
  // value changed since read; re-read and retry
}
```

## Development

```powershell
npm run check
npm test
```

## Experimental split key (key on another server)

Split-key mode keeps the 32-byte AES key on a separate key server. The DB machine stores only a small JSON reference file (URL/key id/token metadata), not the key bytes.

```powershell
# Key server machine (separate host recommended)
node src/key-server.js --key-file .\master.key --host 0.0.0.0 --port 7420 --token "<long-random-token>" --generate
Runs as a background daemon by default (writes <key-file>.pid and <key-file>.log). Use --foreground to keep attached.

# stop later
node src/key-server.js --key-file .\master.key --stop

# DB machine
node src/cli.js init
# choose: "3) Use remote key server (EXPERIMENTAL split key)"
# then enter key URL and token
```

Key reference file format:

```json
{"type":"salvo-db-key-ref","version":1,"url":"https://keys.example/v1/keys/<id>","token":"...","experimental":"split-key"}
```

Notes (experimental): protect the key server with TLS + network ACLs; a leaked URL/token can expose the key; DB availability depends on key server availability; key server logs/metrics must not record keys/tokens.

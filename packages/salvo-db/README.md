# SALVO DB

[![License: Custom](https://img.shields.io/badge/License-Custom-yellow.svg)](LICENSE)
[![Node.js >=22](https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg)](https://nodejs.org/)
[![npm](https://img.shields.io/badge/npm-0.2.0-blue.svg)](https://www.npmjs.com/package/salvo-db)

![SALVO DB dot logo](assets/salvo-db-dots.svg)

A **single-file key-value database** with SQL mode, local HTTP service, and
Developer Console. No runtime dependencies.

---

## Quick Start

```powershell
npm install
npm run cli -- init
npm start
```

| Setting | Default | Override |
|---------|---------|----------|
| Port | `7410` | `SALVO_DB_PORT` |
| Database file | `salvo.db` | `SALVO_DB_FILE` |
| Dashboard | `http://127.0.0.1:7410/` | — |

---

## API Endpoints

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/v1/health` | Service health check |
| `GET` | `/v1/stats` | Database statistics |
| `PUT` | `/v1/kv/<key>` | Write a value (raw bytes in body) |
| `GET` | `/v1/kv/<key>` | Read a value (returns `ETag` header) |
| `DELETE` | `/v1/kv/<key>` | Delete a key |
| `POST` | `/v1/sql` | SQL execution *(auth required)* |

### Conditional Writes (ETag / If-Match)

`GET /v1/kv/<key>` returns an `ETag` header (weak SHA-256 hash). Use it to prevent
lost updates from concurrent clients:

```bash
# 1. Read and capture the ETag
curl -i http://127.0.0.1:7410/v1/kv/notes
# ETag: W/"abc123..."

# 2. Write only if unchanged
curl -X PUT http://127.0.0.1:7410/v1/kv/notes \
  -H 'If-Match: W/"abc123..."' \
  -d 'updated content'
# 204 on success · 412 if someone else modified it first
```

> **Race condition prevention**: With `If-Match`, exactly one writer succeeds per
> version; the others get `412` and can re-read and retry.

---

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

### Atomic Conditional Write

```js
const written = await database.putIf("greeting", Buffer.from("hi"), (current) => {
  if (!current) return false;
  return weakSha256(current) === expectedEtag;
});
```

---

## SQL Mode

Authenticate first, then send SQL:

```bash
# Get a token
POST /v1/auth/register  { "name": "alice", "password": "secret" }
POST /v1/auth/login     { "name": "alice", "password": "secret" }
# → { "token": "eyJ..." }

# Execute SQL
POST /v1/sql
Authorization: Bearer <token>
{ "query": "CREATE TABLE users (id INT, name TEXT);" }

POST /v1/sql
Authorization: Bearer <token>
{ "query": "INSERT INTO users VALUES (1, 'Alice');" }

POST /v1/sql
Authorization: Bearer <token>
{ "query": "SELECT * FROM users;" }
```

Supported: `CREATE TABLE`, `INSERT`, `SELECT`, `DELETE FROM`, `DROP TABLE`.

---

## Encryption

Database records use **AES-256-GCM** with a fresh random nonce per record.
The encryption key is stored separately — never in the database file.

| Feature | Details |
|---------|---------|
| Algorithm | AES-256-GCM (authenticated encryption) |
| Key storage | Separate key file (or remote key server) |
| Init | `npm run cli -- init` |
| Migration | Automatic on first open (v1 plaintext → encrypted) |
| Backup | Copy both `salvo.db` and the key file |

> Losing the key makes data unrecoverable. Back up both files together.

### Split-Key (Experimental)

Split-key mode keeps the 32-byte AES key on a separate key server.

```powershell
# Key server (separate host recommended)
node src/key-server.js --key-file .\master.key --host 0.0.0.0 --port 7420 \
  --token "<long-random-token>" --generate

# DB machine
node src/cli.js init
# → choose "3) Use remote key server (EXPERIMENTAL split key)"
```

Key reference file:

```json
{
  "type": "salvo-db-key-ref",
  "version": 1,
  "url": "https://keys.example/v1/keys/<id>",
  "token": "...",
  "experimental": "split-key"
}
```

> ⚠️ Protect the key server with TLS + network ACLs. A leaked URL/token exposes the key.

---

## Developer Console

Run `npm run cli` to start the database service and Developer Console together.

The console supports:
- `status` — service health check
- `stats` — database statistics (entries, file size)
- `keys` — list all key names in the database
- `inspect` — file diagnostics
- `get <key>` — read a value
- `put <key> <text>` — write UTF-8 text
- `delete <key>` — delete a value (asks to confirm)
- `exit / quit` — close the console
- `--version` / `-v` — print the version

Dashboard at `http://127.0.0.1:7410/` while console is running.

---

## Development

```powershell
npm run check   # Syntax check
npm test        # Run tests
```

---

## License

[Custom SALVO DB license](LICENSE)
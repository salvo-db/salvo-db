# SALVO DB

SALVO DB is a JavaScript ES module package for a single-file key-value database with SQL mode, local HTTP service, and Developer Console. It has no runtime npm dependencies.

The package is located at `packages/salvo-db` and is published as `salvo-db` on npm.

```powershell
npm install
npm run cli -- init
npm start
```

The package listens on `127.0.0.1:7410` and stores data in `salvo.db` in the current working directory. It stays running until stopped with Ctrl+C. Set `SALVO_DB_PORT` or `SALVO_DB_FILE` before starting to choose another port or database file.

Open `http://127.0.0.1:7410/` for the local dashboard. It shows service health, entry count, and database file size, and lets you read, write, and delete UTF-8 text values. Dashboard writes capture the `ETag` on read and use `If-Match` for conditional writes, preventing lost updates from concurrent edits.

## API Endpoints

- `GET /v1/health` — service health check
- `GET /v1/stats` — database statistics
- `PUT /v1/kv/<url-encoded-key>` — write a value with raw bytes in request body
- `GET /v1/kv/<url-encoded-key>` — read a value, returns an `ETag` header
- `DELETE /v1/kv/<url-encoded-key>` — delete a key
- `POST /v1/sql` (auth required) — SQL execution with `CREATE TABLE`, `INSERT`, `SELECT`, `DELETE FROM`, `DROP TABLE`

## Conditional Writes (ETag / If-Match)

`GET /v1/kv/<key>` returns an `ETag` header (a weak SHA-256 hash of the value). `PUT` with `If-Match: W/"<etag>"` succeeds only if the stored value still matches; returns `412 Precondition Failed` otherwise. `PUT` with `If-Match: *` requires the resource to exist.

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

## Development

```powershell
npm run check
npm test
```

## License

MIT. See LICENSE in `packages/salvo-db` for details.

## Trusted Publisher (npm)

This package uses OpenID Connect (OIDC) for npm publishing. A GitHub Actions workflow at `.github/workflows/publish.yml` handles automated releases on new `main` releases.

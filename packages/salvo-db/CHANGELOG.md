# SALVO DB Changelog

All notable changes to this project will be documented in this file.

## [0.3.8] - 2026-12-08

### Changed

- **Dashboard redesign**: `src/dashboard.css` overhauled with design tokens, refined dark theme, improved accessibility (focus rings, reduced motion support), responsive layout, and polished component styling

## [0.3.7] - 2026-12-08

### Added

- **Complex SQL queries**: `src/sql.js` now supports `WHERE` clauses with comparison operators (`=`, `!=`, `<>`, `<`, `>`, `<=`, `>=`), boolean logic (`AND`, `OR`), `ORDER BY` column sorting (ASC/DESC), and `LIMIT` result paging
- **SQL WHERE**: Filter rows by column comparisons against literal values (strings, numbers, booleans, null)
- **SQL ORDER BY**: Sort SELECT results by any column in ascending or descending order
- **SQL LIMIT**: Restrict result set size with `LIMIT N`

## [0.3.6] - 2026-12-06

### Fixed

- **Auth O(n) array scan vulnerability**: `findUser` in `src/auth.js` was iterating over `database.users` array in memory. Now uses direct key-based lookup via `database.get("user:<name>")` — O(1) instead of O(n), eliminating OOM risk at scale

### Changed

- **User storage**: Users stored as individual keys `user:<lowercase-name>` in the database instead of a single `users` array; enables fast lookups and scales to millions of users
- `registerUser` now uses `database.put()` with serialized JSON; `loginUser`/`findUser` use `database.get()`

---

## [0.3.5] - 2026-12-05

### Fixed

- **CLI paste-merged commands**: Detect multi-line pasted input and show a clear error instead of silently merging commands into a single SQL query
- **SQL parser multi-statement guard**: The `sql.js` parser already rejects multi-statement input; the CLI now also prevents pasted multi-line commands from being sent as one query

### Added

- **Paste detection**: When the console receives a line containing newline or carriage-return characters (typical of pasted multi-line text), it prints `Error: Paste detected multiple commands. Please paste one command at a time.` instead of executing
- **SQL type enforcement tests**: Added coverage for NULL handling, schema type enforcement, and BigInt exact-precision arithmetic
- **README badges**: npm version badge updated to current release

---

## [0.3.4] - 2026-12-05

### Fixed

- **Null keyword handling in INSERT**: `INSERT INTO t VALUES (..., null)` now stores actual JSON `null` instead of the string `"null"`
- **Schema type enforcement on INSERT**: Values are validated against declared column types (INTEGER, TEXT, REAL, BOOLEAN); non-matching values throw `400 type_error`
- **BigInt exact-precision arithmetic**: `SELECT` expressions with large integers produce exact results instead of floating-point approximation (e.g. `SELECT 999999999999999999 * 999999999999999999` no longer yields `1e+36`)

### Added

- **BigInt literal parsing**: Integer literals exceeding `Number.MAX_SAFE_INTEGER` are parsed as BigInt for exact arithmetic
- **Server-side BigInt-safe JSON serialization**: BigInt values are serialized as exact digit strings in HTTP responses

---

## [0.3.3] - 2026-12-05

### Fixed

- **CLI console banner mode duplication**: Mode label no longer repeated on every logo row; now displayed once in side panel
- **CLI help `sql` command**: `help` now shows `sql <query>` when mode is SQL
- **SQL `SELECT` without `FROM`**: Supports constant expressions with arithmetic (`SELECT 1 + 2`, `SELECT (2+3)*4`)
- **SQL divide-by-zero**: Throws structured error instead of crashing
- **DROP TABLE row deletion bug**: Fixes race where row index was read after deletion, causing rows to be skipped

### Added

- **SQL `SELECT` expression evaluation**: `SELECT <expr> [, <expr> ...]` evaluates literals, arithmetic, booleans, and null
- **`SELECT 1 / 0` guard**: Returns structured error instead of infinite loop

---

## [0.3.2] - 2026-12-04

### Fixed

- **Breaking**: `If-Match: *` on a non-existent key now returns `412` instead of succeeding
- The race condition on concurrent `GET` → modify → `PUT` cycles is now properly detected and prevented at the database level

### Changed

- **SQL endpoint**: When `database.mode === "sql"`, `/v1/sql` requires no auth; otherwise returns `501` unless Bearer token provided
- **CLI console**: Made mode-aware (`runCli` loads mode, `renderWelcome`/`renderHelp` show mode-specific commands, new `sql` command handler)
- Developer Console `sql` command now POSTs `{query}` to `/v1/sql` and prints result/rows

### Added

- ETag/If-Match support for optimistic concurrency control on the HTTP API
  - `GET /v1/kv/<key>` now returns an `ETag` header
  - `PUT /v1/kv/<key>` accepts `If-Match` header for conditional writes
  - `If-Match: *` requires the resource to exist
  - `If-Match: W/"<etag>"` succeeds only if the current value matches
  - Returns `412 Precondition Failed` when condition not met
- New atomic `database.putIf(key, value, matches)` method for conditional writes
- ETag exposed in CORS headers (`Access-Control-Expose-Headers: etag`)
- Initial release documentation and dashboards

### Security

- ETag uses weak hash (`W/"..."`) to prevent cache-poisoning attacks
- If-Match validation happens atomically inside the write queue, not as a pre-check

---

## [0.3.1] - 2026-12-04

### Added

- **SQL mode**: sidecar `<db>.mode.json` with `{"mode":"sql","version":1}`; init asks KV vs SQL mode; server returns mode in `/v1/stats`
- **Developer Console command enhancements**: `sql <query>` command; mode-aware help; mode label in banner

---

## [0.2.0] - 2026-12-04

### Added

- ETag/If-Match support for optimistic concurrency control on the HTTP API
  - `GET /v1/kv/<key>` now returns an `ETag` header
  - `PUT /v1/kv/<key>` accepts `If-Match` header for conditional writes
  - `If-Match: *` requires the resource to exist
  - `If-Match: W/"<etag>"` succeeds only if the current value matches
  - Returns `412 Precondition Failed` when the condition is not met
- New atomic `database.putIf(key, value, matches)` method for conditional writes
- ETag exposed in CORS headers (`Access-Control-Expose-Headers: etag`)
- Initial release documentation and dashboards

### Changed

- **Breaking**: `If-Match: *` on a non-existent key now returns `412` instead of succeeding
- The race condition on concurrent `GET` → modify → `PUT` cycles is now properly detected and prevented at the database level

### Fixed

- **Critical race condition**: 20 concurrent jobs doing `GET` → append → `PUT` on the same key no longer silently lose 13/20 writes
  - Previously: last write wins, 13 updates lost
  - Now: exactly one succeeds with 204, 19 get 412 and can re-read/retry

### Security

- ETag uses weak hash (`W/"..."`) to prevent cache-poisoning attacks
- If-Match validation happens atomically inside the write queue, not as a pre-check

---

## [0.1.6] - 2026-XX-XX

- Initial release with encrypted single-file key-value store
- Local HTTP service with dashboard
- AES-256-GCM encryption with split-key support
- Developer Console CLI
- SQL endpoint (placeholder)

---
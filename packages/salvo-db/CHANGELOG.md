# SALVO DB Changelog

All notable changes to this project will be documented in this file.

## [0.2.0] - 2026-12-04

### Added

- **ETag/If-Match support** for optimistic concurrency control on the HTTP API
  - `GET /v1/kv/<key>` now returns an `ETag` header (weak SHA-256 hash of the value)
  - `PUT /v1/kv/<key>` accepts `If-Match` header for conditional writes
  - `If-Match: *` requires the resource to exist
  - `If-Match: W/"<etag>"` succeeds only if the current value matches the provided ETag
  - Returns `412 Precondition Failed` when the condition is not met
- New atomic `database.putIf(key, value, matches)` method for conditional writes evaluated inside the serialized write queue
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

*This project follows [Keep a Changelog](https://keepachangelog.com/) formatting.*
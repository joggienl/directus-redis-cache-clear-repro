# Directus `@directus/memory` Redis `clear()` sends `UNLINK` with zero arguments

Minimal, independently reproducible example of a suspected bug in the Redis-backed
KV store of `@directus/memory` (bundled with Directus):

```ts
// packages/memory/src/kv/lib/redis.ts — KvRedis.clear()
const keysStream = this.redis.scanStream({ match: withNamespace('*', this.namespace), count: 1000 });
const pipeline = this.redis.pipeline();
for await (const keys of keysStream) {
	pipeline.unlink(keys); // called even when `keys` is an empty array
}
await pipeline.exec();
```

`ioredis`' `ScanStream` pushes **every** SCAN batch, including empty ones, and
`pipeline.unlink([])` is serialized as `UNLINK` with **zero key arguments**. The
server rejects that command: `ERR wrong number of arguments for 'unlink' command`.

## Use case

A vanilla Directus 12.7.0 instance (SQLite, static admin token) with Redis configured
(`REDIS=redis://cache:6379`) plus a minimal two-part local extension:

- `extensions/articles-cache` (endpoint): `GET /articles-cache/articles` is a
  read-through cache for an `articles` collection backed by
  `createCache({ type: 'redis', namespace: 'articles-cache', redis })` from
  `@directus/memory` 4.1.3. Responses carry an `x-cache: hit|miss` header.
- `extensions/articles-invalidation` (hook): on `articles.items.create/update/delete`
  it calls `cache.clear()` — a completely normal pattern for invalidating a
  Redis-backed cache when items change.

Vanilla Directus operations alone do **not** trigger the code path: Directus's own
cache uses Keyv/`@keyv/redis` (which guards `keys.length > 0`), and its internal
`@directus/memory` usages either use the hash layout (`clear()` unlinks a single key)
or never call `clear()`. Hence the minimal extension.

## Reproduce

Requires Docker Compose and Node.js 20+:

```sh
node verify.mjs                  # Redis 8.12.0 (default, public reproduction)
node verify.mjs --backend valkey # Valkey 9.2.1
```

`verify.mjs` installs the pinned extension dependencies (`npm ci`,
`@directus/memory@4.1.3` + `ioredis@5.8.2`), recreates the isolated Compose project
`directus-redis-cache-clear-repro` (`directus/directus:12.7.0`, `redis:8.12.0` or
`valkey/valkey:9.2.1`, both pinned), waits for readiness, then drives real API
operations:

1. `POST /collections` (articles), `POST /items/articles` → hook calls
   `cache.clear()` on the still **empty** namespace
2. `GET /articles-cache/articles` → `x-cache: miss` (result stored in Redis),
   again → `x-cache: hit`
3. `PATCH /items/articles/1` → `cache.clear()` with keys present; next GET →
   `miss` (invalidation works)
4. Two consecutive `PATCH`es → the second `clear()` runs on the empty namespace

It then resets `CONFIG RESETSTAT`, and collects evidence: `KEYS *`,
`INFO commandstats`, a raw RESP frame `*1\r\n$6\r\nUNLINK\r\n` (exactly what
`pipeline.unlink([])` sends), and the full Directus container logs.

## Verified results

Executed on macOS (Docker 29.8.2) against both backends. Identical results:

| Observation | Redis 8.12.0 | Valkey 9.2.1 |
|---|---|---|
| `cmdstat_unlink` after scenario | `calls=3, rejected_calls=2` | `calls=3, rejected_calls=2` |
| `cmdstat_scan` | `calls=4, rejected_calls=0` | `calls=4, rejected_calls=0` |
| Server reply to raw zero-arg `UNLINK` | `ERR wrong number of arguments for 'unlink' command` | same |
| `ReplyError` / unhandled rejection in Directus logs | none | none |
| Cache behavior (`miss`→`hit`→invalidate on PATCH→`miss`) | correct | correct |

The two `rejected_calls` correspond exactly to the two `clear()` calls that ran
while the namespace was empty (after `POST /items/articles`, and after the second
consecutive `PATCH`); the three accepted calls are the `clear()` runs that found
keys. `KEYS *` afterwards contains only Directus's own `permissions` hash — the
namespace was cleaned correctly.

### Expected vs actual

- **Expected:** `clear()` only sends `UNLINK` for non-empty key batches.
- **Actual (verified):** whenever a SCAN batch is empty — which is the common
  case for an empty or sparsely populated namespace — `UNLINK` is sent with zero
  arguments and rejected by both Redis and Valkey (`rejected_calls` grows on every
  such `clear()`).

### Invalid command vs. unhandled promise rejection — they are not the same here

With the pinned `ioredis@5.8.2`, `pipeline.exec()` **resolves** with per-command
`[err, result]` tuples instead of rejecting, and `KvRedis.clear()` ignores those
tuples. Therefore:

- the invalid command **is** sent and rejected server-side (visible in
  `INFO commandstats` as `cmdstat_unlink rejected_calls`, and to anything watching
  the traffic), but
- `await cache.clear()` **does not throw** and no unhandled promise rejection
  appears in the Directus logs — confirmed by grepping the full container logs
  (0 matches for `ReplyError`, `wrong number of arguments`, `unhandled`).

So a `ReplyError: ERR wrong number of arguments for 'unlink' command` observed in
application logs is *not* produced by this code path under ioredis 5.8.2; if seen,
it comes from a different call site (e.g. a direct `redis.unlink([])`). The bug as
filed stands on its own: an invalid command is sent on every empty-batch `clear()`.

## Suggested minimal fix

Guard the pipeline call (and skip `exec()` when nothing was queued):

```ts
for await (const keys of keysStream) {
	if (keys.length > 0) pipeline.unlink(keys);
}
if (pipeline.length > 0) await pipeline.exec();
```

A regression test can use a real Redis (or `ioredis-mock` with explicit
`unlink` arity checking): call `clear()` on an empty namespace and assert that no
`UNLINK` command is sent / no `rejected_calls` appear in `INFO commandstats`.

## Versions verified available and used

- `directus/directus:12.7.0` (Docker Hub; bundles `@directus/memory` 4.1.3 and
  `ioredis` 5.8.2 — confirmed inside the image)
- `redis:8.12.0`, `valkey/valkey:9.2.1` (Docker Hub)
- `@directus/memory@4.1.3` (npm, latest), `ioredis@5.8.2` (npm)
- SQLite via `DB_CLIENT=sqlite3`

## Cleanup

```sh
docker compose down -v
```

> [!CAUTION]
> Disposable test instance with hard-coded **test-only credentials** and
> loopback-bound ports. `node verify.mjs` starts with `docker compose down -v`,
> deleting existing volumes of the `directus-redis-cache-clear-repro` Compose
> project. Do not use in production.

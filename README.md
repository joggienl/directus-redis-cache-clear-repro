# `@directus/memory` `KvRedis.clear()` sends `UNLINK` with zero arguments

Minimal, self-contained reproduction of a bug in the Redis-backed KV store of
`@directus/memory` (the package Directus bundles): when `clear()` runs while the
cache namespace is empty, a SCAN batch is empty and `pipeline.unlink([])` is sent
as `UNLINK` with **zero key arguments**, which Redis and Valkey reject with
`ERR wrong number of arguments for 'unlink' command`.

The buggy code (`@directus/memory@4.1.3`, `packages/memory/src/kv/lib/redis.ts`):

```ts
const keysStream = this.redis.scanStream({ match: withNamespace('*', this.namespace), count: 1000 });
const pipeline = this.redis.pipeline();
for await (const keys of keysStream) {
	pipeline.unlink(keys); // called even when `keys` is an empty array
}
await pipeline.exec();
```

## Reproduce

Requires Docker Compose and Node.js 20+:

```sh
node verify.mjs                  # Redis 8.12.0 (default)
node verify.mjs --backend valkey # Valkey 9.2.1
```

That's the whole reproduction. `verify.mjs` installs the pinned dependencies from
the committed lockfile (`npm ci`; `@directus/memory@4.1.3` + `ioredis@5.8.2`),
starts an isolated cache container (`redis:8.12.0` or `valkey/valkey:9.2.1`),
and drives a realistic cache lifecycle with the official package — no Directus
installation, database or extensions needed:

1. create a Redis-backed cache (`createCache({ type: 'redis', namespace: 'articles-cache', redis })`)
2. cache a query result and read it back (`miss` → `hit`, asserted)
3. `clear()` while keys exist → valid `UNLINK` (asserted: 0 rejected)
4. repopulate, `clear()` again → valid `UNLINK`
5. `clear()` again before repopulating → empty SCAN batch → `UNLINK` with zero args (asserted: 1 rejected)
6. verify the cache still works afterwards (asserted)

Server-side evidence (`INFO commandstats` deltas around each individual `clear()`,
`KEYS`) is collected with `redis-cli`/`valkey-cli` inside the cache container, and
all cache behavior is asserted with Node's built-in `node:assert`.

## Verified results

Executed on macOS (Docker 29.8.2, Node 26) against both backends. Identical results:

| Observation | Redis 8.12.0 | Valkey 9.2.1 |
|---|---|---|
| `clear()` with keys present | `UNLINK sent=1, rejected=0` (per call) | same |
| `clear()` on empty namespace | `UNLINK sent=0, rejected=1` | same |
| `cmdstat_unlink` after the run | `calls=2, rejected_calls=1` | same |
| cache behavior (miss→hit→invalidate→miss, usable after) | correct | correct |
| process `unhandledRejection` count (plain ioredis 5.8.2, no instrumentation) | 0 | 0 |

(Note: arity-rejected commands increment `rejected_calls` but not `calls` in
`INFO commandstats`.)

### Expected vs actual

- **Expected:** `clear()` only sends `UNLINK` for non-empty key batches.
- **Actual (verified):** whenever a SCAN batch is empty — the common case for an
  empty or sparsely populated namespace — `UNLINK` is sent with zero arguments and
  rejected by the server on every such `clear()`.

### Invalid command vs. unhandled promise rejection

With ioredis 5.8.2 alone, `pipeline.exec()` **resolves** with per-command
`[err, result]` tuples and `clear()` ignores them, so `await cache.clear()` does
not throw and **no unhandled promise rejection occurs** (asserted in the script:
count 0). The invalid command is sent and rejected server-side (visible in
`INFO commandstats`), but nothing surfaces in the application.

The `ReplyError: ERR wrong number of arguments for 'unlink' command` unhandled
rejection seen in our application is reproduced **only when `@sentry/node`'s
ioredis instrumentation is active** (enabled via the default integrations, even
without explicitly registering `Sentry.redisIntegration()`). That is a separate
issue, reproduced minimally in [`sentry-repro/`](sentry-repro/README.md).

## Suggested minimal fix

```ts
for await (const keys of keysStream) {
	if (keys.length === 0) continue;
	pipeline.unlink(keys);
}
```

Validated locally against both backends with Sentry enabled: with this guard, no
`UNLINK` is sent for empty batches (`rejected_calls=0`) and the associated
unhandled rejection disappears. A regression test can extend the existing mocked
SCAN-stream unit test
(`packages/memory/src/kv/lib/redis.test.ts`) with an empty batch and assert that
`unlink()` is not called for it — no new test dependencies needed.

## Versions

- `@directus/memory@4.1.3`, `ioredis@5.8.2` (npm, pinned in `package-lock.json`)
- `redis:8.12.0`, `valkey/valkey:9.2.1` (Docker Hub)
- Directus 12.7.0 bundles `@directus/memory` 4.1.3 and `ioredis` 5.8.2 (confirmed in
  the `directus/directus:12.7.0` image); this repro does not require Directus itself.

## Cleanup

```sh
docker compose down -v
```

> [!CAUTION]
> Disposable test environment with loopback-bound ports. `node verify.mjs` starts
> with `docker compose down -v`, deleting existing volumes of the
> `directus-redis-cache-clear-repro` Compose project. Do not use in production.

# Sentry (`@sentry/node`) turns rejected ioredis pipeline commands into unhandled promise rejections

Separate, minimal reproduction of the Sentry side of the issue observed in our
Directus application:

```text
This error originated either by throwing inside of an async function without a catch block,
or by rejecting a promise which was not handled with .catch(). The promise rejected with the reason:
ReplyError: ERR wrong number of arguments for 'unlink' command
```

## Mechanism (verified against `@sentry/node@11.21.0` and `11.1.0`)

- With default integrations, `redisIntegration()` is active even when
  `Sentry.redisIntegration()` is not registered explicitly. For ioredis `<5.11`
  it wraps `Redis#sendCommand` (orchestrion `kind: 'Async'`).
- The wrapper returns a **new** promise (`promise.then(ok, err => { ...; throw err; })`).
  ioredis' pipeline calls `redis.sendCommand(cmd, stream)` and **ignores the return
  value** (the real `command.promise` is handled internally, so `pipeline.exec()`
  resolves with `[err, result]` tuples). The wrapper's new promise therefore
  rejects **unhandled** whenever any command in a pipeline fails.
- Sentry's own `unhandledRejection` handler then logs the message above and
  reports the rejection as an error event.

So Sentry introduces an **additional** rejected promise; without Sentry there is
none (ioredis handles the command rejection inside the pipeline).

## Reproduce

With the cache server from the repo root running (`docker compose up -d` in `..`;
default `redis:8.12.0` on `127.0.0.1:16379`, or `CACHE_IMAGE=valkey/valkey:9.2.1
docker compose up -d` and `REDIS_URL=redis://127.0.0.1:16379`):

```sh
cd sentry-repro
npm ci
node --import @sentry/node/import repro.mjs redis      # default integrations: Redis tracing ON
node --import @sentry/node/import repro.mjs no-redis   # Sentry, "Redis" integration filtered out
node --import @sentry/node/import repro.mjs none       # no Sentry
```

No telemetry is sent anywhere: the script uses a no-op transport and only captures
events via `beforeSend`. Sentry is initialized before ioredis is imported.

The scenario is the cache lifecycle from `../verify.mjs` (the empty-namespace
`clear()` that sends a zero-arg `UNLINK`), plus a pipeline `INCR` on a string key
to show the behavior is **not UNLINK-specific** — any rejected command in a
pipeline triggers it.

## Verified results (`@sentry/node@11.21.0`, reproduced identically on `11.1.0`, Redis 8.12.0 and Valkey 9.2.1)

| mode | unhandled rejections | Sentry error events | invalid UNLINK still sent (server-side) |
|---|---|---|---|
| `none` (no Sentry) | 0 | 0 | yes (`rejected_calls=1`) |
| `no-redis` (Sentry, Redis integration removed) | 0 | 0 | yes (`rejected_calls=1`) |
| `redis` (Sentry default integrations) | 2 (zero-arg `UNLINK` + rejected `INCR`) | 2 | yes (`rejected_calls=1`) |

In all modes the cache operations complete successfully (`clear()` resolves, the
cache stays usable) and the process does not crash — Sentry's own
`unhandledRejection` handler prevents Node's default crash behavior. The impact
is therefore monitoring noise (spurious error events / log lines), not
availability.

## Mitigation

Disabling only the Redis instrumentation removes the unhandled rejections while
keeping normal error monitoring, other tracing integrations and profiling:

```ts
Sentry.init({
	// ...
	integrations: (defaults) => defaults.filter((i) => i.name !== 'Redis'),
});
```

Verified above (`no-redis` mode): 0 unhandled rejections, 0 spurious events.

This behavior warrants a separate upstream issue against
`getsentry/sentry-javascript`: the `Async` wrapper should not return a new
re-throwing promise for native promises when callers may ignore the return value
(the ioredis pipeline path), or should side-chain instead.

// Minimal reproduction of the @sentry/node x ioredis interaction:
//
// With Sentry's default integrations (which include Redis tracing) and
// ioredis < 5.11, Sentry's orchestrion wrapper around Redis#sendCommand
// returns a NEW promise that re-throws on rejection. ioredis' pipeline ignores
// the return value of sendCommand (the per-command rejection is handled
// internally via command.promise), so the wrapper's promise is left unhandled:
// every rejected command inside a pipeline surfaces as an unhandled promise
// rejection and is reported to Sentry as an error event.
//
// @directus/memory's KvRedis.clear() triggers this with `UNLINK` (zero args)
// whenever the namespace is empty — see ../verify.mjs for that bug alone.
//
// Usage (from this directory, with the cache server from the repo root running:
// `docker compose up -d` in ..):
//   node --import @sentry/node/import repro.mjs redis      # default integrations (Redis tracing ON)
//   node --import @sentry/node/import repro.mjs no-redis   # Sentry, but the "Redis" integration removed
//   node --import @sentry/node/import repro.mjs none       # no Sentry at all
//
// No telemetry leaves the machine: a no-op transport is used and events are
// only captured via beforeSend.
import assert from 'node:assert/strict';

const mode = process.argv[2] ?? 'redis';
const REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:16379';

const sentryEvents = [];
const unhandled = [];
process.on('unhandledRejection', (reason) => {
	unhandled.push(reason);
	console.log(`[process] unhandledRejection: ${reason?.name}: ${reason?.message}`);
});

if (mode !== 'none') {
	const Sentry = await import('@sentry/node');
	Sentry.init({
		// syntactically valid DSN, but the custom transport below is a no-op:
		// nothing is ever sent anywhere
		dsn: 'https://0123456789abcdef0123456789abcdef@127.0.0.1:9/1',
		transport: () => ({ send: async () => ({ statusCode: 200 }), flush: async () => true }),
		tracesSampleRate: 1.0,
		beforeSend: (event) => {
			sentryEvents.push(event);
			const exc = event.exception?.values?.[0];
			console.log(`[sentry] captured error event: ${exc?.type ?? ''}: ${exc?.value ?? ''}`);
			return null;
		},
		integrations: mode === 'no-redis' ? (defaults) => defaults.filter((i) => i.name !== 'Redis') : undefined,
	});
	console.log(`[sentry] initialized, mode=${mode}, Redis integration present: ${Sentry.getClient()?.getIntegrationByName('Redis') != null}`);
} else {
	console.log('[sentry] not initialized (mode=none)');
}

// ioredis must be loaded AFTER Sentry.init so the instrumentation hook applies.
const { default: Redis } = await import('ioredis');
const { createCache } = await import('@directus/memory');

const redis = new Redis(REDIS_URL);
await new Promise((resolve, reject) => {
	redis.once('ready', resolve);
	redis.once('error', reject);
});

const cache = createCache({ type: 'redis', namespace: 'sentry-repro', redis });
await redis.config('resetstat');

console.log('\n--- cache lifecycle: clear() on an empty namespace sends UNLINK with 0 args ---');
await cache.set('k', [{ id: 1 }]);
assert.deepEqual(await cache.get('k'), [{ id: 1 }]);
await cache.clear(); // keys present -> valid UNLINK
await cache.clear(); // namespace empty -> UNLINK with zero arguments -> server rejects
assert.equal(await cache.get('k'), undefined);
await cache.set('k', 'still-works'); // cache operations still complete
assert.equal(await cache.get('k'), 'still-works');
console.log('cache lifecycle completed: clear() resolved, cache still usable');

console.log('\n--- generality: any rejected command in a pipeline (here INCR on a string) ---');
await redis.set('sentry-repro:str', 'x');
const result = await redis.pipeline().incr('sentry-repro:str').get('sentry-repro:str').exec();
console.log(`pipeline.exec() resolved with: ${JSON.stringify(result.map(([e, v]) => [e?.message ?? null, v]))}`);

await new Promise((r) => setTimeout(r, 500)); // let unhandledRejection handlers fire

const info = await redis.info('commandstats');
const unlink = info.split('\n').find((l) => l.trim().startsWith('cmdstat_unlink'))?.trim();
console.log(`\nserver cmdstat_unlink: ${unlink}`);

console.log('\n--- summary ---');
console.log(`mode=${mode}`);
console.log(`unhandledRejection count: ${unhandled.length}`);
for (const r of unhandled) console.log(`  - ${r?.name}: ${r?.message}`);
console.log(`sentry error events captured: ${sentryEvents.length}`);

if (mode === 'redis') {
	assert.ok(
		unhandled.some((r) => /wrong number of arguments for 'unlink' command/.test(r?.message ?? '')),
		'expected an unhandled rejection for the zero-arg UNLINK',
	);
	assert.ok(
		unhandled.some((r) => /not an integer/.test(r?.message ?? '')),
		'expected an unhandled rejection for the rejected INCR too (not UNLINK-specific)',
	);
	assert.ok(sentryEvents.length >= 2, 'expected Sentry to capture both as error events');
} else {
	assert.equal(unhandled.length, 0, `mode=${mode}: no unhandled rejections expected`);
	assert.equal(sentryEvents.length, 0, `mode=${mode}: no Sentry error events expected`);
}
console.log(`\nOK (${mode}): assertions passed`);

redis.disconnect();
process.exit(0);

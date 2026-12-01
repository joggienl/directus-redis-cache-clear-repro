// Reproduction for the @directus/memory bug: KvRedis.clear() calls
// pipeline.unlink(keys) even when a Redis SCAN batch is empty, which sends
// `UNLINK` with zero key arguments. The server rejects that command with
// "ERR wrong number of arguments for 'unlink' command".
//
// Standalone: uses the official @directus/memory package (pinned, installed
// from the committed lockfile) against a real Redis/Valkey server in Docker.
// No Directus installation, database or extensions needed.
//
// Usage:
//   node verify.mjs                  # Redis 8.12.0 (default, public repro)
//   node verify.mjs --backend valkey # Valkey 9.2.1
//
// Requires Docker Compose and Node.js 20+.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const backendArg = process.argv.indexOf('--backend');
const backend = backendArg === -1 ? 'redis' : process.argv[backendArg + 1];

if (!['redis', 'valkey'].includes(backend)) {
	console.error(`Unknown backend "${backend}". Use "redis" (default) or "valkey".`);
	process.exit(2);
}

const CACHE_IMAGE = backend === 'valkey' ? 'valkey/valkey:9.2.1' : 'redis:8.12.0';
const CACHE_CLI = backend === 'valkey' ? 'valkey-cli' : 'redis-cli';
const CACHE_PORT = 16379;
const NAMESPACE = 'articles-cache';

const composeEnv = { ...process.env, CACHE_IMAGE };

function docker(...args) {
	const result = spawnSync('docker', ['compose', ...args], { cwd: root, encoding: 'utf8', env: composeEnv });
	if (result.error) throw result.error;
	if (result.status !== 0) {
		throw new Error(`docker compose ${args.join(' ')} failed:\n${result.stderr || result.stdout}`);
	}
	return result.stdout;
}

// Run a command with the server's own CLI inside the cache container.
function cacheCli(...args) {
	const result = spawnSync('docker', ['compose', 'exec', '-T', 'cache', CACHE_CLI, ...args], {
		cwd: root,
		encoding: 'utf8',
		env: composeEnv,
	});
	if (result.error) throw result.error;
	if (result.status !== 0) {
		throw new Error(`${CACHE_CLI} ${args.join(' ')} failed:\n${result.stderr || result.stdout}`);
	}
	return result.stdout.trim();
}

function dockerLogs() {
	// `docker compose logs` includes both stdout and stderr of the containers.
	return docker('logs', '--no-color');
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(label, check, timeoutMs = 120_000) {
	const deadline = Date.now() + timeoutMs;
	let lastError;
	while (Date.now() < deadline) {
		try {
			if (await check()) return;
		} catch (error) {
			lastError = error;
		}
		await sleep(500);
	}
	throw new Error(`Timed out waiting for ${label}${lastError ? ` (last error: ${lastError.message})` : ''}`);
}

// --- Server-side command statistics (read via the in-container CLI) ---------

function unlinkStats() {
	const info = cacheCli('info', 'commandstats');
	const line = info.split('\n').find((l) => l.trim().startsWith('cmdstat_unlink'));
	if (!line) return { calls: 0, rejected: 0 };
	return {
		calls: Number(/calls=(\d+)/.exec(line)[1]),
		// arity-rejected commands increment rejected_calls but not calls
		rejected: Number(/rejected_calls=(\d+)/.exec(line)?.[1] ?? 0),
	};
}

async function measure(label, fn) {
	const before = unlinkStats();
	const result = await fn();
	const after = unlinkStats();
	const delta = { calls: after.calls - before.calls, rejected: after.rejected - before.rejected };
	console.log(`  ${label}: UNLINK sent=${delta.calls}, rejected by server=${delta.rejected}`);
	return { result, delta };
}

// --- Main ---------------------------------------------------------------------

async function main() {
	console.log(`Backend: ${backend} (${CACHE_IMAGE})`);
	console.log(`Package: @directus/memory@4.1.3 + ioredis@5.8.2 (from committed package-lock.json)`);

	if (!existsSync(path.join(root, 'node_modules', '@directus', 'memory'))) {
		console.log('\nInstalling pinned dependencies from the lockfile (npm ci)...');
		const result = spawnSync('npm', ['ci', '--no-audit', '--no-fund'], { cwd: root, encoding: 'utf8' });
		if (result.status !== 0) throw new Error(`npm ci failed:\n${result.stderr || result.stdout}`);
	}

	console.log('\nRecreating the disposable directus-redis-cache-clear-repro Docker project...');
	docker('down', '-v', '--remove-orphans');
	docker('up', '-d');

	console.log('Waiting for the cache server...');
	await until('cache PING', () => cacheCli('ping') === 'PONG', 60_000);

	// Zero the server-side command statistics so every rejected command below is
	// attributable to this reproduction run.
	cacheCli('config', 'resetstat');

	// Track process-level unhandled rejections: with plain ioredis 5.8.2 (no
	// instrumentation) there should be none, because pipeline.exec() resolves
	// with per-command [err, result] tuples.
	const unhandledRejections = [];
	process.on('unhandledRejection', (reason) => unhandledRejections.push(reason));

	// Load the pinned packages only after the environment is up.
	const { default: Redis } = await import('ioredis');
	const { createCache } = await import('@directus/memory');

	const redis = new Redis(`redis://127.0.0.1:${CACHE_PORT}`);
	await new Promise((resolve, reject) => {
		redis.once('ready', resolve);
		redis.once('error', reject);
	});

	// A Redis-backed cache from the official @directus/memory package — the same
	// store Directus uses internally. Default (non-hash) layout: each entry is its
	// own namespaced key.
	const cache = createCache({ type: 'redis', namespace: NAMESPACE, redis });

	console.log('\n--- Realistic cache lifecycle ---');

	// 1. Read before anything is cached: miss.
	assert.equal(await cache.get('articles:list'), undefined, 'expected cache miss');
	console.log('1. get before set -> miss (undefined)');

	// 2. Cache a query result, then read it back: hit.
	const articles = [{ id: 1, title: 'Hello' }];
	await cache.set('articles:list', articles);
	assert.deepEqual(await cache.get('articles:list'), articles, 'expected cache hit with stored value');
	console.log('2. set + get -> hit, stored value returned');

	// 3. Invalidate after the underlying data changed, while the namespace is
	//    populated: SCAN returns a non-empty batch -> valid UNLINK.
	const clear1 = await measure('3. clear() with keys present', () => cache.clear());
	assert.equal(clear1.delta.rejected, 0, 'UNLINK with keys must not be rejected');
	assert.equal(await cache.get('articles:list'), undefined, 'cache must be empty after clear()');
	console.log('   get after clear -> miss (invalidation worked)');

	// 4. Data changes again before the cache was repopulated: clear() runs on the
	//    now-empty namespace -> SCAN returns an empty batch -> UNLINK with zero
	//    arguments -> rejected by the server.
	await cache.set('articles:list', [{ id: 1, title: 'Updated' }]);
	await measure('4. clear() with keys present (repopulated)', () => cache.clear());
	const clear2 = await measure('5. clear() again on the EMPTY namespace', () => cache.clear());
	assert.equal(await cache.get('articles:list'), undefined, 'cache must still be empty');
	const keysAfter = cacheCli('keys', `${NAMESPACE}:*`);
	console.log(`   KEYS ${NAMESPACE}:* after -> ${keysAfter === '' ? '(empty)' : keysAfter}`);

	// The cache itself keeps working after the rejected command.
	await cache.set('articles:list', [{ id: 1, title: 'Updated again' }]);
	assert.deepEqual(await cache.get('articles:list'), [{ id: 1, title: 'Updated again' }]);
	console.log('6. set + get after the rejected clear() -> still works');

	console.log('\n--- Evidence ---');
	const finalStats = unlinkStats();
	console.log(`INFO commandstats cmdstat_unlink (whole run): calls=${finalStats.calls}, rejected_calls=${finalStats.rejected}`);
	const scanInfo = cacheCli('info', 'commandstats').split('\n').find((l) => l.trim().startsWith('cmdstat_scan'))?.trim();
	console.log(`INFO commandstats ${scanInfo}`);
	console.log(`process unhandledRejection count (no instrumentation): ${unhandledRejections.length}`);

	console.log('\n--- Verdict ---');
	if (clear2.delta.rejected > 0) {
		console.log(
			`REPRODUCED (${backend}): clear() on an empty namespace sent UNLINK with zero arguments; ` +
			`the server rejected it (${clear2.delta.rejected} rejected call(s)), while clear() with keys ` +
			`present sent valid UNLINK commands.`,
		);
		console.log(
			'Note: with ioredis 5.8.2 alone, pipeline.exec() RESOLVES with per-command [err, result] tuples ' +
			'and clear() ignores them, so await cache.clear() does not throw and no unhandled promise ' +
			'rejection occurs (count above). The invalid command is visible server-side via commandstats.',
		);
	} else {
		console.log(`NOT REPRODUCED (${backend}): no rejected UNLINK commands were observed.`);
		process.exitCode = 1;
	}

	assert.equal(unhandledRejections.length, 0, 'no unhandled rejections expected without instrumentation');

	redis.disconnect();
	console.log('\nEnvironment left running for inspection. Tear down with: docker compose down -v');
}

main().catch((error) => {
	console.error(`\nVALIDATION INCOMPLETE: ${error.message}`);
	try {
		console.error('\n--- Container logs (stdout and stderr) ---');
		console.error(dockerLogs().split('\n').slice(-40).join('\n'));
	} catch { /* docker may be unavailable */ }
	process.exitCode = 1;
});

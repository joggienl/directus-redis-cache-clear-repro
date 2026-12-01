// Reproduction / verification script for the suspected @directus/memory
// KvRedis.clear() bug: pipeline.unlink(keys) is called even when a Redis SCAN
// batch is empty, which sends `UNLINK` with zero arguments and makes the server
// reply "ERR wrong number of arguments for 'unlink' command".
//
// Usage:
//   node verify.mjs                  # Redis 8.12.0 (default, public repro)
//   node verify.mjs --backend valkey # Valkey 9.2.1
//
// Requires Docker Compose and Node.js 20+. No npm dependencies: talks RESP to
// the cache directly over TCP.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const backend = process.argv.includes('--backend')
	? process.argv[process.argv.indexOf('--backend') + 1]
	: 'redis';

if (!['redis', 'valkey'].includes(backend)) {
	console.error(`Unknown backend "${backend}". Use "redis" (default) or "valkey".`);
	process.exit(2);
}

const CACHE_IMAGE = backend === 'valkey' ? 'valkey/valkey:9.2.1' : 'redis:8.12.0';
const CACHE_HOST = '127.0.0.1';
const CACHE_PORT = 16379;
const ORIGIN = 'http://127.0.0.1:18055';
const TOKEN = 'local-cache-clear-repro-token';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function docker(...args) {
	const result = spawnSync('docker', ['compose', ...args], {
		cwd: root,
		encoding: 'utf8',
		env: { ...process.env, CACHE_IMAGE },
	});
	if (result.error) throw result.error;
	if (result.status !== 0) {
		throw new Error(`docker compose ${args.join(' ')} failed:\n${result.stderr || result.stdout}`);
	}
	return result.stdout;
}

function logs() {
	return docker('logs', '--no-color', 'directus');
}

async function until(label, check, timeoutMs = 180_000) {
	const deadline = Date.now() + timeoutMs;
	let lastError;
	while (Date.now() < deadline) {
		try {
			const value = await check();
			if (value) return value;
		} catch (error) {
			lastError = error;
		}
		await sleep(500);
	}
	throw new Error(`Timed out waiting for ${label}${lastError ? ` (last error: ${lastError.message})` : ''}`);
}

async function api(pathname, init = {}) {
	const response = await fetch(`${ORIGIN}${pathname}`, {
		...init,
		headers: {
			Authorization: `Bearer ${TOKEN}`,
			...(init.body ? { 'Content-Type': 'application/json' } : {}),
			...(init.headers ?? {}),
		},
	});
	const text = await response.text();
	if (!response.ok) {
		throw new Error(`${init.method || 'GET'} ${pathname}: HTTP ${response.status}\n${text}`);
	}
	return text ? JSON.parse(text) : null;
}

// --- Minimal RESP client (no dependencies) ---------------------------------

function encodeCommand(args) {
	const parts = [`*${args.length}\r\n`];
	for (const arg of args) {
		const buf = Buffer.from(String(arg));
		parts.push(`$${buf.length}\r\n`, buf, '\r\n');
	}
	return Buffer.concat(parts.map((p) => (Buffer.isBuffer(p) ? p : Buffer.from(p))));
}

class RespClient {
	constructor(host, port) {
		this.host = host;
		this.port = port;
		this.buffer = Buffer.alloc(0);
		this.waiters = [];
	}

	connect() {
		return new Promise((resolve, reject) => {
			this.socket = net.createConnection({ host: this.host, port: this.port });
			this.socket.once('connect', () => resolve());
			this.socket.once('error', reject);
			this.socket.once('close', () => reject(new Error('connection closed before connect')));
			this.socket.on('data', (chunk) => {
				this.buffer = Buffer.concat([this.buffer, chunk]);
				this.drain();
			});
		});
	}

	drain() {
		for (;;) {
			const parsed = parseReply(this.buffer);
			if (!parsed) return;
			this.buffer = this.buffer.subarray(parsed.consumed);
			const waiter = this.waiters.shift();
			if (waiter) waiter(parsed.value);
		}
	}

	call(...args) {
		return this.roundTrip(encodeCommand(args));
	}

	// Send a raw frame (used to prove what the server replies to `UNLINK` with no args)
	raw(frame) {
		return this.roundTrip(frame);
	}

	roundTrip(frame) {
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error('RESP round-trip timed out')), 5000);
			this.waiters.push((value) => {
				clearTimeout(timer);
				resolve(value);
			});
			const onFail = (err) => {
				clearTimeout(timer);
				reject(err);
			};
			this.socket.once('error', onFail);
			this.socket.once('close', () => onFail(new Error('connection closed')));
			this.socket.write(frame);
		});
	}

	close() {
		this.socket?.destroy();
	}
}

function parseReply(buf) {
	const type = String.fromCharCode(buf[0]);
	const lineEnd = buf.indexOf('\r\n');
	if (buf[0] === undefined || (type !== '+' && type !== '-' && type !== ':' && lineEnd === -1)) return null;

	if (type === '+' || type === '-') {
		const message = buf.subarray(1, lineEnd).toString();
		return { value: type === '-' ? new Error(message) : message, consumed: lineEnd + 2 };
	}

	if (type === ':') {
		return { value: Number(buf.subarray(1, lineEnd).toString()), consumed: lineEnd + 2 };
	}

	if (type === '$') {
		const len = Number(buf.subarray(1, lineEnd).toString());
		if (len === -1) return { value: null, consumed: lineEnd + 2 };
		const end = lineEnd + 2 + len + 2;
		if (buf.length < end) return null;
		return { value: buf.subarray(lineEnd + 2, lineEnd + 2 + len).toString(), consumed: end };
	}

	if (type === '*') {
		const count = Number(buf.subarray(1, lineEnd).toString());
		if (count === -1) return { value: null, consumed: lineEnd + 2 };
		let offset = lineEnd + 2;
		const items = [];
		for (let i = 0; i < count; i++) {
			const parsed = parseReply(buf.subarray(offset));
			if (!parsed) return null;
			items.push(parsed.value);
			offset += parsed.consumed;
		}
		return { value: items, consumed: offset };
	}

	throw new Error(`Unsupported RESP type "${type}"`);
}

// --- Reproduction scenario ---------------------------------------------------

async function main() {
	console.log(`Backend: ${backend} (${CACHE_IMAGE})`);
	console.log(`Directus: directus/directus:12.7.0 (bundles @directus/memory 4.1.3 + ioredis 5.8.2)`);

	const extensionDir = path.join(root, 'extensions', 'articles-cache');
	if (!existsSync(path.join(extensionDir, 'node_modules'))) {
		console.log('\nInstalling pinned extension dependencies (npm ci)...');
		const result = spawnSync('npm', ['ci', '--no-audit', '--no-fund'], { cwd: extensionDir, encoding: 'utf8' });
		if (result.status !== 0) throw new Error(`npm ci failed:\n${result.stderr || result.stdout}`);
	}

	console.log('\nRecreating the disposable directus-redis-cache-clear-repro Docker project...');
	docker('down', '-v', '--remove-orphans');
	docker('up', '-d');

	console.log('Waiting for the cache server...');
	await until('cache PING', async () => {
		const client = new RespClient(CACHE_HOST, CACHE_PORT);
		try {
			await client.connect();
			const pong = await client.call('PING');
			client.close();
			return pong === 'PONG';
		} catch {
			return false;
		}
	}, 60_000);

	console.log('Waiting for Directus and the extension...');
	await until('Directus API + extension logs', async () => {
		let healthy = false;
		try {
			healthy = (await fetch(`${ORIGIN}/server/ping`, { signal: AbortSignal.timeout(2000) })).ok;
		} catch { /* not ready yet */ }
		const output = logs();
		return (
			healthy &&
			output.includes('[ARTICLES-CACHE] connected to redis') &&
			output.includes('[ARTICLES-CACHE] endpoint registered')
		);
	}, 240_000);

	const cache = new RespClient(CACHE_HOST, CACHE_PORT);
	await cache.connect();

	// Zero the server-side command statistics so every rejected command below is
	// attributable to this reproduction run.
	await cache.call('CONFIG', 'RESETSTAT');

	console.log('\n--- Scenario: realistic Directus API operations ---');

	// 1. Create the articles collection and one article. The extension hook fires
	//    on articles.items.create and calls cache.clear() while the cache namespace
	//    is still EMPTY -> SCAN returns an empty batch.
	await api('/collections', {
		method: 'POST',
		body: JSON.stringify({
			collection: 'articles',
			schema: {},
			meta: { note: 'repro' },
			fields: [
				{ field: 'id', type: 'integer', meta: { hidden: true }, schema: { is_primary_key: true, has_auto_increment: true } },
				{ field: 'title', type: 'string', schema: {} },
			],
		}),
	});
	console.log('1. POST /collections (articles)');

	const created = await api('/items/articles', { method: 'POST', body: JSON.stringify({ title: 'Hello' }) });
	const articleId = created.data.id;
	console.log(`2. POST /items/articles -> id=${articleId}  (hook: cache.clear() on EMPTY namespace)`);

	// 2. First read: cache miss, result is stored in Redis.
	const first = await fetch(`${ORIGIN}/articles-cache/articles`, { headers: { Authorization: `Bearer ${TOKEN}` } });
	const firstBody = await first.json();
	console.log(`3. GET /articles-cache/articles -> x-cache=${first.headers.get('x-cache')} (${firstBody.data?.length} article(s))`);

	// 3. Second read: served from the cache.
	const second = await fetch(`${ORIGIN}/articles-cache/articles`, { headers: { Authorization: `Bearer ${TOKEN}` } });
	const secondBody = await second.json();
	console.log(`4. GET /articles-cache/articles -> x-cache=${second.headers.get('x-cache')}`);

	// 4. Update the article through the regular Items API: hook fires cache.clear()
	//    while a matching key EXISTS (single non-empty SCAN batch -> valid UNLINK).
	await api(`/items/articles/${articleId}`, { method: 'PATCH', body: JSON.stringify({ title: 'Updated' }) });
	console.log(`5. PATCH /items/articles/${articleId}  (hook: cache.clear() with keys present)`);

	const third = await fetch(`${ORIGIN}/articles-cache/articles`, { headers: { Authorization: `Bearer ${TOKEN}` } });
	const thirdBody = await third.json();
	console.log(`6. GET /articles-cache/articles -> x-cache=${third.headers.get('x-cache')} (cache was invalidated, title="${thirdBody.data?.[0]?.title}")`);

	// 5. Two consecutive updates without a read in between: the first clear() removes
	//    the cached key (valid UNLINK), the second clear() runs on the now-EMPTY
	//    namespace -> empty SCAN batch -> UNLINK with zero arguments.
	await api(`/items/articles/${articleId}`, { method: 'PATCH', body: JSON.stringify({ title: 'Updated again' }) });
	console.log(`7. PATCH /items/articles/${articleId}  (hook: cache.clear() with keys present)`);
	await api(`/items/articles/${articleId}`, { method: 'PATCH', body: JSON.stringify({ title: 'Updated once more' }) });
	console.log(`8. PATCH /items/articles/${articleId}  (hook: cache.clear() on EMPTY namespace)`);

	// Let all hooks finish before reading stats (create + 3 updates = 4 clears).
	await until('invalidation hooks to run', () => logs().split('[ARTICLES-CACHE] cache cleared').length - 1 >= 4, 30_000);

	// --- Evidence collection ---------------------------------------------------

	console.log('\n--- Evidence ---');

	const keys = await cache.call('KEYS', '*');
	console.log(`KEYS * -> ${JSON.stringify(keys)}`);

	const stats = await cache.call('INFO', 'commandstats');
	const statLines = stats
		.split('\r\n')
		.filter((line) => line.startsWith('cmdstat_unlink') || line.startsWith('cmdstat_scan'));
	console.log('INFO commandstats:');
	for (const line of statLines) console.log(`  ${line}`);

	// Wire-level proof: this is the exact frame ioredis sends for pipeline.unlink([])
	// (`UNLINK` with zero key arguments).
	const rawReply = await cache.raw(Buffer.from('*1\r\n$6\r\nUNLINK\r\n'));
	console.log(`Raw frame "*1\\r\\n$6\\r\\nUNLINK\\r\\n" (what pipeline.unlink([]) sends) -> server reply: ${rawReply.message}`);

	const directusLogs = logs();
	const interesting = directusLogs
		.split('\n')
		.filter((line) =>
			line.includes('[ARTICLES-CACHE]') ||
			/wrong number of arguments/i.test(line) ||
			/ReplyError/i.test(line) ||
			/unhandledRejection|UnhandledPromiseRejection/i.test(line),
		);
	console.log('\nDirectus log lines (extension + any error/rejection):');
	for (const line of interesting) console.log(`  ${line}`);

	const unlinkStat = statLines.find((line) => line.startsWith('cmdstat_unlink')) ?? '';
	const rejectedCalls = Number(/rejected_calls=(\d+)/.exec(unlinkStat)?.[1] ?? 0);
	const calls = Number(/calls=(\d+)/.exec(unlinkStat)?.[1] ?? 0);

	console.log('\n--- Verdict ---');
	console.log(`UNLINK commands accepted by server: ${calls}, rejected (wrong number of arguments): ${rejectedCalls}`);
	if (rejectedCalls > 0) {
		console.log(
			`\nREPRODUCED (${backend}): KvRedis.clear() sent UNLINK with zero arguments whenever a SCAN batch was empty; ` +
			`the server rejected every one of them (${rawReply.message}).`,
		);
		console.log(
			'Note: with ioredis 5.8.2, pipeline.exec() RESOLVES with per-command errors, and clear() ignores the ' +
			'result tuples, so no exception surfaces in the Directus logs — the invalid command is only visible ' +
			'server-side (commandstats rejected_calls) unless the application inspects pipeline results.',
		);
	} else {
		console.log(`\nNOT REPRODUCED (${backend}): no rejected UNLINK commands were observed.`);
		process.exitCode = 1;
	}

	cache.close();
	console.log('\nEnvironment left running for inspection. Tear down with: docker compose down -v');
}

main().catch((error) => {
	console.error(`\nVALIDATION INCOMPLETE: ${error.message}`);
	try {
		console.error('\n--- Recent container logs ---');
		console.error(logs().split('\n').slice(-40).join('\n'));
	} catch { /* docker may be unavailable */ }
	process.exitCode = 1;
});

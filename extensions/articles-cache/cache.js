// Shared Redis-backed cache for the articles endpoint, built on @directus/memory
// (the same package Directus uses internally for its Redis-backed stores).
import { createCache } from '@directus/memory';
import Redis from 'ioredis';

const redis = new Redis(process.env.REDIS ?? 'redis://127.0.0.1:6379');

redis.on('ready', () => console.log('[ARTICLES-CACHE] connected to redis'));
redis.on('error', (err) => console.log('[ARTICLES-CACHE] redis error:', err.message));

// Default (non-hash) key layout: every cached entry is its own Redis key
// prefixed with the namespace, e.g. "articles-cache:articles:list".
export const cache = createCache({
	type: 'redis',
	namespace: 'articles-cache',
	redis,
});

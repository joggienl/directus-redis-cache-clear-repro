// Cache invalidation: whenever an article is created, updated or deleted through
// the regular Directus Items API, the shared articles cache is cleared. This is
// the operation that ends up in KvRedis.clear() from @directus/memory.
import { cache } from '../articles-cache/cache.js';

export default ({ action }) => {
	const invalidate = async (meta) => {
		console.log(`[ARTICLES-CACHE] invalidating cache after mutation of "${meta.collection}" (keys: ${meta.keys})`);
		await cache.clear();
		console.log('[ARTICLES-CACHE] cache cleared');
	};

	action('articles.items.create', invalidate);
	action('articles.items.update', invalidate);
	action('articles.items.delete', invalidate);
};

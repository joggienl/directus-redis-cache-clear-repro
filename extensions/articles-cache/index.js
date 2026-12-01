// Minimal, realistic use case: a read-through cache for an "articles" collection.
// GET /articles-cache/articles returns the article list, served from the shared
// Redis cache when possible. The response header `x-cache` is "hit" or "miss".
import { cache } from './cache.js';

export default (router, { services, database, getSchema, logger }) => {
	router.get('/articles', async (req, res) => {
		try {
			const cached = await cache.get('articles:list');

			if (cached !== undefined) {
				return res.set('x-cache', 'hit').json({ data: cached, cache: 'hit' });
			}

			const itemsService = new services.ItemsService('articles', {
				schema: await getSchema(),
				accountability: req.accountability,
				knex: database,
			});

			const items = await itemsService.readByQuery({ limit: 100, sort: ['id'], fields: ['id', 'title'] });

			await cache.set('articles:list', items);

			return res.set('x-cache', 'miss').json({ data: items, cache: 'miss' });
		} catch (err) {
			logger?.error(err, '[ARTICLES-CACHE] GET /articles failed');
			return res.status(500).json({ errors: [{ message: err.message }] });
		}
	});

	console.log('[ARTICLES-CACHE] endpoint registered: GET /articles-cache/articles');
};

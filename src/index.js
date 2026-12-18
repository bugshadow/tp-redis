const express = require('express');
const { MongoClient } = require('mongodb');
const { createClient } = require('redis');

const mongo = new MongoClient(process.env.MONGO_URL || 'mongodb://127.0.0.1:27017');
const redis = createClient({ url: process.env.REDIS_URL || 'redis://127.0.0.1:6379' });
redis.on('error', (error) => console.error('Redis:', error.message));

async function main() {
  await mongo.connect();
  await redis.connect();
  const products = mongo.db(process.env.MONGO_DB || 'products_db').collection('products');
  await products.createIndex({ id: 1 }, { unique: true });
  const app = express();
  app.get('/seed/products', async (req, res, next) => {
    try {
      const response = await fetch('https://dummyjson.com/products?limit=0');
      if (!response.ok) throw new Error(`DummyJSON: HTTP ${response.status}`);
      const data = await response.json();
      if (!Array.isArray(data.products)) throw new Error('Réponse DummyJSON invalide');
      const result = data.products.length ? await products.bulkWrite(data.products.map((product) => ({
        updateOne: { filter: { id: product.id }, update: { $setOnInsert: product }, upsert: true }
      })), { ordered: false }) : { upsertedCount: 0 };
      await redis.incr('products:version');
      res.json({ received: data.products.length, inserted: result.upsertedCount });
    } catch (error) { next(error); }
  });
  app.get('/products', async (req, res, next) => {
    const start = process.hrtime.bigint();
    const duration = () => Number(process.hrtime.bigint() - start) / 1e6;
    try {
      const parse = (value, fallback, min, max) => {
        if (value === undefined) return fallback;
        if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
        const number = Number(value);
        return Number.isSafeInteger(number) && number >= min && number <= max ? number : null;
      };
      const limit = parse(req.query.limit, 30, 1, 100);
      const skip = parse(req.query.skip, 0, 0, Number.MAX_SAFE_INTEGER);
      if (limit === null || skip === null) return res.status(400).json({ error: 'limit doit être compris entre 1 et 100 ; skip doit être un entier positif ou nul.' });
      const version = await redis.get('products:version') || '0';
      const key = `products:${version}:${req.originalUrl}`;
      const cached = await redis.get(key);
      if (cached !== null) return res.json({ ...JSON.parse(cached), cache: 'HIT', duration: duration() });
      const [items, total] = await Promise.all([
        products.find({}, { projection: { _id: 0 } }).sort({ id: 1 }).skip(skip).limit(limit).toArray(),
        products.countDocuments()
      ]);
      const data = { products: items, total, limit, skip };
      await redis.set(key, JSON.stringify(data), { EX: 300 });
      res.json({ ...data, cache: 'MISS', duration: duration() });
    } catch (error) { next(error); }
  });
  app.use((error, req, res, next) => {
    console.error(error);
    res.status(500).json({ error: 'Erreur interne du serveur' });
  });
  const server = app.listen(Number(process.env.PORT || 3000), () => console.log('API démarrée'));
  const stop = () => server.close(async () => { await redis.quit(); await mongo.close(); });
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
main().catch(async (error) => {
  console.error(error);
  if (redis.isOpen) await redis.quit();
  await mongo.close();
  process.exitCode = 1;
});

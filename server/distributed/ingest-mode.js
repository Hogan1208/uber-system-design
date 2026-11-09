'use strict';
/*
 * MODE=ingest — the location-ingestion tier (scaled independently of the API tier: docker compose --scale ingest=K).
 *
 * Every GPS ping is ONE atomic Lua script in Redis:
 *   1. per-driver sequence check  → duplicates / out-of-order pings are dropped (idempotent ingest)
 *   2. HSET driver:{id}           → last known position + seq
 *   3. GEOADD geo:drivers         → shared geo index the API replicas query with GEOSEARCH
 *   4. ZADD drivers:lastseen      → for staleness eviction
 * A sweeper evicts drivers silent for > STALE_MS. All ingest replicas run it, but only the one holding the
 * `sweeper:leader` lease (SET NX PX) actually sweeps — lightweight leader election.
 *
 * Production analogue (#/location-ingestion): edge gateways → Kafka (partitioned by driver id) → stream processors
 * that update an in-memory geo index sharded by H3 cell. Redis GEO here plays both "Kafka consumer" and "index".
 */
const { HttpError } = require('../lib/util');
const { connectRedis, baseRouter, listen, HOST } = require('./shared');

const STALE_MS = Number(process.env.STALE_MS || 30000);

const INGEST_LUA = `
local last = tonumber(redis.call('HGET', KEYS[1], 'seq') or '-1')
local seq = tonumber(ARGV[4])
if seq == nil then seq = last + 1 end
if seq <= last then return {0, last} end
redis.call('HSET', KEYS[1], 'seq', seq, 'lat', ARGV[3], 'lng', ARGV[2], 'ts', ARGV[5])
redis.call('GEOADD', KEYS[2], ARGV[2], ARGV[3], ARGV[1])
redis.call('ZADD', KEYS[3], ARGV[5], ARGV[1])
return {1, seq}
`;

async function start({ port }) {
  const redis = await connectRedis();
  redis.defineCommand('ingestPing', { numberOfKeys: 3, lua: INGEST_LUA });
  const { router, metrics } = baseRouter('ingest', redis);

  async function ingest(id, body) {
    const lat = Number(body.lat),
      lng = Number(body.lng);
    if (!isFinite(lat) || !isFinite(lng) || Math.abs(lat) > 85 || Math.abs(lng) > 180) throw new HttpError(400, 'bad_point', 'lat/lng required');
    const t0 = performance.now();
    const [accepted, seq] = await redis.ingestPing(`driver:${id}`, 'geo:drivers', 'drivers:lastseen', id, lng, lat, body.seq == null ? '' : String(body.seq), Date.now());
    metrics.hist('location.redis_ms').record(performance.now() - t0);
    metrics.mark(accepted ? 'location.accepted' : 'location.dropped_stale_seq');
    return accepted ? { accepted: true, seq, offer: null } : { accepted: false, reason: 'stale_seq', lastSeq: seq, offer: null };
  }

  router.add('POST', '/api/drivers/:id/location', ({ params, body }) => ingest(params.id, body || {}));
  // Batched pings: one HTTP request, many Lua calls auto-pipelined into a single Redis round trip.
  router.add('POST', '/api/locations', async ({ body }) => {
    const ups = (body && body.updates) || [];
    if (!Array.isArray(ups) || ups.length > 5000) throw new HttpError(400, 'bad_batch', 'updates must be an array (≤ 5000)');
    const res = await Promise.all(ups.map((u) => ingest(String(u.id), u).catch((e) => ({ accepted: false, reason: e.code || 'error' }))));
    return { accepted: res.filter((r) => r.accepted).length, rejected: res.filter((r) => !r.accepted).length };
  });

  // Staleness sweeper with a Redis lease so only one replica sweeps at a time.
  const sweep = setInterval(async () => {
    try {
      const lease = await redis.set('sweeper:leader', HOST, 'PX', 4500, 'NX');
      const leader = lease === 'OK' || (await redis.get('sweeper:leader')) === HOST;
      if (!leader) return;
      const stale = await redis.zrangebyscore('drivers:lastseen', 0, Date.now() - STALE_MS, 'LIMIT', 0, 5000);
      if (!stale.length) return;
      const m = redis.multi();
      m.zrem('geo:drivers', ...stale);
      m.zrem('drivers:lastseen', ...stale);
      m.del(...stale.map((id) => `driver:${id}`));
      await m.exec();
      metrics.mark('location.evicted_stale', stale.length);
      console.log(`[ingest] ${HOST} (sweeper leader) evicted ${stale.length} stale drivers`);
    } catch (e) {
      console.error('[ingest] sweep', e.message);
    }
  }, 5000);
  sweep.unref();

  listen(router, port, 'ingest', () => redis.quit());
}

module.exports = { start };

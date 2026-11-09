'use strict';
/*
 * MODE=api — a STATELESS API replica. Run N of them behind nginx (docker compose up --scale api=N).
 *
 * Shared state:
 *   Redis    geo:drivers (GEOSEARCH candidates) · lock:driver:{id} (SET NX PX dispatch locks)
 *            busy:driver:{id} (driver → trip, TTL = simulated trip length) · idem:{key} (idempotency keys)
 *            demand:{cell}:{slot} (surge counters) · stats:* (cluster-wide counters) · stream trip-events
 *   Postgres trips (optimistic concurrency via `version`) + outbox (same statement as the state change)
 *
 * Simplification vs single-process mode: dispatch is AUTO-ASSIGN (nearest free driver) instead of offer → accept,
 * so the double-dispatch race is easy to see: "read driver free → (network hop) → write driver busy" is a classic
 * check-then-act race across replicas. LOCKS=on wraps it in a Redis lock (SET NX PX + compare-and-delete);
 * LOCKS=off removes the lock and you can count the double dispatches.
 */
const crypto = require('node:crypto');
const { HttpError, sleep } = require('../lib/util');
const { reply, point } = require('../lib/http');
const city = require('../lib/city');
const { EtaService } = require('../services/eta');
const { PricingService } = require('../services/pricing');
const { TRANSITIONS } = require('../services/trips');
const { connectRedis, baseRouter, listen, requireDep, HOST } = require('./shared');

const LOCKS = !/^(off|false|0|no)$/i.test(process.env.LOCKS || 'on');
const DISPATCH_DELAY_MS = Number(process.env.DISPATCH_DELAY_MS || 5); // the "network hop" inside the critical section
const TRIP_TTL_MS = Number(process.env.TRIP_TTL_MS || 20000); // drivers auto-free after this (simulated trip length)
const LOCK_TTL_MS = 2000;
const SEARCH_RADIUS_M = 3000;
const ACTIONS = { arrive: 'DRIVER_ARRIVED', start: 'IN_PROGRESS', end: 'COMPLETED', cancel: 'CANCELLED' };

// Release a lock / busy flag only if we still own it (never delete someone else's lock after our TTL expired).
const COMPARE_DEL_LUA = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end`;

async function connectPg() {
  const { Pool } = requireDep('pg');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL || 'postgres://uber:uber@localhost:5432/uber', max: Number(process.env.PG_POOL || 10) });
  pool.on('error', (e) => console.error('[pg]', e.message));
  for (let i = 0; ; i++) {
    try {
      await pool.query('SELECT 1 FROM trips LIMIT 1');
      return pool;
    } catch (e) {
      if (i > 30) throw e;
      console.log(`[pg] waiting for database (${e.message})`);
      await sleep(1000);
    }
  }
}

const TRIP_COLS = 'id, rider_id, driver_id, state, version, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, fare, served_by, created_at, updated_at';
function tripOut(r) {
  if (!r) return null;
  return {
    id: r.id,
    riderId: r.rider_id,
    driverId: r.driver_id,
    state: r.state,
    version: r.version,
    pickup: { lat: r.pickup_lat, lng: r.pickup_lng },
    dropoff: { lat: r.dropoff_lat, lng: r.dropoff_lng },
    fare: r.fare == null ? null : Number(r.fare),
    servedBy: r.served_by,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

async function start({ port }) {
  const [redis, pg] = await Promise.all([connectRedis(), connectPg()]);
  redis.defineCommand('compareDel', { numberOfKeys: 1, lua: COMPARE_DEL_LUA });
  const { router, metrics } = baseRouter('api', redis, () => ({ locks: LOCKS }));
  const eta = new EtaService({ metrics, config: {} });
  // Every replica shares QUOTE_SECRET, so a quote signed by replica A verifies on replica B.
  const secret = process.env.QUOTE_SECRET || 'dev-only-shared-quote-secret';
  const pricing = new PricingService({ metrics, location: { drivers: new Map() }, config: {}, secret });

  const timed = async (name, fn) => {
    const t0 = performance.now();
    try {
      return await fn();
    } finally {
      metrics.hist(name).record(performance.now() - t0);
    }
  };

  /* ---------------------------------------------------------------- surge (shared counters in Redis) */
  const SLOT_MS = 10000;
  async function surgeAt(p, record) {
    const cell = city.cellOf(p.lat, p.lng);
    const slot = Math.floor(Date.now() / SLOT_MS);
    const m = redis.multi();
    if (record) m.incr(`demand:${cell}:${slot}`).pexpire(`demand:${cell}:${slot}`, 7 * SLOT_MS);
    for (let i = 0; i < 6; i++) m.get(`demand:${cell}:${slot - i}`);
    const res = await m.exec();
    const demand = res.slice(record ? 2 : 0).reduce((s, [, v]) => s + Number(v || 0), 0); // requests in the last ~60 s
    return Math.min(3, Math.max(1, Math.round((1 + (demand - 20) / 40) * 10) / 10));
  }

  /* ---------------------------------------------------------------- endpoints */
  router.add('GET', '/api/nearby', async ({ query }) => {
    const p = point({ lat: query.get('lat'), lng: query.get('lng') }, 'location');
    const radius = Math.min(10000, Number(query.get('radius')) || 2000);
    const rows = await timed('geo.search_ms', () => redis.geosearch('geo:drivers', 'FROMLONLAT', p.lng, p.lat, 'BYRADIUS', radius, 'm', 'ASC', 'COUNT', 20, 'WITHDIST', 'WITHCOORD'));
    metrics.mark('nearby.requests');
    return { count: rows.length, drivers: rows.map(([id, dist, [lng, lat]]) => ({ id, distanceM: Math.round(Number(dist)), lat: Number(lat), lng: Number(lng) })), servedBy: HOST };
  });

  router.add('POST', '/api/fare-estimate', async ({ body }) => {
    const pickup = point(body && body.pickup, 'pickup');
    const dropoff = point(body && body.dropoff, 'dropoff');
    const e = eta.eta(pickup, dropoff);
    const surge = await surgeAt(pickup, false);
    pricing.surge.clear();
    if (surge > 1) pricing.surge.set(city.cellOf(pickup.lat, pickup.lng), surge);
    return { ...pricing.quote({ riderId: body.riderId, pickup, dropoff, eta: e }), etaSec: e.seconds, servedBy: HOST };
  });

  /** Try candidates nearest-first; return the driver id we managed to claim, or null. */
  async function dispatch(tripId, pickup) {
    // Up to 3 rounds: if every free-looking candidate was locked by a concurrent request, back off and look again.
    for (let round = 0; round < 3; round++) {
      const r = await dispatchRound(tripId, pickup);
      if (r.driverId || !r.contended) return r.driverId;
      await sleep(5 + Math.random() * 20);
    }
    return null;
  }
  async function dispatchRound(tripId, pickup) {
    const cands = await timed('geo.search_ms', () => redis.geosearch('geo:drivers', 'FROMLONLAT', pickup.lng, pickup.lat, 'BYRADIUS', SEARCH_RADIUS_M, 'm', 'ASC', 'COUNT', 25));
    let contended = 0;
    for (const driverId of cands) {
      const lockKey = `lock:driver:${driverId}`;
      const token = HOST + ':' + tripId;
      if (LOCKS) {
        const got = await redis.set(lockKey, token, 'PX', LOCK_TTL_MS, 'NX');
        if (got !== 'OK') {
          metrics.mark('dispatch.lock_contended');
          contended++;
          continue;
        }
      }
      try {
        // CHECK …
        if (await redis.exists(`busy:driver:${driverId}`)) continue;
        // … (network hop: ETA call / DB write — this gap is what makes check-then-act racy) …
        if (DISPATCH_DELAY_MS > 0) await sleep(DISPATCH_DELAY_MS);
        // … ACT. SET … GET returns the previous value: if another request claimed this driver in the gap, we just
        // double-dispatched (two riders, one car). Count it cluster-wide.
        const prev = await redis.set(`busy:driver:${driverId}`, tripId, 'PX', TRIP_TTL_MS, 'GET');
        if (prev) {
          await redis.incr('stats:double_dispatch');
          metrics.mark('dispatch.double_dispatch');
        }
        return { driverId };
      } finally {
        if (LOCKS) await redis.compareDel(lockKey, token);
      }
    }
    return { driverId: null, contended };
  }

  router.add('POST', '/api/rides', async ({ body, headers }) => {
    body = body || {};
    const pickup = point(body.pickup, 'pickup');
    const dropoff = point(body.dropoff, 'dropoff');
    const riderId = String(body.riderId || 'anon');
    const key = headers['idempotency-key'];
    const hash = crypto.createHash('sha1').update(JSON.stringify([riderId, pickup, dropoff])).digest('hex').slice(0, 16);
    if (key) {
      // Claim the key first (SET NX). A retry hitting ANY replica sees the claim and replays the stored trip.
      const claimed = await redis.set(`idem:${key}`, JSON.stringify({ h: hash }), 'EX', 86400, 'NX');
      if (claimed !== 'OK') {
        const prev = JSON.parse((await redis.get(`idem:${key}`)) || '{}');
        if (prev.h && prev.h !== hash) throw new HttpError(422, 'idempotency_key_reused', 'Idempotency-Key was used with a different request body');
        if (!prev.tripId) throw new HttpError(409, 'request_in_progress', 'a request with this Idempotency-Key is still being processed — retry shortly');
        const r = await pg.query(`SELECT ${TRIP_COLS} FROM trips WHERE id = $1`, [prev.tripId]);
        metrics.mark('rides.idempotent_replay');
        return reply(200, tripOut(r.rows[0]), { 'Idempotent-Replayed': 'true' });
      }
    }
    try {
      let fare = null;
      if (body.quoteToken) fare = pricing.verify(body.quoteToken, pickup).fare;
      await redis.incr('stats:requests');
      metrics.mark('rides.requests');
      await surgeAt(pickup, true);
      // Random suffix: per-process counters (lib/util newId) would collide across replicas.
      const id = 'trip_' + Date.now().toString(36) + crypto.randomBytes(5).toString('hex');
      // Insert trip + outbox row in ONE statement (atomic): the transactional-outbox pattern.
      await timed('pg.insert_ms', () =>
        pg.query(
          `WITH t AS (INSERT INTO trips (id, rider_id, state, version, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, fare, idempotency_key, served_by)
             VALUES ($1,$2,'REQUESTED',1,$3,$4,$5,$6,$7,$8,$9) RETURNING id)
           INSERT INTO outbox (trip_id, type, payload) SELECT id, 'REQUESTED', $10::jsonb FROM t`,
          [id, riderId, pickup.lat, pickup.lng, dropoff.lat, dropoff.lng, fare, key || null, HOST, JSON.stringify({ riderId, servedBy: HOST })]
        )
      );
      const t0 = performance.now();
      const driverId = await dispatch(id, pickup);
      metrics.hist('match.latency_ms').record(performance.now() - t0);
      const next = driverId ? 'DRIVER_ASSIGNED' : 'NO_DRIVERS';
      // Optimistic concurrency: only move REQUESTED(v1) → next(v2); anyone else who raced us gets 0 rows.
      const r = await timed('pg.update_ms', () =>
        pg.query(
          `WITH u AS (UPDATE trips SET state = $2, driver_id = $3, version = version + 1, updated_at = now() WHERE id = $1 AND version = 1 RETURNING *),
                e AS (INSERT INTO outbox (trip_id, type, payload) SELECT id, $2, jsonb_build_object('driverId', $3::text, 'servedBy', $4::text) FROM u)
           SELECT ${TRIP_COLS} FROM u`,
          [id, next, driverId, HOST]
        )
      );
      await redis.incr(driverId ? 'stats:assigned' : 'stats:no_drivers');
      metrics.mark(driverId ? 'match.assigned' : 'match.no_drivers');
      if (key) await redis.set(`idem:${key}`, JSON.stringify({ h: hash, tripId: id }), 'EX', 86400);
      return reply(201, tripOut(r.rows[0]));
    } catch (e) {
      if (key) await redis.del(`idem:${key}`).catch(() => {}); // let the client retry a failed attempt
      throw e;
    }
  });

  router.add('GET', '/api/trips/:id', async ({ params }) => {
    const r = await pg.query(`SELECT ${TRIP_COLS} FROM trips WHERE id = $1`, [params.id]);
    if (!r.rows.length) throw new HttpError(404, 'not_found', 'no such trip');
    const ev = await pg.query('SELECT id, type, payload, created_at, published FROM outbox WHERE trip_id = $1 ORDER BY id', [params.id]);
    return { ...tripOut(r.rows[0]), events: ev.rows };
  });

  router.add('POST', '/api/trips/:id/:action', async ({ params, body }) => {
    const to = ACTIONS[params.action];
    if (!to) throw new HttpError(404, 'not_found', 'unknown action');
    body = body || {};
    const cur = (await pg.query(`SELECT ${TRIP_COLS} FROM trips WHERE id = $1`, [params.id])).rows[0];
    if (!cur) throw new HttpError(404, 'not_found', 'no such trip');
    const expected = body.expectedVersion != null ? Number(body.expectedVersion) : cur.version;
    if (!TRANSITIONS[cur.state] || !TRANSITIONS[cur.state].includes(to)) throw new HttpError(409, 'illegal_transition', `${cur.state} → ${to} is not allowed`);
    const r = await pg.query(
      `WITH u AS (UPDATE trips SET state = $2, version = version + 1, updated_at = now() WHERE id = $1 AND version = $3 RETURNING *),
            e AS (INSERT INTO outbox (trip_id, type, payload) SELECT id, $2, jsonb_build_object('servedBy', $4::text) FROM u)
       SELECT ${TRIP_COLS} FROM u`,
      [params.id, to, expected, HOST]
    );
    if (!r.rows.length) {
      metrics.mark('trips.version_conflict');
      throw new HttpError(409, 'version_conflict', `trip was modified concurrently (expected v${expected})`);
    }
    if ((to === 'COMPLETED' || to === 'CANCELLED') && cur.driver_id) await redis.compareDel(`busy:driver:${cur.driver_id}`, cur.id);
    return tripOut(r.rows[0]);
  });

  // Offer/accept is single-process-mode only; keep the endpoints so clients (loadgen race) work unchanged.
  router.add('GET', '/api/drivers/:id/offer', async ({ params }) => ({ offer: null, offers: [], trip: await redis.get(`busy:driver:${params.id}`), note: 'distributed mode auto-assigns' }));
  router.add('POST', '/api/offers/:id/:action', () => {
    throw new HttpError(410, 'offers_not_used', 'distributed mode auto-assigns drivers (see server/README.md)');
  });

  router.add('GET', '/api/cluster/stats', async () => {
    const [dd, assigned, requests, noDrivers, drivers, streamLen] = await Promise.all([
      redis.get('stats:double_dispatch'),
      redis.get('stats:assigned'),
      redis.get('stats:requests'),
      redis.get('stats:no_drivers'),
      redis.zcard('geo:drivers'),
      redis.xlen('trip-events').catch(() => 0),
    ]);
    const replicas = { api: [], ingest: [] };
    let cursor = '0';
    do {
      const [next, keys] = await redis.scan(cursor, 'MATCH', 'replica:*', 'COUNT', 200);
      cursor = next;
      for (const k of keys) {
        const [, role, host] = k.split(':');
        (replicas[role] = replicas[role] || []).push(host);
      }
    } while (cursor !== '0');
    const outbox = (await pg.query('SELECT count(*) FILTER (WHERE NOT published) AS pending, count(*) AS total FROM outbox')).rows[0];
    return {
      mode: 'distributed',
      locks: LOCKS ? 'on' : 'off',
      doubleDispatch: Number(dd || 0),
      assigned: Number(assigned || 0),
      requests: Number(requests || 0),
      noDrivers: Number(noDrivers || 0),
      drivers,
      replicas,
      outbox: { pending: Number(outbox.pending), total: Number(outbox.total), streamLen },
      answeredBy: HOST,
    };
  });

  router.add('POST', '/api/admin/reset', async () => {
    await redis.flushdb();
    await pg.query('TRUNCATE trips, outbox');
    return { ok: true, note: 'Redis FLUSHDB + TRUNCATE trips, outbox' };
  });

  /* ---------------------------------------------------------------- outbox relay → Redis Stream (Kafka stand-in) */
  // Every replica relays; FOR UPDATE SKIP LOCKED lets them share the work without a leader or duplicates.
  async function relay() {
    const c = await pg.connect();
    try {
      await c.query('BEGIN');
      const rows = (await c.query('SELECT id, trip_id, type, payload FROM outbox WHERE NOT published ORDER BY id LIMIT 500 FOR UPDATE SKIP LOCKED')).rows;
      if (rows.length) {
        const m = redis.multi();
        for (const r of rows) m.xadd('trip-events', 'MAXLEN', '~', 50000, '*', 'trip', r.trip_id, 'type', r.type, 'payload', JSON.stringify(r.payload));
        await m.exec();
        await c.query('UPDATE outbox SET published = true WHERE id = ANY($1)', [rows.map((r) => r.id)]);
        metrics.mark('outbox.relayed', rows.length);
      }
      await c.query('COMMIT');
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      console.error('[outbox]', e.message);
    } finally {
      c.release();
    }
  }
  let relaying = false;
  const relayTimer = setInterval(() => {
    if (relaying) return;
    relaying = true;
    relay().finally(() => (relaying = false));
  }, 500);
  relayTimer.unref();

  listen(router, port, 'api', async () => {
    clearInterval(relayTimer);
    await Promise.allSettled([redis.quit(), pg.end()]);
  });
  console.log(`[api] ${HOST} locks=${LOCKS ? 'on' : 'off'} dispatchDelay=${DISPATCH_DELAY_MS}ms`);
}

module.exports = { start };

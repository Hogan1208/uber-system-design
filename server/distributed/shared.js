'use strict';
/*
 * Shared plumbing for the Docker "distributed mode" processes (MODE=api, MODE=ingest).
 *
 * Unlike single-process mode (zero dependencies), these replicas keep NO state in memory: everything that must be
 * shared across replicas lives in Redis (geo index, locks, idempotency keys, driver busy flags, counters) or
 * Postgres (trips + transactional outbox). That is what lets nginx send any request to any replica.
 *
 * ioredis / pg are required lazily so `node server/index.js` (single mode) never needs them.
 */
const os = require('node:os');
const { Router, createServer } = require('../lib/http');
const { Metrics } = require('../lib/metrics');
const { createProcStats } = require('../lib/proc');

const HOST = os.hostname();

function requireDep(name) {
  try {
    return require(name);
  } catch (e) {
    console.error(`[distributed] missing dependency "${name}". Distributed mode is meant to run inside Docker:\n` + '  cd server/docker && docker compose up -d --build\n' + `(or: cd server/docker && npm install, then NODE_PATH=server/docker/node_modules MODE=... node server/index.js)`);
    process.exit(1);
  }
}

async function connectRedis() {
  const Redis = requireDep('ioredis');
  const url = process.env.REDIS_URL || 'redis://localhost:6379';
  // enableAutoPipelining batches commands issued in the same tick into one round trip — a big throughput win.
  const redis = new Redis(url, { enableAutoPipelining: true, maxRetriesPerRequest: 2, lazyConnect: true });
  redis.on('error', (e) => console.error('[redis]', e.message));
  for (let i = 0; ; i++) {
    try {
      await redis.connect();
      return redis;
    } catch (e) {
      if (i > 30) throw e;
      console.log(`[redis] waiting for ${url} (${e.message})`);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

/** Common /api/health, /api/summary, /api/metrics + replica heartbeat (so /api/cluster/stats can list replicas). */
function baseRouter(role, redis, extra) {
  const metrics = new Metrics();
  const proc = createProcStats();
  const router = new Router(metrics);
  const started = Date.now();
  router.add('GET', '/api/health', () => ({ ok: true, mode: role, host: HOST, uptimeSec: Math.round((Date.now() - started) / 1000), ...(extra ? extra() : {}) }));
  router.add('GET', '/api/summary', () => {
    const s = metrics.snapshot();
    return { mode: role, host: HOST, process: proc.get(), ...s };
  });
  router.add('GET', '/api/metrics', ({ query }) => (query.get('format') === 'prom' ? { __reply: true, status: 200, body: metrics.prometheus() } : metrics.snapshot()));
  const hb = setInterval(() => redis.set(`replica:${role}:${HOST}`, String(Date.now()), 'PX', 5000).catch(() => {}), 1000);
  hb.unref();
  return { router, metrics, proc };
}

function listen(router, port, role, onClose) {
  const server = createServer({ router, staticRoot: null });
  server.listen(port, '0.0.0.0', () => console.log(`[${role}] ${HOST} listening on :${port}`));
  const stop = async (sig) => {
    console.log(`[${role}] ${sig} → draining`);
    server.close();
    server.closeIdleConnections && server.closeIdleConnections();
    try {
      if (onClose) await onClose();
    } finally {
      setTimeout(() => process.exit(0), 300).unref();
    }
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
  return server;
}

module.exports = { HOST, requireDep, connectRedis, baseRouter, listen };

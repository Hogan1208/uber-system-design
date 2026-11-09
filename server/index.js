#!/usr/bin/env node
'use strict';
/*
 * Mini-Uber entry point.
 *
 *   node server/index.js                       # single process: all services + simulator + dashboard on :7070
 *   node server/index.js --drivers 2000 --rider-rate 10
 *   node server/index.js --no-sim              # services only (drive it yourself with curl / loadgen)
 *   node server/index.js --transport http      # simulator talks to the API over real HTTP instead of in-process
 *   MODE=api    node server/index.js           # distributed mode: stateless API replica backed by Redis/Postgres (Docker)
 *   MODE=ingest node server/index.js           # distributed mode: location-ingestion replica (Docker)
 */
const path = require('node:path');

const args = parseArgs(process.argv.slice(2));
const MODE = (process.env.MODE || args.mode || 'single').toLowerCase();
const PORT = Number(process.env.PORT || args.port || 7070);

if (MODE === 'api') {
  require('./distributed/api-mode').start({ port: PORT });
} else if (MODE === 'ingest') {
  require('./distributed/ingest-mode').start({ port: PORT });
} else {
  startSingle();
}

function startSingle() {
  const { createApp } = require('./app');
  const { buildApi } = require('./api');
  const { createStream } = require('./stream');
  const { createServer } = require('./lib/http');
  const { Simulator } = require('./sim/simulator');
  const { createClient } = require('./sim/client');

  const app = createApp();
  const simEnabled = !args['no-sim'] && process.env.SIM !== 'off';
  // The router is created first (the sim's direct transport needs it); the sim is attached right after.
  const holder = {};
  const client = createClient({ router: { dispatch: (r) => holder.router.dispatch(r) }, port: PORT });
  const sim = simEnabled
    ? new Simulator(app, client, {
        config: {
          drivers: num(args.drivers, process.env.SIM_DRIVERS, 300),
          riderRate: num(args['rider-rate'], process.env.SIM_RIDER_RATE, 2),
          transport: args.transport || process.env.SIM_TRANSPORT || 'direct',
        },
      })
    : null;
  const router = buildApi(app, { sim });
  holder.router = router;
  const stream = createStream(app, { tickMs: 200, sim });
  router.add('GET', '/api/stream', stream.handler, { raw: true, name: '/api/stream' });

  const server = createServer({ router, staticRoot: path.resolve(__dirname, '..') });
  server.listen(PORT, () => {
    const base = `http://localhost:${PORT}`;
    console.log(`\n  🚕  Mini-Uber (single-process) listening on ${base}`);
    console.log(`      Platform:   ${base}/            (Live Lab module: ${base}/#/live-system-lab)`);
    console.log(`      Dashboard:  ${base}/server/dashboard.html`);
    console.log(`      Stream:     ${base}/api/stream   Metrics: ${base}/api/metrics`);
    console.log(`      Simulator:  ${sim ? `${sim.config.drivers} drivers, ${sim.config.riderRate} riders/s, transport=${sim.config.transport}` : 'off (--no-sim)'}\n`);
  });
  server.on('error', (e) => {
    if (e.code === 'EADDRINUSE') console.error(`Port ${PORT} is in use — try PORT=7071 node server/index.js`);
    else console.error(e);
    process.exit(1);
  });

  let closing = false;
  function shutdown(sig) {
    if (closing) return;
    closing = true;
    console.log(`\n${sig} — shutting down`);
    if (sim) sim.stop();
    stream.stop();
    app.stop();
    client.close();
    for (const c of stream.clients) c.res.end();
    server.close(() => process.exit(0));
    server.closeAllConnections && server.closeAllConnections();
    setTimeout(() => process.exit(0), 1500).unref();
  }
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

function num(...vals) {
  for (const v of vals) if (v !== undefined && v !== null && v !== '' && v !== true && isFinite(Number(v))) return Number(v);
  return undefined;
}
function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const [k, v] = a.slice(2).split('=');
    if (v !== undefined) out[k] = v;
    else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) out[k] = argv[++i];
    else out[k] = true;
  }
  return out;
}

'use strict';
/* Process health: CPU %, event-loop delay and memory — the first things to look at when latency "knees". */
const { monitorEventLoopDelay } = require('node:perf_hooks');

const RES = 5; // sampling resolution (ms); reported delays are net of it
function createProcStats() {
  const loop = monitorEventLoopDelay({ resolution: RES });
  loop.enable();
  let lastCpu = process.cpuUsage();
  let lastT = performance.now();
  let cur = { cpuPct: 0, loopP50Ms: 0, loopP99Ms: 0, loopMaxMs: 0, rssMb: 0, heapMb: 0 };
  const timer = setInterval(() => {
    const now = performance.now();
    const cpu = process.cpuUsage(lastCpu);
    cur = {
      cpuPct: Math.round(((cpu.user + cpu.system) / 1000 / (now - lastT)) * 1000) / 10,
      loopP50Ms: round(Math.max(0, loop.percentile(50) / 1e6 - RES)),
      loopP99Ms: round(Math.max(0, loop.percentile(99) / 1e6 - RES)),
      loopMaxMs: round(Math.max(0, loop.max / 1e6 - RES)),
      rssMb: Math.round(process.memoryUsage.rss() / 1048576),
      heapMb: Math.round(process.memoryUsage().heapUsed / 1048576),
    };
    loop.reset();
    lastCpu = process.cpuUsage();
    lastT = now;
  }, 1000);
  timer.unref && timer.unref();
  return {
    get: () => cur,
    stop: () => {
      clearInterval(timer);
      loop.disable();
    },
  };
}
const round = (v) => Math.round(v * 100) / 100;

module.exports = { createProcStats };

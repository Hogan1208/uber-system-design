'use strict';
/*
 * Transport used by the simulator (and usable by tests): "direct" dispatches straight into the router — the same
 * handlers, metrics and chaos as a real request, minus the TCP/HTTP overhead — while "http" makes real HTTP calls
 * over a keep-alive agent (so you can measure what the network/serialisation layer costs).
 */
const http = require('node:http');

const EMPTY = new URLSearchParams();

function createClient({ router, port, host = '127.0.0.1' }) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 256 });
  let transport = 'direct';

  function direct(method, path, body, headers) {
    const qi = path.indexOf('?');
    const query = qi >= 0 ? new URLSearchParams(path.slice(qi + 1)) : EMPTY;
    const p = qi >= 0 ? path.slice(0, qi) : path;
    // Deep-copy the body like a real wire would (handlers must not share objects with the caller).
    const b = body === undefined ? undefined : JSON.parse(JSON.stringify(body));
    return router.dispatch({ method, path: p, query, body: b, headers: lower(headers) });
  }
  function overHttp(method, path, body, headers) {
    return new Promise((resolve) => {
      const data = body === undefined ? null : JSON.stringify(body);
      const req = http.request(
        { host, port, path, method, agent, headers: { 'content-type': 'application/json', ...(data ? { 'content-length': Buffer.byteLength(data) } : {}), ...(headers || {}) } },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            let parsed = null;
            try {
              parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            } catch (e) {}
            resolve({ status: res.statusCode, body: parsed, headers: res.headers });
          });
        }
      );
      req.setTimeout(10000, () => req.destroy(new Error('timeout')));
      req.on('error', (e) => resolve({ status: 599, body: { error: e.code || e.message } }));
      if (data) req.write(data);
      req.end();
    });
  }
  return {
    get transport() {
      return transport;
    },
    set transport(t) {
      transport = t === 'http' ? 'http' : 'direct';
    },
    request(method, path, body, headers) {
      return transport === 'http' ? overHttp(method, path, body, headers) : direct(method, path, body, headers);
    },
    post(path, body, headers) {
      return this.request('POST', path, body, headers);
    },
    get(path) {
      return this.request('GET', path);
    },
    close() {
      agent.destroy();
    },
  };
}
function lower(h) {
  const o = {};
  if (h) for (const k of Object.keys(h)) o[k.toLowerCase()] = h[k];
  return o;
}

module.exports = { createClient };

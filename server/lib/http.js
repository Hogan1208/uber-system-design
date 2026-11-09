'use strict';
/*
 * Tiny HTTP toolkit (no Express): a router whose dispatch() is transport-agnostic — the HTTP server calls it, and
 * the simulator's "direct" transport calls the very same handlers in-process — plus a safe static file server.
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { HttpError } = require('./util');

const HOST = os.hostname();
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.yml': 'text/yaml; charset=utf-8',
  '.yaml': 'text/yaml; charset=utf-8',
  '.conf': 'text/plain; charset=utf-8',
  '.sh': 'text/plain; charset=utf-8',
};
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Idempotency-Key, X-Request-Id',
  'Access-Control-Expose-Headers': 'X-Served-By, Idempotent-Replayed, X-Request-Id',
  'Access-Control-Max-Age': '600',
};

class Router {
  constructor(metrics) {
    this.metrics = metrics;
    this.routes = [];
  }
  /** pattern like '/api/trips/:id/:action' ; opts.raw → handler(req, res) gets the raw node objects (SSE). */
  add(method, pattern, handler, opts) {
    const keys = [];
    const re = new RegExp(
      '^' +
        pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\/:(\w+)/g, (_, k) => {
          keys.push(k);
          return '/([^/]+)';
        }) +
        '/?$'
    );
    this.routes.push({ method, pattern, re, keys, handler, raw: !!(opts && opts.raw), name: (opts && opts.name) || pattern });
    return this;
  }
  match(method, pathname) {
    let methodMismatch = false;
    for (const r of this.routes) {
      const m = r.re.exec(pathname);
      if (!m) continue;
      if (r.method !== method && !(method === 'HEAD' && r.method === 'GET')) {
        methodMismatch = true;
        continue;
      }
      const params = {};
      r.keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1])));
      return { route: r, params };
    }
    return methodMismatch ? { methodMismatch: true } : null;
  }
  /**
   * Transport-agnostic dispatch. req = {method, path, query: URLSearchParams, body, headers}.
   * Resolves to {status, body, headers}. Never throws.
   */
  async dispatch(req) {
    const t0 = performance.now();
    const found = this.match(req.method, req.path);
    let res;
    let name = 'unmatched';
    if (!found) res = { status: 404, body: { error: 'not_found', message: `no route ${req.method} ${req.path}` } };
    else if (found.methodMismatch) res = { status: 405, body: { error: 'method_not_allowed' } };
    else {
      name = found.route.name;
      try {
        const out = await found.route.handler({ ...req, params: found.params });
        res = out && out.__reply ? out : { status: 200, body: out };
      } catch (e) {
        const status = e.status || 500;
        if (status >= 500 && !e.code) console.error('[api]', req.method, req.path, e);
        res = { status, body: { error: e.code || 'internal', message: e.message, ...(e.extra || {}) } };
      }
    }
    const ms = performance.now() - t0;
    const m = this.metrics;
    if (m) {
      m.hist('http.' + req.method + ' ' + name).record(ms);
      m.hist('http.all').record(ms);
      m.mark('http.requests');
      if (res.status >= 500) m.mark('http.5xx');
      else if (res.status >= 400) m.mark('http.4xx');
      const gw = m.service('gateway');
      gw.calls.mark();
      gw.total++;
      gw.lat.record(ms);
      if (res.status >= 500) {
        gw.errors.mark();
        gw.errTotal++;
      }
    }
    return res;
  }
}

/** Build a non-200 reply from a handler: return reply(201, body, headers). */
function reply(status, body, headers) {
  return { __reply: true, status, body, headers };
}

function readBody(req, limit = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new HttpError(413, 'payload_too_large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve(undefined);
      const s = Buffer.concat(chunks).toString('utf8');
      try {
        resolve(JSON.parse(s));
      } catch (e) {
        reject(new HttpError(400, 'bad_json', 'request body is not valid JSON'));
      }
    });
    req.on('error', reject);
  });
}

/** Serve files under `root` safely: no traversal, no dotfiles, no node_modules. */
function serveStatic(root, req, res, pathname) {
  let rel;
  try {
    rel = decodeURIComponent(pathname);
  } catch (e) {
    res.writeHead(400).end('bad path');
    return;
  }
  if (rel.includes('\0')) return void res.writeHead(400).end('bad path');
  const segments = rel.split('/').filter(Boolean);
  if (segments.some((s) => s === '..' || s.startsWith('.') || s === 'node_modules')) return void res.writeHead(403).end('forbidden');
  let file = path.resolve(root, '.' + path.posix.normalize('/' + segments.join('/')));
  if (file !== root && !file.startsWith(root + path.sep)) return void res.writeHead(403).end('forbidden');
  fs.stat(file, (err, st) => {
    if (!err && st.isDirectory()) {
      if (!pathname.endsWith('/')) {
        res.writeHead(301, { Location: pathname + '/' });
        return res.end();
      }
      file = path.join(file, 'index.html');
      return fs.stat(file, (e2, st2) => send(e2, st2));
    }
    send(err, st);
  });
  function send(err, st) {
    if (err || !st.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('not found');
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  }
}

/**
 * HTTP server: /api/* → router (JSON, CORS), everything else → static files from staticRoot (if given).
 */
function createServer({ router, staticRoot }) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const pathname = url.pathname;
    if (!pathname.startsWith('/api/')) {
      if (!staticRoot) return void res.writeHead(404).end();
      if (req.method !== 'GET' && req.method !== 'HEAD') return void res.writeHead(405).end();
      return serveStatic(staticRoot, req, res, pathname === '/' ? '/index.html' : pathname);
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS);
      return res.end();
    }
    const found = router.match(req.method, pathname);
    if (found && found.route && found.route.raw) {
      try {
        return found.route.handler({ method: req.method, path: pathname, query: url.searchParams, headers: req.headers, params: found.params }, res, req);
      } catch (e) {
        res.writeHead(500, CORS);
        return res.end();
      }
    }
    let body;
    try {
      body = await readBody(req);
    } catch (e) {
      return writeJson(res, e.status || 400, { error: e.code || 'bad_request', message: e.message });
    }
    const out = await router.dispatch({ method: req.method, path: pathname, query: url.searchParams, body, headers: req.headers });
    writeJson(res, out.status, out.body, out.headers, req.method === 'HEAD', out.text);
  });
  server.keepAliveTimeout = 65000; // longer than typical LB idle timeouts (nginx 60s) to avoid races
  server.headersTimeout = 66000;
  return server;
}

function writeJson(res, status, body, headers, headOnly) {
  if (typeof body === 'string') {
    res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Served-By': HOST, ...CORS, ...(headers || {}) });
    return res.end(headOnly ? undefined : body);
  }
  const s = body === undefined ? '' : JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(s),
    'X-Served-By': HOST,
    ...CORS,
    ...(headers || {}),
  });
  res.end(headOnly ? undefined : s);
}

/** Parse a {lat,lng} object from body/query; throws 400 if invalid. */
function point(obj, name) {
  const lat = Number(obj && obj.lat),
    lng = Number(obj && obj.lng);
  if (!isFinite(lat) || !isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) throw new HttpError(400, 'bad_point', `${name} must be {lat, lng}`);
  return { lat, lng };
}

module.exports = { Router, reply, createServer, serveStatic, writeJson, point, CORS, HOST, MIME };

'use strict';
/*
 * In-process event bus that mimics Kafka semantics closely enough to *see* them:
 *   - topics split into partitions; a message's key picks its partition (per-key ordering),
 *   - an append-only log per partition with absolute offsets and size-based retention,
 *   - consumer groups: each partition is owned by exactly one live member of the group,
 *   - committed offset = lowest offset not yet fully processed (in-flight messages hold it back),
 *   - consumer lag = end offset − committed offset (and time lag = age of the oldest uncommitted message),
 *   - member death → after the session timeout the group rebalances and the new owner resumes from the
 *     committed offset, so in-flight messages are redelivered (at-least-once ⇒ consumers must be idempotent),
 *   - optional per-group throughput limit to model a slow consumer.
 */
const { fnv1a } = require('./util');

class Partition {
  constructor(topic, idx, retention) {
    this.topic = topic;
    this.idx = idx;
    this.log = [];
    this.base = 0; // offset of log[0]
    this.end = 0; // next offset to be written
    this.retention = retention;
  }
  append(msg) {
    msg.offset = this.end++;
    msg.partition = this.idx;
    this.log.push(msg);
    if (this.log.length > this.retention * 1.25) {
      const drop = this.log.length - this.retention;
      this.log.splice(0, drop);
      this.base += drop;
    }
    return msg.offset;
  }
  at(offset) {
    return this.log[offset - this.base];
  }
}

class Group {
  constructor(bus, topic, name, opts) {
    this.bus = bus;
    this.topic = topic;
    this.name = name;
    this.handler = opts.handler;
    this.maxInflight = opts.maxInflight || 64;
    this.ratePerSec = opts.ratePerSec || Infinity;
    this.sessionTimeoutMs = opts.sessionTimeoutMs || 4000;
    this.tokens = 0;
    this.members = new Map(); // id -> {alive, diedAt}
    for (const id of opts.members || ['c0']) this.members.set(id, { alive: true, diedAt: 0 });
    this.parts = topic.partitions.map(() => ({ owner: null, position: 0, committed: 0, inflight: new Map(), gen: 0, fenced: false }));
    this.redelivered = 0;
    this.processed = 0;
    this.lostToRetention = 0;
    this.pendingRebalance = false;
    this.rebalance();
  }
  aliveMembers() {
    return [...this.members.entries()].filter(([, m]) => m.alive).map(([id]) => id);
  }
  /** Round-robin partitions over live members (Kafka's RoundRobinAssignor, roughly). */
  rebalance() {
    const alive = this.aliveMembers();
    this.parts.forEach((p, i) => {
      const owner = alive.length ? alive[i % alive.length] : null;
      if (owner !== p.owner || p.fenced) {
        if (p.inflight.size) this.redelivered += p.inflight.size;
        p.owner = owner;
        p.position = p.committed; // resume from committed → in-flight work is redelivered
        p.inflight.clear();
        p.gen++;
        p.fenced = false;
      }
    });
    this.pendingRebalance = false;
    this.bus.metrics.mark(`bus.rebalances`);
  }
  setAlive(memberId, alive) {
    const m = this.members.get(memberId);
    if (!m || m.alive === alive) return;
    m.alive = alive;
    if (alive) this.rebalance();
    else {
      m.diedAt = Date.now();
      // Fence the dead member: bump the generation so its late completions can't commit offsets (zombie fencing).
      for (const p of this.parts)
        if (p.owner === memberId) {
          p.gen++;
          p.fenced = true;
        }
      this.pendingRebalance = true; // partitions stay stuck on the dead member until the session times out
    }
  }
  poll(dtMs) {
    if (this.pendingRebalance) {
      const dead = [...this.members.values()].filter((m) => !m.alive && m.diedAt);
      if (dead.length && Date.now() - Math.max(...dead.map((m) => m.diedAt)) >= this.sessionTimeoutMs) this.rebalance();
    }
    if (this.ratePerSec !== Infinity) this.tokens = Math.min(this.ratePerSec, this.tokens + (this.ratePerSec * dtMs) / 1000);
    for (let i = 0; i < this.parts.length; i++) {
      const p = this.parts[i];
      if (!p.owner || !this.members.get(p.owner).alive) continue;
      const part = this.topic.partitions[i];
      if (p.position < part.base) {
        this.lostToRetention += part.base - p.position;
        p.position = part.base;
        if (!p.inflight.size) p.committed = p.position;
      }
      while (p.position < part.end && p.inflight.size < this.maxInflight) {
        if (this.ratePerSec !== Infinity) {
          if (this.tokens < 1) break;
          this.tokens -= 1;
        }
        const msg = part.at(p.position);
        const off = p.position++;
        p.inflight.set(off, true);
        this.deliver(p, msg, off);
      }
      if (!p.inflight.size) p.committed = p.position;
    }
  }
  deliver(p, msg, off) {
    const gen = p.gen;
    const done = () => {
      if (p.gen !== gen) return; // a rebalance happened; this result belongs to a dead owner
      p.inflight.delete(off);
      this.processed++;
      // Map preserves insertion order → first key is the lowest in-flight offset.
      p.committed = p.inflight.size ? p.inflight.keys().next().value : p.position;
    };
    let r;
    try {
      r = this.handler(msg, p.owner);
    } catch (e) {
      this.bus.metrics.mark('bus.handler_errors');
      done();
      return;
    }
    if (r && typeof r.then === 'function')
      r.then(done, (e) => {
        this.bus.metrics.mark('bus.handler_errors');
        done();
      });
    else done();
  }
  /** Drop the backlog: like `kafka-consumer-groups --reset-offsets --to-latest`. Late completions are fenced by gen. */
  skipToEnd() {
    this.parts.forEach((p, i) => {
      p.gen++;
      p.inflight.clear();
      p.position = p.committed = this.topic.partitions[i].end;
    });
  }
  lag() {
    return this.parts.map((p, i) => {
      const part = this.topic.partitions[i];
      const oldest = p.committed < part.end ? part.at(Math.max(p.committed, part.base)) : null;
      return {
        partition: i,
        owner: p.owner,
        ownerAlive: p.owner ? this.members.get(p.owner).alive : false,
        end: part.end,
        committed: p.committed,
        lag: part.end - p.committed,
        lagMs: oldest ? Date.now() - oldest.ts : 0,
        inflight: p.inflight.size,
      };
    });
  }
}

class Topic {
  constructor(name, nPartitions, retention) {
    this.name = name;
    this.partitions = Array.from({ length: nPartitions }, (_, i) => new Partition(this, i, retention));
    this.groups = new Map();
  }
}

class Bus {
  constructor(metrics) {
    this.metrics = metrics;
    this.topics = new Map();
    this.lastPoll = Date.now();
    this.timer = setInterval(() => this.pollAll(), 5);
    this.timer.unref && this.timer.unref();
  }
  topic(name, partitions = 8, retention = 20000) {
    let t = this.topics.get(name);
    if (!t) this.topics.set(name, (t = new Topic(name, partitions, retention)));
    return t;
  }
  partitionFor(topicName, key) {
    const t = this.topics.get(topicName);
    return fnv1a(key) % t.partitions.length;
  }
  publish(topicName, key, value) {
    const t = this.topics.get(topicName);
    if (!t) throw new Error('unknown topic ' + topicName);
    const p = fnv1a(key) % t.partitions.length;
    const offset = t.partitions[p].append({ key: String(key), value, ts: Date.now() });
    this.metrics.mark(`bus.${topicName}.published`);
    return { topic: topicName, partition: p, offset };
  }
  subscribe(topicName, groupName, opts) {
    const t = this.topics.get(topicName);
    const g = new Group(this, t, groupName, opts);
    t.groups.set(groupName, g);
    return g;
  }
  pollAll() {
    const now = Date.now();
    const dt = now - this.lastPoll;
    this.lastPoll = now;
    for (const t of this.topics.values()) for (const g of t.groups.values()) g.poll(dt);
  }
  /** Snapshot for dashboards: per topic/partition end offsets and per group lag. */
  snapshot() {
    const out = [];
    for (const t of this.topics.values()) {
      const groups = [];
      for (const g of t.groups.values()) {
        const lag = g.lag();
        groups.push({
          group: g.name,
          totalLag: lag.reduce((a, x) => a + x.lag, 0),
          maxLagMs: Math.max(0, ...lag.map((x) => x.lagMs)),
          redelivered: g.redelivered,
          processed: g.processed,
          lostToRetention: g.lostToRetention,
          members: [...g.members.entries()].map(([id, m]) => ({ id, alive: m.alive })),
          partitions: lag,
        });
      }
      out.push({ topic: t.name, partitions: t.partitions.length, endOffsets: t.partitions.map((p) => p.end), groups });
    }
    return out;
  }
  skipToEnd() {
    for (const t of this.topics.values()) for (const g of t.groups.values()) g.skipToEnd();
  }
  stop() {
    clearInterval(this.timer);
  }
}

module.exports = { Bus };

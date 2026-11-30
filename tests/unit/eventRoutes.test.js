/**
 * GET /events (long-poll) and GET /events/stream (Server-Sent Events), tested
 * on a small express app built from the same handler factories server.js uses.
 */
import { describe, test, expect, afterEach } from '@jest/globals';
import fs from 'fs';
import path from 'path';
import express from 'express';
import http from 'http';
import { EventEmitter } from 'events';
import { createEventQueue } from '../../lib/event-queue.js';
import { parseEventQuery, eventsHandler, eventsStreamHandler } from '../../lib/event-routes.js';

const normalizeUserId = (id) => String(id);
const ev = (type = 'x.thing', data = null, source = 'x') => ({ source, type, data });

// Records every wait() call and every subscribe()'s unsubscribe, so tests can
// see what the handlers left registered on the queue.
function spyQueue(queue) {
  const waits = [];
  const subs = [];
  return {
    waits,
    subs,
    queue: {
      ...queue,
      wait(userId, opts, waitOpts) {
        const promise = queue.wait(userId, opts, waitOpts);
        const entry = { userId, opts, waitOpts, settled: false, promise };
        promise.then(() => { entry.settled = true; });
        waits.push(entry);
        return promise;
      },
      subscribe(userId, filter, onEvent, endOpts) {
        const unsubscribe = queue.subscribe(userId, filter, onEvent, endOpts);
        const entry = { userId, filter, unsubscribed: false };
        subs.push(entry);
        return () => {
          entry.unsubscribed = true;
          unsubscribe();
        };
      },
    },
  };
}

function fakeInterval() {
  const timers = [];
  const setTimer = (fn, ms) => {
    const handle = { fn, ms, cleared: false, unrefCalled: false };
    handle.unref = () => { handle.unrefCalled = true; return handle; };
    timers.push(handle);
    return handle;
  };
  const clearTimer = (handle) => { if (handle) handle.cleared = true; };
  return { timers, setTimer, clearTimer };
}

let running = null;
let realQueue = null;

async function startApp({ queueOpts = {}, streamOpts = {} } = {}) {
  realQueue = createEventQueue(queueOpts);
  const spy = spyQueue(realQueue);
  const app = express();
  app.get('/events', eventsHandler(spy.queue, { normalizeUserId }));
  app.get('/events/stream', eventsStreamHandler(spy.queue, { normalizeUserId, ...streamOpts }));
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  running = server;
  return { ...spy, real: realQueue, base: `http://127.0.0.1:${server.address().port}` };
}

afterEach(async () => {
  if (realQueue) realQueue.close();
  realQueue = null;
  if (running) {
    running.closeAllConnections();
    await new Promise((resolve) => running.close(resolve));
  }
  running = null;
});

async function until(pred, ms = 2000) {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 5));
  }
}

// Opens an SSE stream and reads it as text.
async function openStream(url, headers = {}) {
  const ac = new AbortController();
  const res = await fetch(url, { headers, signal: ac.signal });
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const state = { text: '', done: false };
  const pump = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        state.text += decoder.decode(value, { stream: true });
      }
    } catch {
      // aborted
    }
    state.done = true;
  })();
  return {
    res,
    state,
    abort: () => ac.abort(),
    waitFor: (pred, ms) => until(() => pred(state.text), ms),
    ended: () => pump,
  };
}

function frames(text) {
  return text
    .split('\n\n')
    .filter((f) => f.length > 0)
    .map((f) => {
      const frame = { comment: [], data: '' };
      for (const line of f.split('\n')) {
        if (line.startsWith(':')) frame.comment.push(line.slice(1).trim());
        else if (line.startsWith('id: ')) frame.id = line.slice(4);
        else if (line.startsWith('event: ')) frame.event = line.slice(7);
        else if (line.startsWith('data: ')) frame.data += line.slice(6);
      }
      return frame;
    });
}

describe('parseEventQuery', () => {
  const ok = (q, o) => parseEventQuery(q, o);

  test('defaults', () => {
    expect(ok({ userId: 'u' })).toEqual({
      ok: true,
      value: { userId: 'u', after: 0, timeoutMs: 25000, limit: 100, source: undefined, types: undefined },
    });
  });

  test('parses every field', () => {
    const r = ok({ userId: 'u', after: '42', timeoutMs: '0', limit: '500', source: 'x', types: 'a.b,c' });
    expect(r).toEqual({
      ok: true,
      value: { userId: 'u', after: 42, timeoutMs: 0, limit: 500, source: 'x', types: ['a.b', 'c'] },
    });
  });

  test('empty types means no filter', () => {
    expect(ok({ userId: 'u', types: '' }).value.types).toBeUndefined();
  });

  test('userId is optional when requireUser is false', () => {
    expect(ok({}, { requireUser: false }).ok).toBe(true);
  });

  test('timeoutMs is not read when allowTimeout is false', () => {
    const r = ok({ userId: 'u', timeoutMs: '999999' }, { allowTimeout: false });
    expect(r.ok).toBe(true);
    expect(r.value.timeoutMs).toBeUndefined();
  });

  test('limit is not read when allowLimit is false', () => {
    const r = ok({ userId: 'u', limit: '0' }, { allowLimit: false });
    expect(r.ok).toBe(true);
    expect(r.value.limit).toBeUndefined();
  });
});

describe('GET /events', () => {
  const bad = {
    'missing userId': '',
    'empty userId': 'userId=',
    'repeated userId': 'userId=a&userId=b',
    'negative after': 'userId=u&after=-1',
    'non-integer after': 'userId=u&after=1.5',
    'non-numeric after': 'userId=u&after=abc',
    'timeoutMs above max': 'userId=u&timeoutMs=60001',
    'negative timeoutMs': 'userId=u&timeoutMs=-1',
    'non-numeric timeoutMs': 'userId=u&timeoutMs=soon',
    'limit 0': 'userId=u&limit=0',
    'limit above max': 'userId=u&limit=501',
    'non-numeric limit': 'userId=u&limit=ten',
    'source too long': `userId=u&source=${'s'.repeat(101)}`,
    'type too long': `userId=u&types=${'t'.repeat(101)}`,
    'too many types': `userId=u&types=${Array.from({ length: 21 }, (_, i) => `t${i}`).join(',')}`,
    'empty type in list': 'userId=u&types=a,,b',
  };
  for (const [name, qs] of Object.entries(bad)) {
    test(`400 on ${name}`, async () => {
      const { base, waits } = await startApp();
      const res = await fetch(`${base}/events?${qs}`);
      expect(res.status).toBe(400);
      expect(typeof (await res.json()).error).toBe('string');
      expect(waits).toHaveLength(0);
    });
  }

  test('accepts the boundaries', async () => {
    const { base } = await startApp();
    const res = await fetch(`${base}/events?userId=u&timeoutMs=0&limit=1&after=0`);
    expect(res.status).toBe(200);
    const res2 = await fetch(`${base}/events?userId=u&timeoutMs=0&limit=500&types=${Array.from({ length: 20 }, (_, i) => `t${i}`).join(',')}&source=${'s'.repeat(100)}`);
    expect(res2.status).toBe(200);
  });

  test('returns backlog immediately', async () => {
    const { base, real } = await startApp();
    const a = real.publish('u', ev('a.one', { n: 1 }));
    const b = real.publish('u', ev('a.two', { n: 2 }));
    real.publish('other', ev('a.one'));
    const res = await fetch(`${base}/events?userId=u`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ events: [a, b], cursor: b.id, missed: false });
  });

  test('passes filters and limit to the queue', async () => {
    const { base, real } = await startApp();
    real.publish('u', ev('a.one', null, 's1'));
    const keep = real.publish('u', ev('a.two', null, 's2'));
    real.publish('u', ev('a.three', null, 's2'));
    const res = await fetch(`${base}/events?userId=u&source=s2&types=a.two,a.three&limit=1`);
    expect((await res.json()).events).toEqual([keep]);
  });

  test('long-poll resolves on publish', async () => {
    const { base, real, waits } = await startApp();
    const pending = fetch(`${base}/events?userId=u&timeoutMs=10000`);
    await until(() => waits.length === 1);
    const e = real.publish('u', ev('a.one'));
    const res = await pending;
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ events: [e], cursor: e.id, missed: false });
  });

  test('timeoutMs=0 returns immediately', async () => {
    const { base, waits, real } = await startApp();
    // A cursor from an earlier run: missed, and the cursor moves to this run's seed.
    const res = await fetch(`${base}/events?userId=u&timeoutMs=0&after=5`);
    expect(await res.json()).toEqual({ events: [], cursor: real.bootSeed, missed: true });
    expect(waits[0].waitOpts.timeoutMs).toBe(0);
  });

  test('disconnect cancels wait', async () => {
    const { base, waits } = await startApp();
    const ac = new AbortController();
    const pending = fetch(`${base}/events?userId=u&timeoutMs=60000`, { signal: ac.signal }).catch(() => null);
    await until(() => waits.length === 1);
    expect(waits[0].settled).toBe(false);
    ac.abort();
    await pending;
    await until(() => waits[0].settled);
    expect(waits[0].waitOpts.signal.aborted).toBe(true);
  });

  test('eleventh waiter releases the oldest', async () => {
    const { base, waits, real } = await startApp();
    const first = fetch(`${base}/events?userId=u&timeoutMs=60000`);
    await until(() => waits.length === 1);
    const rest = [];
    for (let i = 0; i < 10; i += 1) {
      rest.push(fetch(`${base}/events?userId=u&timeoutMs=60000`).catch(() => null));
      await until(() => waits.length === i + 2);
    }
    const res = await first;
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ events: [], cursor: 0, missed: false });
    expect(waits.slice(1).every((w) => !w.settled)).toBe(true);
    real.close();
    await Promise.all(rest);
  });
});

describe('GET /events/stream', () => {
  test('400 on bad params', async () => {
    const { base, subs } = await startApp();
    expect((await fetch(`${base}/events/stream`)).status).toBe(400);
    expect((await fetch(`${base}/events/stream?userId=u&after=x`)).status).toBe(400);
    expect((await fetch(`${base}/events/stream?userId=u&types=${'t'.repeat(101)}`)).status).toBe(400);
    expect((await fetch(`${base}/events/stream?userId=u`, { headers: { 'Last-Event-ID': 'nope' } })).status).toBe(400);
    expect(subs).toHaveLength(0);
  });

  test('stream headers', async () => {
    const { base } = await startApp();
    const s = await openStream(`${base}/events/stream?userId=u`);
    expect(s.res.status).toBe(200);
    expect(s.res.headers.get('content-type')).toMatch(/^text\/event-stream/);
    expect(s.res.headers.get('cache-control')).toBe('no-cache');
    expect(s.res.headers.get('x-accel-buffering')).toBe('no');
    expect(s.res.headers.get('content-encoding')).toBeNull();
    s.abort();
  });

  test('without a resume point only live events are sent', async () => {
    const { base, real, subs } = await startApp();
    real.publish('u', ev('old.one'));
    const s = await openStream(`${base}/events/stream?userId=u`);
    await until(() => subs.length === 1);
    const live = real.publish('u', ev('new.one'));
    await s.waitFor((t) => t.includes('new.one'));
    const evFrames = frames(s.state.text).filter((f) => f.id);
    expect(evFrames.map((f) => Number(f.id))).toEqual([live.id]);
    s.abort();
  });

  test('stream replays after Last-Event-ID', async () => {
    const { base, real, subs } = await startApp();
    const a = real.publish('u', ev('a.one'));
    const b = real.publish('u', ev('a.two', { k: 'v' }));
    const c = real.publish('u', ev('a.three'));
    // Header wins over the after query parameter.
    const s = await openStream(`${base}/events/stream?userId=u&after=0`, { 'Last-Event-ID': String(a.id) });
    await until(() => subs.length === 1);
    await s.waitFor((t) => t.includes('a.three'));
    const evFrames = frames(s.state.text).filter((f) => f.id);
    expect(evFrames.map((f) => Number(f.id))).toEqual([b.id, c.id]);
    expect(evFrames[0].event).toBe('a.two');
    expect(JSON.parse(evFrames[0].data)).toEqual(b);
    expect(frames(s.state.text).some((f) => f.event === 'missed')).toBe(false);
    s.abort();
  });

  test('after query parameter replays the backlog', async () => {
    const { base, real } = await startApp();
    const a = real.publish('u', ev('a.one'));
    const s = await openStream(`${base}/events/stream?userId=u&after=0`);
    await s.waitFor((t) => t.includes('a.one'));
    expect(frames(s.state.text).filter((f) => f.id).map((f) => Number(f.id))).toEqual([a.id]);
    s.abort();
  });

  test('replay applies source and types filters', async () => {
    const { base, real } = await startApp();
    real.publish('u', ev('a.one', null, 's1'));
    const keep = real.publish('u', ev('a.two', null, 's2'));
    real.publish('u', ev('a.three', null, 's2'));
    const end = real.publish('u', ev('a.two', null, 's2'));
    const s = await openStream(`${base}/events/stream?userId=u&after=0&source=s2&types=a.two`);
    await s.waitFor((t) => t.includes(`id: ${end.id}`));
    expect(frames(s.state.text).filter((f) => f.id).map((f) => Number(f.id))).toEqual([keep.id, end.id]);
    s.abort();
  });

  test('stream sends missed frame', async () => {
    const { base, real } = await startApp({ queueOpts: { maxEventsPerUser: 2 } });
    const a = real.publish('u', ev('a.one'));
    real.publish('u', ev('a.two'));
    real.publish('u', ev('a.three'));
    real.publish('u', ev('a.four'));
    const s = await openStream(`${base}/events/stream?userId=u`, { 'Last-Event-ID': String(a.id) });
    await s.waitFor((t) => t.includes('a.four'));
    const all = frames(s.state.text).filter((f) => f.event);
    expect(all[0].event).toBe('missed');
    expect(JSON.parse(all[0].data)).toEqual({ after: a.id });
    expect(all.slice(1).map((f) => f.event)).toEqual(['a.three', 'a.four']);
    s.abort();
  });

  test('stream sends live frames', async () => {
    const { base, real, subs } = await startApp();
    const s = await openStream(`${base}/events/stream?userId=u&types=a.one`);
    await until(() => subs.length === 1);
    real.publish('u', ev('a.skip'));
    const e = real.publish('u', ev('a.one', { hello: 'world' }));
    real.publish('other', ev('a.one'));
    await s.waitFor((t) => t.includes(`id: ${e.id}`));
    const f = frames(s.state.text).filter((x) => x.id);
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ id: String(e.id), event: 'a.one' });
    expect(JSON.parse(f[0].data)).toEqual(e);
    s.abort();
  });

  test('stream ping', async () => {
    const fake = fakeInterval();
    const { base } = await startApp({ streamOpts: fake });
    const s = await openStream(`${base}/events/stream?userId=u`);
    await until(() => fake.timers.length === 1);
    expect(fake.timers[0].ms).toBe(15000);
    expect(fake.timers[0].unrefCalled).toBe(true);
    fake.timers[0].fn();
    await s.waitFor((t) => t.includes(': ping\n\n'));
    s.abort();
    await until(() => fake.timers[0].cleared);
  });

  test('disconnect unsubscribes stream', async () => {
    const fake = fakeInterval();
    const { base, subs } = await startApp({ streamOpts: fake });
    const s = await openStream(`${base}/events/stream?userId=u`);
    await until(() => subs.length === 1);
    expect(subs[0].unsubscribed).toBe(false);
    s.abort();
    await until(() => subs[0].unsubscribed);
    await until(() => fake.timers[0].cleared);
  });

  test('drop-oldest ends the oldest stream', async () => {
    const { base, subs, real } = await startApp();
    const streams = [];
    for (let i = 0; i < 11; i += 1) {
      streams.push(await openStream(`${base}/events/stream?userId=u`));
      await until(() => subs.length === i + 1);
    }
    await streams[0].ended();
    expect(streams[0].state.done).toBe(true);
    expect(streams.slice(1).every((s) => !s.state.done)).toBe(true);
    // The newcomer that caused the eviction is live.
    const e = real.publish('u', ev('after.evict'));
    await streams[10].waitFor((t) => t.includes(`id: ${e.id}`));
    await streams[1].waitFor((t) => t.includes(`id: ${e.id}`));
    for (const s of streams.slice(1)) s.abort();
  });

  test('a long-poll waiter evicts the oldest stream and still gets the next event', async () => {
    const { base, subs, waits, real } = await startApp();
    const streams = [];
    for (let i = 0; i < 10; i += 1) {
      streams.push(await openStream(`${base}/events/stream?userId=u`));
      await until(() => subs.length === i + 1);
    }
    const pending = fetch(`${base}/events?userId=u&timeoutMs=60000`);
    await until(() => waits.length === 1);
    await streams[0].ended();
    expect(streams.slice(1).every((s) => !s.state.done)).toBe(true);
    const e = real.publish('u', ev('after.evict'));
    expect((await (await pending).json()).events).toEqual([e]);
    await streams[9].waitFor((t) => t.includes(`id: ${e.id}`));
    for (const s of streams.slice(1)) s.abort();
  });

  test('a stream evicts the oldest long-poll waiter and still gets the next event', async () => {
    const { base, subs, waits, real } = await startApp();
    const first = fetch(`${base}/events?userId=u&timeoutMs=60000`);
    await until(() => waits.length === 1);
    const rest = [];
    for (let i = 0; i < 9; i += 1) {
      rest.push(fetch(`${base}/events?userId=u&timeoutMs=60000`).then((r) => r.json()));
      await until(() => waits.length === i + 2);
    }
    const s = await openStream(`${base}/events/stream?userId=u`);
    await until(() => subs.length === 1);
    expect(await (await first).json()).toEqual({ events: [], cursor: 0, missed: false });
    const e = real.publish('u', ev('after.evict'));
    await s.waitFor((t) => t.includes(`id: ${e.id}`));
    for (const r of await Promise.all(rest)) expect(r.events).toEqual([e]);
    s.abort();
  });

  test('limit is neither validated nor used on the stream', async () => {
    const { base, real, subs } = await startApp();
    const events = [1, 2, 3].map((n) => real.publish('u', ev(`a.n${n}`)));
    const s = await openStream(`${base}/events/stream?userId=u&after=0&limit=0`);
    expect(s.res.status).toBe(200);
    await until(() => subs.length === 1);
    await s.waitFor((t) => t.includes(`id: ${events[2].id}`));
    expect(frames(s.state.text).filter((f) => f.id)).toHaveLength(3);
    s.abort();
  });

  test('an empty Last-Event-ID means no resume point', async () => {
    const { base, real, subs } = await startApp();
    real.publish('u', ev('old.one'));
    const s = await openStream(`${base}/events/stream?userId=u`, { 'Last-Event-ID': '' });
    expect(s.res.status).toBe(200);
    await until(() => subs.length === 1);
    const live = real.publish('u', ev('new.one'));
    await s.waitFor((t) => t.includes(`id: ${live.id}`));
    expect(frames(s.state.text).filter((f) => f.id).map((f) => Number(f.id))).toEqual([live.id]);
    s.abort();
  });

  test('an empty Last-Event-ID falls back to after', async () => {
    const { base, real } = await startApp();
    const a = real.publish('u', ev('old.one'));
    const s = await openStream(`${base}/events/stream?userId=u&after=0`, { 'Last-Event-ID': '' });
    await s.waitFor((t) => t.includes(`id: ${a.id}`));
    s.abort();
  });

  test('ends a stream whose client stops reading (over 1 MiB buffered)', () => {
    const queue = createEventQueue();
    realQueue = queue;
    const fake = fakeInterval();
    const res = new EventEmitter();
    Object.assign(res, {
      writableLength: 0,
      writableEnded: false,
      written: 0,
      ended: 0,
      destroyed: 0,
      writeHead() {},
      flushHeaders() {},
      // Never drains: every chunk stays buffered.
      write(chunk) { this.written += 1; this.writableLength += Buffer.byteLength(chunk); return false; },
      end() { this.ended += 1; this.writableEnded = true; },
      destroy() { this.destroyed += 1; this.writableEnded = true; },
    });
    const req = { query: { userId: 'u' }, get: () => undefined };
    eventsStreamHandler(queue, { normalizeUserId, ...fake })(req, res);
    const big = { blob: 'x'.repeat(60000) };
    for (let i = 0; i < 17; i += 1) queue.publish('u', ev('big.one', big));
    expect(res.writableLength).toBeLessThanOrEqual(1024 * 1024);
    expect(res.ended).toBe(0);
    expect(res.destroyed).toBe(0);
    for (let i = 0; i < 3; i += 1) queue.publish('u', ev('big.one', big));
    expect(res.writableLength).toBeGreaterThan(1024 * 1024);
    expect(res.destroyed).toBe(1);
    expect(res.ended).toBe(0);
    expect(fake.timers[0].cleared).toBe(true);
    const writes = res.written;
    queue.publish('u', ev('big.one', big));
    fake.timers[0].fn();
    expect(res.written).toBe(writes);
  });

  test('close ends streams', async () => {
    const fake = fakeInterval();
    const { base, real, subs } = await startApp({ streamOpts: fake });
    const s1 = await openStream(`${base}/events/stream?userId=u`);
    const s2 = await openStream(`${base}/events/stream?userId=v`);
    await until(() => subs.length === 2);
    real.close();
    await Promise.all([s1.ended(), s2.ended()]);
    expect(s1.state.done && s2.state.done).toBe(true);
    await until(() => fake.timers.every((t) => t.cleared));
  });
});

// Reads an SSE stream over a plain http request so the test can pause the
// socket. Frames are parsed as they arrive.
function rawStream(base, path, headers = {}) {
  const state = { frames: [], buf: '', closed: false, res: null, req: null };
  const ready = new Promise((resolve, reject) => {
    state.req = http.get(`${base}${path}`, { headers }, (res) => {
      state.res = res;
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        state.buf += chunk;
        let i;
        while ((i = state.buf.indexOf('\n\n')) !== -1) {
          state.frames.push(...frames(state.buf.slice(0, i + 2)));
          state.buf = state.buf.slice(i + 2);
        }
        state.onData?.();
      });
      res.on('close', () => { state.closed = true; });
      resolve(state);
    });
    state.req.on('error', (err) => { if (!state.res) reject(err); });
  });
  return ready;
}

describe('GET /events/stream: replay over a real socket', () => {
  test('a backlog over 1 MiB is replayed in full, then live events follow exactly once', async () => {
    const { base, real, subs } = await startApp({ queueOpts: { maxEventsPerUser: 1000 } });
    const blob = 'x'.repeat(15000);
    const backlog = [];
    // More than one replay page (500), about 10 MB in all.
    for (let i = 0; i < 700; i += 1) backlog.push(real.publish('u', ev('big.one', { i, blob })));

    const s = await rawStream(base, '/events/stream?userId=u', { 'Last-Event-ID': String(real.bootSeed) });
    // Pause on the first data so the server is still replaying, then publish
    // a live event: it lands both in the queue (the next replay page reads
    // it) and in the stream's live buffer, and must be sent once.
    let live = null;
    let framesAtPublish = null;
    await new Promise((resolve) => {
      s.onData = () => {
        s.onData = null;
        s.res.pause();
        framesAtPublish = s.frames.filter((f) => f.id).length;
        live = real.publish('u', ev('live.one', { n: 1 }));
        setTimeout(() => { s.res.resume(); resolve(); }, 50);
      };
    });
    expect(subs).toHaveLength(1);
    expect(framesAtPublish).toBeLessThan(backlog.length);
    await until(() => s.frames.some((f) => f.id === String(live.id)), 10000);

    // A second live event, sent after the replay has finished.
    const after = real.publish('u', ev('live.two'));
    await until(() => s.frames.some((f) => f.id === String(after.id)), 5000);

    const ids = s.frames.filter((f) => f.id).map((f) => Number(f.id));
    expect(ids).toEqual([...backlog.map((e) => e.id), live.id, after.id]);
    expect(s.frames.some((f) => f.event === 'missed')).toBe(false);
    expect(JSON.parse(s.frames.find((f) => f.id === String(backlog[699].id)).data).data.i).toBe(699);
    expect(s.closed).toBe(false);
    s.req.destroy();
    await until(() => subs[0].unsubscribed);
  }, 20000);

  test('a client that disconnects during the replay is cleaned up', async () => {
    const fake = fakeInterval();
    const { base, real, subs } = await startApp({ streamOpts: fake });
    const blob = 'x'.repeat(30000);
    for (let i = 0; i < 300; i += 1) real.publish('u', ev('big.one', { blob }));
    const s = await rawStream(base, '/events/stream?userId=u&after=0');
    await until(() => s.frames.length > 0);
    s.res.pause();
    s.req.destroy();
    await until(() => subs[0].unsubscribed);
    await until(() => fake.timers[0].cleared);
    // The queue keeps working for later readers.
    const e = real.publish('u', ev('after.disconnect'));
    expect(real.read('u', { after: e.id - 1 }).events).toEqual([e]);
  });

  test('the overflow guard applies only after the replay', async () => {
    const queue = createEventQueue();
    realQueue = queue;
    const fake = fakeInterval();
    const res = new EventEmitter();
    Object.assign(res, {
      writableLength: 0,
      writableEnded: false,
      destroyed: false,
      chunks: [],
      writeHead() {},
      flushHeaders() {},
      // Every write fills the socket until the test emits 'drain'.
      write(chunk) { this.chunks.push(chunk); this.writableLength += Buffer.byteLength(chunk); return false; },
      end() { this.writableEnded = true; },
      destroy() { this.destroyed = true; this.writableEnded = true; this.emit('close'); },
    });
    const drain = () => { res.writableLength = 0; res.emit('drain'); };
    const big = { blob: 'x'.repeat(60000) };
    const backlog = [];
    for (let i = 0; i < 30; i += 1) backlog.push(queue.publish('u', ev('big.one', big)));
    const req = { query: { userId: 'u', after: '0' }, get: () => undefined };
    eventsStreamHandler(queue, { normalizeUserId, ...fake })(req, res);
    const idsSent = () => res.chunks.map((c) => /^id: (\d+)/.exec(c)?.[1]).filter(Boolean).map(Number);

    // Replay writes one frame, then waits for drain.
    expect(idsSent()).toEqual([backlog[0].id]);
    // A live event during the replay is buffered, not written.
    const live = queue.publish('u', ev('live.one'));
    expect(idsSent()).toEqual([backlog[0].id]);
    for (let i = 0; i < 40 && !idsSent().includes(live.id); i += 1) {
      // Let the replay loop reach its next await before draining again.
      await new Promise((r) => setImmediate(r));
      res.writableLength += 2 * 1024 * 1024; // pretend the socket is far behind
      drain();
    }
    await new Promise((r) => setImmediate(r));
    expect(res.destroyed).toBe(false);
    expect(idsSent()).toEqual([...backlog.map((e) => e.id), live.id]);

    // Replay done and the last write is drained: live mode with the guard.
    drain();
    await new Promise((r) => setImmediate(r));
    for (let i = 0; i < 20 && !res.destroyed; i += 1) queue.publish('u', ev('big.one', big));
    expect(res.destroyed).toBe(true);
    expect(fake.timers[0].cleared).toBe(true);
  });
});

describe('server.js wiring', () => {
  const src = fs.readFileSync(path.resolve(import.meta.dirname, '../../server.js'), 'utf8');

  test('mounts both routes without route-level auth', () => {
    for (const [route, factory] of [["app.get('/events'", 'eventsHandler('], ["app.get('/events/stream'", 'eventsStreamHandler(']]) {
      const start = src.indexOf(route);
      expect(start).toBeGreaterThan(-1);
      const statement = src.slice(start, src.indexOf(';', start));
      expect(statement).toContain(factory);
      expect(statement).not.toMatch(/authMiddleware|requireAuth/);
    }
  });

  test('passes the queue to loadPlugins', () => {
    expect(src).toMatch(/loadPlugins\(app, pluginCtx, \{[^}]*eventQueue[^}]*\}\)/);
  });

  test('DELETE /sessions/:userId clears the queue first and unconditionally', () => {
    const start = src.indexOf("app.delete('/sessions/:userId'");
    const body = src.slice(start, src.indexOf('\n});', start));
    const clearAt = body.indexOf('eventQueue.clear(normalizeUserId(req.params.userId))');
    expect(clearAt).toBeGreaterThan(-1);
    expect(clearAt).toBeLessThan(body.indexOf('sessions.get('));
    expect(clearAt).toBeLessThan(body.indexOf('try {'));
  });

  test('gracefulShutdown closes the queue before the HTTP server', () => {
    const start = src.indexOf('async function gracefulShutdown');
    const body = src.slice(start, src.indexOf('\n}\n', start));
    const closeAt = body.indexOf('eventQueue.close()');
    expect(closeAt).toBeGreaterThan(-1);
    expect(closeAt).toBeLessThan(body.indexOf('server.close()'));
  });
});

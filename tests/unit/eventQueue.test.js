import { createEventQueue } from '../../lib/event-queue.js';

// Fake clock and timers so nothing in these tests depends on real time.
function harness(opts = {}) {
  let t = 1_700_000_000_000;
  const timers = [];
  const setTimer = (fn, ms) => {
    const handle = { fn, ms, cleared: false, unrefCalled: false };
    handle.unref = () => { handle.unrefCalled = true; return handle; };
    timers.push(handle);
    return handle;
  };
  const clearTimer = (handle) => { if (handle) handle.cleared = true; };
  const queue = createEventQueue({ now: () => t, setTimer, clearTimer, ...opts });
  return {
    queue,
    timers,
    advance(ms) { t += ms; },
    fireTimers() {
      for (const h of timers.splice(0)) if (!h.cleared) h.fn();
    },
  };
}

const ev = (type = 'x.thing', data) => ({ source: 'x', type, data });

describe('event queue: ids and reads', () => {
  test('ids increase from bootSeed', () => {
    const { queue } = harness();
    expect(queue.bootSeed).toBe(1_700_000_000_000 * 1000);
    expect(queue.lastIssuedId()).toBe(queue.bootSeed);
    const a = queue.publish('u1', ev());
    const b = queue.publish('u2', ev());
    const c = queue.publish('u1', ev());
    expect(a.id).toBe(queue.bootSeed + 1);
    expect(b.id).toBe(a.id + 1);
    expect(c.id).toBe(b.id + 1);
    expect(queue.lastIssuedId()).toBe(c.id);
    expect(a).toMatchObject({ source: 'x', type: 'x.thing', ts: 1_700_000_000_000 });
  });

  test('per-user isolation', () => {
    const { queue } = harness();
    queue.publish('u1', ev('a'));
    queue.publish('u2', ev('b'));
    expect(queue.read('u1').events.map((e) => e.type)).toEqual(['a']);
    expect(queue.read('u2').events.map((e) => e.type)).toEqual(['b']);
    expect(queue.read('nobody').events).toEqual([]);
  });

  test('read after cursor oldest-first with limit', () => {
    const { queue } = harness();
    const ids = [1, 2, 3, 4, 5].map(() => queue.publish('u', ev()).id);
    const r = queue.read('u', { after: ids[0], limit: 2 });
    expect(r.events.map((e) => e.id)).toEqual([ids[1], ids[2]]);
    expect(r.missed).toBe(false);
  });

  test('cursor is last returned id or after', () => {
    const { queue } = harness();
    const a = queue.publish('u', ev());
    const b = queue.publish('u', ev());
    expect(queue.read('u', { after: 0 }).cursor).toBe(b.id);
    expect(queue.read('u', { after: 0, limit: 1 }).cursor).toBe(a.id);
    expect(queue.read('u', { after: b.id }).cursor).toBe(b.id);
    expect(queue.read('u', { after: 0, types: ['none'] }).cursor).toBe(0);
  });

  test('source and types filters', () => {
    const { queue } = harness();
    queue.publish('u', { source: 'x', type: 'a' });
    queue.publish('u', { source: 'y', type: 'a' });
    queue.publish('u', { source: 'x', type: 'b' });
    queue.publish('u', { source: 'x', type: 'c' });
    const bySource = queue.read('u', { source: 'x' }).events.map((e) => e.type);
    expect(bySource).toEqual(['a', 'b', 'c']);
    const byTypes = queue.read('u', { types: ['a', 'c'] }).events.map((e) => `${e.source}:${e.type}`);
    expect(byTypes).toEqual(['x:a', 'y:a', 'x:c']);
    const both = queue.read('u', { source: 'y', types: ['a', 'b'] }).events.map((e) => e.type);
    expect(both).toEqual(['a']);
    expect(queue.read('u', { types: [] }).events).toHaveLength(4);
  });
});

describe('event queue: missed', () => {
  test('missed after count trim', () => {
    const { queue } = harness({ maxEventsPerUser: 2 });
    const a = queue.publish('u', ev());
    const b = queue.publish('u', ev());
    expect(queue.read('u', { after: a.id }).missed).toBe(false);
    const c = queue.publish('u', ev());
    queue.publish('u', ev());
    // a and b are gone; a reader at a missed b.
    const r = queue.read('u', { after: a.id });
    expect(r.missed).toBe(true);
    expect(r.events.map((e) => e.id)).toEqual([c.id, c.id + 1]);
    // A reader at b (the highest dropped id) missed nothing.
    expect(queue.read('u', { after: b.id }).missed).toBe(false);
  });

  test('missed after age-out', () => {
    const h = harness({ maxAgeMs: 1000 });
    const a = h.queue.publish('u', ev());
    h.advance(500);
    const b = h.queue.publish('u', ev());
    h.advance(600);
    // a is older than 1000 ms now and is dropped lazily on read.
    const r = h.queue.read('u', { after: h.queue.bootSeed });
    expect(r.events.map((e) => e.id)).toEqual([b.id]);
    expect(r.missed).toBe(true);
    expect(h.queue.read('u', { after: a.id }).missed).toBe(false);
  });

  test('missed after clear', () => {
    const { queue } = harness();
    const a = queue.publish('u', ev());
    const b = queue.publish('u', ev());
    queue.clear('u');
    const r = queue.read('u', { after: a.id });
    // Nothing returned: the cursor moves past what was reported as missed.
    expect(r).toEqual({ events: [], cursor: b.id, missed: true });
    expect(queue.read('u', { after: b.id }).missed).toBe(false);
  });

  test('after=0 never missed', () => {
    const { queue } = harness({ maxEventsPerUser: 1 });
    queue.publish('u', ev());
    queue.publish('u', ev());
    queue.clear('u');
    expect(queue.read('u', { after: 0 }).missed).toBe(false);
  });

  test('stale cursor from earlier boot', () => {
    const { queue } = harness();
    const e = queue.publish('u', ev());
    const r = queue.read('u', { after: queue.bootSeed - 5 });
    expect(r.missed).toBe(true);
    expect(r.events.map((x) => x.id)).toEqual([e.id]);
  });

  test('cursor ahead of newest id reads from start', () => {
    const { queue } = harness();
    const a = queue.publish('u', ev());
    const b = queue.publish('u', ev());
    const r = queue.read('u', { after: b.id + 100 });
    expect(r.missed).toBe(true);
    expect(r.events.map((x) => x.id)).toEqual([a.id, b.id]);
    expect(r.cursor).toBe(b.id);
  });
});

describe('event queue: missed is reported once', () => {
  // Two consecutive reads that return nothing: the first reports missed and
  // hands back a cursor past the gap, the second (with that cursor) does not.
  function twice(queue, after, readOpts = {}) {
    const first = queue.read('u', { after, ...readOpts });
    const second = queue.read('u', { after: first.cursor, ...readOpts });
    return [first, second];
  }

  test('cursor from an earlier run', () => {
    const { queue } = harness();
    const [first, second] = twice(queue, queue.bootSeed - 5);
    expect(first).toEqual({ events: [], cursor: queue.bootSeed, missed: true });
    expect(second).toEqual({ events: [], cursor: queue.bootSeed, missed: false });
  });

  test('after clear', () => {
    const { queue } = harness();
    const a = queue.publish('u', ev());
    const b = queue.publish('u', ev());
    queue.clear('u');
    const [first, second] = twice(queue, a.id);
    expect(first).toEqual({ events: [], cursor: b.id, missed: true });
    expect(second).toEqual({ events: [], cursor: b.id, missed: false });
  });

  test('after count trim, with a filter that matches nothing left', () => {
    const { queue } = harness({ maxEventsPerUser: 1 });
    const a = queue.publish('u', ev('keep.me'));
    const b = queue.publish('u', ev('keep.me'));
    const c = queue.publish('u', ev('other.type'));
    const [first, second] = twice(queue, a.id - 1, { types: ['keep.me'] });
    expect(first).toEqual({ events: [], cursor: b.id, missed: true });
    expect(second).toEqual({ events: [], cursor: b.id, missed: false });
    // The surviving event after the gap is still readable.
    expect(queue.read('u', { after: second.cursor }).events.map((e) => e.id)).toEqual([c.id]);
  });

  test('after age-out', () => {
    const h = harness({ maxAgeMs: 1000 });
    const a = h.queue.publish('u', ev());
    h.advance(1500);
    const [first, second] = twice(h.queue, a.id - 1);
    expect(first).toEqual({ events: [], cursor: a.id, missed: true });
    expect(second.missed).toBe(false);
  });

  test('cursor ahead of the newest id', () => {
    const { queue } = harness();
    const ahead = queue.lastIssuedId() + 50;
    const [first, second] = twice(queue, ahead);
    expect(first).toEqual({ events: [], cursor: queue.lastIssuedId(), missed: true });
    expect(second).toEqual({ events: [], cursor: queue.lastIssuedId(), missed: false });
    // An event published later is still seen from that cursor.
    const e = queue.publish('u', ev());
    expect(queue.read('u', { after: second.cursor }).events).toEqual([e]);
  });

  test('wait: immediate empty result (timeoutMs 0) then a second wait', async () => {
    const { queue } = harness();
    const a = queue.publish('u', ev());
    queue.clear('u');
    const first = await queue.wait('u', { after: a.id - 1 }, { timeoutMs: 0 });
    expect(first).toEqual({ events: [], cursor: a.id, missed: true });
    const second = await queue.wait('u', { after: first.cursor }, { timeoutMs: 0 });
    expect(second).toEqual({ events: [], cursor: a.id, missed: false });
  });

  test('wait: timeout after a stale cursor then a second wait', async () => {
    const h = harness();
    const p1 = h.queue.wait('u', { after: h.queue.bootSeed - 5 }, { timeoutMs: 1000 });
    h.fireTimers();
    const first = await p1;
    expect(first).toEqual({ events: [], cursor: h.queue.bootSeed, missed: true });
    const p2 = h.queue.wait('u', { after: first.cursor }, { timeoutMs: 1000 });
    h.fireTimers();
    expect(await p2).toEqual({ events: [], cursor: h.queue.bootSeed, missed: false });
  });

  test('wait: abort with a cursor ahead of the newest id, then a second wait', async () => {
    const h = harness();
    h.queue.publish('u', ev('other.type'));
    // The filter matches nothing buffered, so the wait parks until aborted.
    const ac = new AbortController();
    const p = h.queue.wait('u', { after: h.queue.lastIssuedId() + 9, types: ['nope'] }, { timeoutMs: 1000, signal: ac.signal });
    ac.abort();
    const first = await p;
    expect(first).toEqual({ events: [], cursor: h.queue.lastIssuedId(), missed: true });
    const second = await h.queue.wait('u', { after: first.cursor, types: ['nope'] }, { timeoutMs: 0 });
    expect(second).toEqual({ events: [], cursor: first.cursor, missed: false });
  });
});

describe('event queue: wait', () => {
  test('wait resolves immediately when events exist', async () => {
    const h = harness();
    const a = h.queue.publish('u', ev());
    const r = await h.queue.wait('u', { after: 0 }, { timeoutMs: 1000 });
    expect(r.events.map((e) => e.id)).toEqual([a.id]);
    expect(h.timers).toHaveLength(0);
  });

  test('wait resolves on publish', async () => {
    const h = harness();
    const p = h.queue.wait('u', { after: 0 }, { timeoutMs: 1000 });
    const a = h.queue.publish('u', ev());
    const r = await p;
    expect(r).toEqual({ events: [a], cursor: a.id, missed: false });
    expect(h.timers[0].cleared).toBe(true);
  });

  test('wait ignores non-matching publish', async () => {
    const h = harness();
    let settled = false;
    const p = h.queue.wait('u', { types: ['wanted'] }, { timeoutMs: 1000 }).then((r) => { settled = true; return r; });
    h.queue.publish('u', ev('other'));
    h.queue.publish('someone-else', ev('wanted'));
    await Promise.resolve();
    expect(settled).toBe(false);
    const w = h.queue.publish('u', ev('wanted'));
    const r = await p;
    expect(r.events.map((e) => e.id)).toEqual([w.id]);
  });

  test('wait times out empty', async () => {
    const h = harness();
    const after = h.queue.bootSeed;
    const p = h.queue.wait('u', { after }, { timeoutMs: 1000 });
    expect(h.timers[0].ms).toBe(1000);
    h.fireTimers();
    expect(await p).toEqual({ events: [], cursor: after, missed: false });
  });

  test('wait abort resolves empty', async () => {
    const h = harness();
    const ac = new AbortController();
    const p = h.queue.wait('u', { after: 0 }, { timeoutMs: 1000, signal: ac.signal });
    ac.abort();
    expect(await p).toEqual({ events: [], cursor: 0, missed: false });
    expect(h.timers[0].cleared).toBe(true);
    // An already-aborted signal resolves right away.
    const ac2 = new AbortController();
    ac2.abort();
    expect(await h.queue.wait('u', {}, { timeoutMs: 1000, signal: ac2.signal }))
      .toEqual({ events: [], cursor: 0, missed: false });
  });

  test('drop-oldest waiter cap', async () => {
    const h = harness({ maxListenersPerUser: 2 });
    const order = [];
    const p1 = h.queue.wait('u', { after: 0 }, { timeoutMs: 1000 }).then((r) => { order.push(1); return r; });
    const p2 = h.queue.wait('u', { after: 0 }, { timeoutMs: 1000 }).then((r) => { order.push(2); return r; });
    const p3 = h.queue.wait('u', { after: 0 }, { timeoutMs: 1000 }).then((r) => { order.push(3); return r; });
    expect(await p1).toEqual({ events: [], cursor: 0, missed: false });
    expect(order).toEqual([1]);
    expect(h.timers[0].cleared).toBe(true);
    const e = h.queue.publish('u', ev());
    expect((await p2).events).toEqual([e]);
    expect((await p3).events).toEqual([e]);
    // Other users have their own cap.
    const other = h.queue.wait('v', {}, { timeoutMs: 1000 });
    h.queue.publish('v', ev());
    expect((await other).events).toHaveLength(1);
  });

  test('wait with a cursor ahead of newest id sees the next event', async () => {
    const h = harness();
    const ahead = h.queue.lastIssuedId() + 5;
    const p = h.queue.wait('u', { after: ahead }, { timeoutMs: 1000 });
    const e = h.queue.publish('u', ev());
    expect(await p).toEqual({ events: [e], cursor: e.id, missed: true });
  });

  test("timers unref'd", () => {
    const h = harness();
    h.queue.wait('u', {}, { timeoutMs: 1000 });
    expect(h.timers).toHaveLength(1);
    expect(h.timers[0].unrefCalled).toBe(true);
  });
});

describe('event queue: subscribers', () => {
  test('subscriber gets live events only', () => {
    const { queue } = harness();
    queue.publish('u', ev('old'));
    const got = [];
    const unsubscribe = queue.subscribe('u', { types: ['new'] }, (e) => got.push(e.type));
    queue.publish('u', ev('new'));
    queue.publish('u', ev('skip'));
    queue.publish('other', ev('new'));
    unsubscribe();
    queue.publish('u', ev('new'));
    expect(got).toEqual(['new']);
  });

  test('subscriber evicted by cap gets onEnd', async () => {
    const h = harness({ maxListenersPerUser: 2 });
    let ended = 0;
    const got = [];
    h.queue.subscribe('u', {}, (e) => got.push(e.id), { onEnd: () => { ended += 1; } });
    const waiter = h.queue.wait('u', {}, { timeoutMs: 1000 });
    h.queue.subscribe('u', {}, () => {});
    expect(ended).toBe(1);
    h.queue.publish('u', ev());
    expect(got).toEqual([]);
    expect((await waiter).events).toHaveLength(1);
  });

  // An evicted subscriber whose onEnd calls its own unsubscribe (as the SSE
  // route does) must not detach the listener that took its place.
  for (const withBacklog of [false, true]) {
    test(`cap 1: subscriber newcomer still gets events after evicting a self-unsubscribing subscriber (backlog: ${withBacklog})`, () => {
      const { queue } = harness({ maxListenersPerUser: 1 });
      if (withBacklog) queue.publish('u', ev('old'));
      let unsubA;
      let ended = 0;
      unsubA = queue.subscribe('u', {}, () => {}, { onEnd: () => { ended += 1; unsubA(); } });
      const got = [];
      queue.subscribe('u', {}, (e) => got.push(e.type));
      expect(ended).toBe(1);
      queue.publish('u', ev('live'));
      expect(got).toEqual(['live']);
    });

    test(`cap 1: waiter newcomer resolves on publish after evicting a self-unsubscribing subscriber (backlog: ${withBacklog})`, async () => {
      const { queue } = harness({ maxListenersPerUser: 1 });
      if (withBacklog) queue.publish('u', ev('old'));
      let unsubA;
      unsubA = queue.subscribe('u', {}, () => {}, { onEnd: () => unsubA() });
      const p = queue.wait('u', { after: queue.lastIssuedId() }, { timeoutMs: 1000 });
      queue.publish('u', ev('live'));
      const r = await p;
      expect(r.events.map((e) => e.type)).toEqual(['live']);
    });
  }

  test('cap 1: subscriber newcomer gets events after evicting a waiter', async () => {
    const { queue } = harness({ maxListenersPerUser: 1 });
    const p = queue.wait('u', {}, { timeoutMs: 1000 });
    const got = [];
    queue.subscribe('u', {}, (e) => got.push(e.type));
    expect((await p).events).toEqual([]);
    queue.publish('u', ev('live'));
    expect(got).toEqual(['live']);
  });

  test('unsubscribe after the subscriber was ended is a no-op', () => {
    const { queue } = harness({ maxListenersPerUser: 1 });
    const unsubA = queue.subscribe('u', {}, () => {});
    const got = [];
    queue.subscribe('u', {}, (e) => got.push(e.type)); // evicts A
    unsubA();
    queue.publish('u', ev('live'));
    expect(got).toEqual(['live']);
  });
});

describe('event queue: clear and close', () => {
  test('clear resolves waiters', async () => {
    const h = harness();
    const got = [];
    h.queue.subscribe('u', {}, (e) => got.push(e.type));
    const p = h.queue.wait('u', { after: 0 }, { timeoutMs: 1000 });
    h.queue.clear('u');
    expect(await p).toEqual({ events: [], cursor: 0, missed: false });
    // Subscribers survive a clear.
    h.queue.publish('u', ev('after-clear'));
    expect(got).toEqual(['after-clear']);
  });

  test('close resolves waiters and ends subscribers', async () => {
    const h = harness();
    let ended = 0;
    const got = [];
    h.queue.subscribe('u', {}, (e) => got.push(e), { onEnd: () => { ended += 1; } });
    const p1 = h.queue.wait('u', {}, { timeoutMs: 1000 });
    const p2 = h.queue.wait('v', {}, { timeoutMs: 1000 });
    h.queue.close();
    expect(ended).toBe(1);
    expect((await p1).events).toEqual([]);
    expect((await p2).events).toEqual([]);
    expect(h.timers.every((t) => t.cleared)).toBe(true);
    h.queue.publish('u', ev());
    expect(got).toEqual([]);
  });

  test('wait after close resolves empty', async () => {
    const h = harness();
    h.queue.close();
    const r = await h.queue.wait('u', { after: 0 }, { timeoutMs: 1000 });
    expect(r).toEqual({ events: [], cursor: 0, missed: false });
    expect(h.timers).toHaveLength(0);
  });
});

describe('event queue: validation', () => {
  test('rejects bad type', () => {
    const { queue } = harness();
    for (const type of ['', 'Upper', '-lead', 'has space', 'a'.repeat(101), 42, undefined]) {
      expect(() => queue.publish('u', { source: 'x', type })).toThrow(expect.objectContaining({ code: 'invalid_event' }));
    }
    for (const source of ['', 'a'.repeat(101), null, 3]) {
      expect(() => queue.publish('u', { source, type: 'ok' })).toThrow(expect.objectContaining({ code: 'invalid_event' }));
    }
    expect(queue.publish('u', { source: 'x', type: 'a'.repeat(100) }).type).toHaveLength(100);
    expect(queue.publish('u', { source: 'x', type: '0a._-b' }).data).toBeNull();
  });

  test('rejects the reserved type "missed"', () => {
    const { queue } = harness();
    expect(() => queue.publish('u', ev('missed'))).toThrow(expect.objectContaining({ code: 'invalid_event' }));
    expect(queue.publish('u', ev('missed.thing')).type).toBe('missed.thing');
    expect(queue.lastIssuedId()).toBe(queue.bootSeed + 1);
  });

  test('rejects a missing payload or userId with invalid_event', () => {
    const { queue } = harness();
    for (const payload of [null, undefined, 'x', 3, ['x']]) {
      let err;
      try { queue.publish('u', payload); } catch (e) { err = e; }
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(TypeError);
      expect(err.code).toBe('invalid_event');
    }
    for (const userId of [undefined, null, '', 7]) {
      expect(() => queue.publish(userId, ev())).toThrow(expect.objectContaining({ code: 'invalid_event' }));
    }
    expect(queue.lastIssuedId()).toBe(queue.bootSeed);
    expect(queue.read('undefined', {}).events).toEqual([]);
  });

  test('rejects oversized data', () => {
    const { queue } = harness();
    // JSON.stringify adds two quote characters.
    const fits = 'a'.repeat(65536 - 2);
    expect(queue.publish('u', ev('t', fits)).data).toBe(fits);
    expect(() => queue.publish('u', ev('t', fits + 'a'))).toThrow(expect.objectContaining({ code: 'invalid_event' }));
    // Multi-byte characters are counted in bytes, not code units.
    expect(() => queue.publish('u', ev('t', 'é'.repeat(40000)))).toThrow(expect.objectContaining({ code: 'invalid_event' }));
    const circular = {};
    circular.self = circular;
    expect(() => queue.publish('u', ev('t', circular))).toThrow(expect.objectContaining({ code: 'invalid_event' }));
    expect(queue.lastIssuedId()).toBe(queue.bootSeed + 1);
  });
});

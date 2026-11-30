/**
 * In-memory, per-user event queue.
 *
 * Plugins publish small JSON events for a user; readers poll with a cursor
 * (`read`), long-poll (`wait`) or receive live events (`subscribe`). Ids come
 * from a single counter seeded at creation with `now() * 1000`, so ids from a
 * later run are larger than ids from an earlier one and a cursor is a single
 * number. Nothing here touches Express, the browser or the environment.
 */

const TYPE_RE = /^[a-z0-9][a-z0-9._-]*$/;
const MAX_TYPE_LENGTH = 100;
// `missed` is the SSE stream's own frame name; a plugin event of that type
// would be indistinguishable from it.
const RESERVED_TYPES = new Set(['missed']);
const MAX_SOURCE_LENGTH = 100;
const MAX_DATA_BYTES = 65536;
const DEFAULT_WAIT_TIMEOUT_MS = 25000;

function invalidEvent(message) {
  const err = new Error(message);
  err.code = 'invalid_event';
  return err;
}

function matches(event, source, types) {
  if (source !== undefined && source !== null && event.source !== source) return false;
  if (Array.isArray(types) && types.length > 0 && !types.includes(event.type)) return false;
  return true;
}

function createEventQueue({
  maxEventsPerUser = 1000,
  maxAgeMs = 3600000,
  maxListenersPerUser = 10,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  const bootSeed = Math.floor(now() * 1000);
  let lastId = bootSeed;
  let closed = false;

  // userId -> { events: Event[] (ascending id), listeners: Listener[] (oldest first) }
  const users = new Map();
  // userId -> highest id dropped for that user (count trim, age-out, clear).
  // Kept apart from `users` so it survives removal of an empty user entry.
  const highestDropped = new Map();

  function recordDropped(userId, id) {
    if (id > (highestDropped.get(userId) || 0)) highestDropped.set(userId, id);
  }

  function getUser(userId, create) {
    let user = users.get(userId);
    if (!user && create) {
      user = { events: [], listeners: [] };
      users.set(userId, user);
    }
    return user;
  }

  function pruneUser(userId) {
    const user = users.get(userId);
    if (user && user.events.length === 0 && user.listeners.length === 0) users.delete(userId);
  }

  // Drop events past the age limit and beyond the count cap (oldest first).
  function trim(userId) {
    const user = users.get(userId);
    if (!user) return;
    const { events } = user;
    const cutoff = now() - maxAgeMs;
    let drop = 0;
    while (drop < events.length && events[drop].ts < cutoff) drop += 1;
    drop = Math.max(drop, events.length - maxEventsPerUser);
    if (drop > 0) {
      recordDropped(userId, events[drop - 1].id);
      events.splice(0, drop);
    }
    pruneUser(userId);
  }

  // Index of the first event with id > after (events are sorted by id).
  function firstAfter(events, after) {
    let lo = 0;
    let hi = events.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (events[mid].id > after) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  }

  // Resolve a cursor: whether the reader may have missed events, where to
  // read from, and the cursor to hand back when nothing is returned. A cursor
  // ahead of the newest issued id is stale and restarts from the beginning of
  // the buffer. When `missed` is true the empty cursor moves past what was
  // reported, so the next read with it is not reported as missed again.
  function resolveCursor(userId, after) {
    if (!(after > 0)) return { from: 0, missed: false, emptyCursor: after };
    if (after > lastId) return { from: 0, missed: true, emptyCursor: lastId };
    let missed = false;
    let emptyCursor = after;
    if (after < bootSeed) {
      missed = true;
      emptyCursor = bootSeed;
    }
    const dropped = highestDropped.get(userId) || 0;
    if (after < dropped) {
      missed = true;
      emptyCursor = Math.max(emptyCursor, dropped);
    }
    return { from: after, missed, emptyCursor };
  }

  function collect(userId, from, limit, source, types) {
    const user = users.get(userId);
    const out = [];
    if (!user) return out;
    const { events } = user;
    for (let i = firstAfter(events, from); i < events.length && out.length < limit; i += 1) {
      if (matches(events[i], source, types)) out.push(events[i]);
    }
    return out;
  }

  function cursorAfter(events, resolved) {
    return events.length > 0 ? events[events.length - 1].id : resolved.emptyCursor;
  }

  function normalizeReadOpts(opts = {}) {
    const { after = 0, limit = 100, source, types } = opts;
    return { after, limit, source, types };
  }

  function read(userId, opts) {
    const { after, limit, source, types } = normalizeReadOpts(opts);
    trim(userId);
    const resolved = resolveCursor(userId, after);
    const events = collect(userId, resolved.from, limit, source, types);
    return { events, cursor: cursorAfter(events, resolved), missed: resolved.missed };
  }

  function removeListener(userId, listener) {
    const user = users.get(userId);
    if (!user) return;
    const idx = user.listeners.indexOf(listener);
    if (idx !== -1) user.listeners.splice(idx, 1);
    pruneUser(userId);
  }

  // End a listener without a result: a waiter resolves empty, a subscriber's
  // onEnd runs. The caller has already removed it from the user's list.
  function endListener(listener) {
    if (listener.kind === 'waiter') listener.finish(listener.emptyResult());
    else listener.end();
  }

  function addListener(userId, listener) {
    let user = getUser(userId, true);
    while (user.listeners.length >= maxListenersPerUser && user.listeners.length > 0) {
      endListener(user.listeners.shift());
    }
    // An ended listener's callback may have pruned the user entry; attach the
    // newcomer to the live entry, not to a detached one.
    user = getUser(userId, true);
    user.listeners.push(listener);
  }

  function publish(userId, payload) {
    if (typeof userId !== 'string' || userId.length === 0) {
      throw invalidEvent('userId must be a non-empty string');
    }
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
      throw invalidEvent('event must be an object with source, type and data');
    }
    const { source, type, data } = payload;
    if (typeof source !== 'string' || source.length === 0 || source.length > MAX_SOURCE_LENGTH) {
      throw invalidEvent(`source must be a non-empty string of at most ${MAX_SOURCE_LENGTH} characters`);
    }
    if (typeof type !== 'string' || type.length > MAX_TYPE_LENGTH || !TYPE_RE.test(type)) {
      throw invalidEvent(`type must match ${TYPE_RE} and be at most ${MAX_TYPE_LENGTH} characters`);
    }
    if (RESERVED_TYPES.has(type)) {
      throw invalidEvent(`type "${type}" is reserved`);
    }
    let json;
    try {
      json = JSON.stringify(data === undefined ? null : data);
    } catch (err) {
      throw invalidEvent(`data is not serializable to JSON: ${err.message}`);
    }
    if (json === undefined) throw invalidEvent('data is not serializable to JSON');
    if (Buffer.byteLength(json, 'utf8') > MAX_DATA_BYTES) {
      throw invalidEvent(`data exceeds ${MAX_DATA_BYTES} bytes once serialized`);
    }

    lastId += 1;
    // Store a JSON copy so later changes by the publisher do not leak in.
    const event = Object.freeze({ id: lastId, ts: now(), source, type, data: JSON.parse(json) });
    const user = getUser(userId, true);
    user.events.push(event);
    trim(userId);

    const live = users.get(userId);
    if (live) {
      for (const listener of [...live.listeners]) {
        if (!matches(event, listener.source, listener.types)) continue;
        if (listener.kind === 'waiter') {
          removeListener(userId, listener);
          listener.finish(listener.resultOnEvent());
        } else {
          try {
            listener.onEvent(event);
          } catch {
            // A failing subscriber must not break the publisher or other listeners.
          }
        }
      }
    }
    return event;
  }

  function wait(userId, opts, { timeoutMs = DEFAULT_WAIT_TIMEOUT_MS, signal } = {}) {
    const readOpts = normalizeReadOpts(opts);
    const { after, limit, source, types } = readOpts;
    trim(userId);
    const start = resolveCursor(userId, after);
    const first = collect(userId, start.from, limit, source, types);
    if (first.length > 0) {
      return Promise.resolve({ events: first, cursor: cursorAfter(first, start), missed: start.missed });
    }
    const empty = () => ({ events: [], cursor: start.emptyCursor, missed: start.missed });
    if (closed || signal?.aborted || !(timeoutMs > 0)) return Promise.resolve(empty());

    return new Promise((resolve) => {
      let timer = null;
      let done = false;
      const onAbort = () => {
        removeListener(userId, listener);
        listener.finish(empty());
      };
      const listener = {
        kind: 'waiter',
        source,
        types,
        emptyResult: empty,
        // Read from the start position resolved when the wait began, so a
        // stale cursor ahead of the newest id still sees the new event.
        resultOnEvent() {
          const events = collect(userId, start.from, limit, source, types);
          const current = resolveCursor(userId, after);
          const resolved = start.missed ? start : current;
          return { events, cursor: cursorAfter(events, resolved), missed: start.missed || current.missed };
        },
        finish(result) {
          if (done) return;
          done = true;
          if (timer !== null) clearTimer(timer);
          signal?.removeEventListener?.('abort', onAbort);
          resolve(result);
        },
      };
      addListener(userId, listener);
      timer = setTimer(() => {
        removeListener(userId, listener);
        listener.finish(empty());
      }, timeoutMs);
      timer?.unref?.();
      signal?.addEventListener?.('abort', onAbort, { once: true });
    });
  }

  function subscribe(userId, { source, types } = {}, onEvent, { onEnd } = {}) {
    let ended = false;
    const listener = {
      kind: 'subscriber',
      source,
      types,
      onEvent,
      end() {
        if (ended) return;
        ended = true;
        if (typeof onEnd === 'function') {
          try {
            onEnd();
          } catch {
            // Ignore errors from the caller's cleanup.
          }
        }
      },
    };
    if (closed) {
      // Defer so the caller has the unsubscribe function before onEnd runs.
      queueMicrotask(() => listener.end());
      return () => {};
    }
    addListener(userId, listener);
    return () => {
      // Already ended (evicted or closed): it is no longer registered, and
      // removing it again could prune the entry a newcomer is joining.
      if (ended) return;
      ended = true;
      removeListener(userId, listener);
    };
  }

  function clear(userId) {
    const user = users.get(userId);
    if (!user) return;
    if (user.events.length > 0) {
      recordDropped(userId, user.events[user.events.length - 1].id);
      user.events = [];
    }
    const waiters = user.listeners.filter((l) => l.kind === 'waiter');
    user.listeners = user.listeners.filter((l) => l.kind !== 'waiter');
    for (const w of waiters) endListener(w);
    pruneUser(userId);
  }

  function close() {
    closed = true;
    const all = [];
    for (const user of users.values()) {
      all.push(...user.listeners);
      user.listeners = [];
    }
    for (const userId of [...users.keys()]) pruneUser(userId);
    for (const listener of all) endListener(listener);
  }

  return {
    bootSeed,
    lastIssuedId: () => lastId,
    publish,
    read,
    wait,
    subscribe,
    clear,
    close,
  };
}

export { createEventQueue };

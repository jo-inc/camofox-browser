/**
 * HTTP handlers for the per-user event queue: `GET /events` (cursor read with
 * an optional long-poll) and `GET /events/stream` (Server-Sent Events). Both
 * are plain factories over a queue from `lib/event-queue.js`, so they can be
 * mounted on any express app and tested without the browser.
 */

const DEFAULT_TIMEOUT_MS = 25000;
const MAX_TIMEOUT_MS = 60000;
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;
const MAX_FILTER_LENGTH = 100;
const MAX_TYPES = 20;
const PING_MS = 15000;
// A stream whose client has stopped reading is ended once this much output
// is waiting in its buffer.
const MAX_BUFFERED_BYTES = 1024 * 1024;
// Page size used to read a stream's backlog; the whole backlog is sent,
// waiting for the socket to drain between writes.
const REPLAY_PAGE = MAX_LIMIT;

const INT_RE = /^\d+$/;

function fail(error) {
  return { ok: false, error };
}

// Parse a non-negative integer query value. Returns undefined when absent,
// null when invalid.
function parseInt0(raw) {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !INT_RE.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
}

function parseEventQuery(query = {}, { requireUser = true, allowTimeout = true, allowLimit = true } = {}) {
  const { userId } = query;
  if (userId !== undefined && typeof userId !== 'string') return fail('userId must be a single string');
  if (requireUser && !userId) return fail('userId is required');

  const after = parseInt0(query.after);
  if (after === null) return fail('after must be a non-negative integer');

  let timeoutMs;
  if (allowTimeout) {
    timeoutMs = parseInt0(query.timeoutMs);
    if (timeoutMs === null || timeoutMs > MAX_TIMEOUT_MS) {
      return fail(`timeoutMs must be an integer from 0 to ${MAX_TIMEOUT_MS}`);
    }
    if (timeoutMs === undefined) timeoutMs = DEFAULT_TIMEOUT_MS;
  }

  let limit;
  if (allowLimit) {
    limit = parseInt0(query.limit);
    if (limit === null || limit === 0 || limit > MAX_LIMIT) {
      return fail(`limit must be an integer from 1 to ${MAX_LIMIT}`);
    }
    if (limit === undefined) limit = DEFAULT_LIMIT;
  }

  let source;
  if (query.source !== undefined) {
    if (typeof query.source !== 'string') return fail('source must be a single string');
    if (query.source.length > MAX_FILTER_LENGTH) {
      return fail(`source must be at most ${MAX_FILTER_LENGTH} characters`);
    }
    if (query.source.length > 0) source = query.source;
  }

  let types;
  if (query.types !== undefined) {
    if (typeof query.types !== 'string') return fail('types must be a single comma-separated string');
    if (query.types.length > 0) {
      types = query.types.split(',');
      if (types.length > MAX_TYPES) return fail(`types accepts at most ${MAX_TYPES} entries`);
      if (types.some((t) => t.length === 0 || t.length > MAX_FILTER_LENGTH)) {
        return fail(`each type must be 1 to ${MAX_FILTER_LENGTH} characters`);
      }
    }
  }

  return { ok: true, value: { userId, after: after ?? 0, timeoutMs, limit, source, types } };
}

function eventsHandler(queue, { normalizeUserId = String } = {}) {
  return async (req, res) => {
    const parsed = parseEventQuery(req.query);
    if (!parsed.ok) return res.status(400).json({ error: parsed.error });
    const { userId, after, timeoutMs, limit, source, types } = parsed.value;

    // `res` 'close' fires when the client goes away (and, harmlessly, after
    // the response is sent); either way the pending wait is released.
    const controller = new AbortController();
    res.on('close', () => controller.abort());
    try {
      const result = await queue.wait(
        normalizeUserId(userId),
        { after, limit, source, types },
        { timeoutMs, signal: controller.signal },
      );
      if (res.destroyed || res.writableEnded) return;
      res.json(result);
    } catch (err) {
      if (res.headersSent || res.destroyed) return;
      res.status(500).json({ error: err?.message || 'events read failed' });
    }
  };
}

function frame(event) {
  return `id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

function eventsStreamHandler(queue, {
  normalizeUserId = String,
  pingMs = PING_MS,
  setTimer = setInterval,
  clearTimer = clearInterval,
  maxBufferedBytes = MAX_BUFFERED_BYTES,
} = {}) {
  return (req, res) => {
    const parsed = parseEventQuery(req.query, { allowTimeout: false, allowLimit: false });
    if (!parsed.ok) return res.status(400).json({ error: parsed.error });
    const { userId: rawUserId, source, types } = parsed.value;
    const userId = normalizeUserId(rawUserId);

    // Resume point: Last-Event-ID wins over `after`; neither means live only.
    // An empty Last-Event-ID (the SSE "reset" value) counts as not sent.
    let resumeFrom = null;
    const lastEventId = req.get('Last-Event-ID')?.trim();
    if (lastEventId) {
      const n = parseInt0(lastEventId);
      if (n === null || n === undefined) {
        return res.status(400).json({ error: 'Last-Event-ID must be a non-negative integer' });
      }
      resumeFrom = n;
    } else if (req.query.after !== undefined) {
      resumeFrom = parsed.value.after;
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();

    let finished = false;
    let unsubscribe = () => {};
    let ping = null;
    const cleanup = () => {
      if (finished) return;
      finished = true;
      if (ping !== null) clearTimer(ping);
      unsubscribe();
    };
    const finish = () => {
      cleanup();
      if (!res.writableEnded) res.end();
    };
    const gone = () => finished || res.writableEnded || res.destroyed;
    // Live mode write. A client that stopped reading would make the buffer
    // grow without bound; drop the connection so the buffer is freed now
    // (end() would keep it until the client read it). It can reconnect with
    // Last-Event-ID.
    const write = (chunk) => {
      if (gone()) return;
      res.write(chunk);
      if (res.writableLength > maxBufferedBytes) {
        cleanup();
        res.destroy();
      }
    };

    // While the backlog is replayed, live events are held here and sent once
    // the replay has caught up. The overflow guard does not apply to the
    // replay itself, which waits for the socket to drain instead.
    let replaying = resumeFrom !== null;
    let pending = [];
    let pendingBytes = 0;
    const onLive = (event) => {
      const chunk = frame(event);
      if (!replaying) {
        write(chunk);
        return;
      }
      if (gone()) return;
      pending.push({ id: event.id, chunk });
      pendingBytes += Buffer.byteLength(chunk);
      // Too much live traffic while the replay is still being sent: give up
      // and let the client reconnect from its last id.
      if (pendingBytes > maxBufferedBytes) {
        cleanup();
        res.destroy();
      }
    };

    // Subscribe before replaying, so no event published meanwhile is lost.
    unsubscribe = queue.subscribe(userId, { source, types }, onLive, { onEnd: finish });
    res.on('close', cleanup);
    if (finished) return;

    ping = setTimer(() => { if (!replaying) write(': ping\n\n'); }, pingMs);
    ping?.unref?.();

    if (!replaying) return;

    // Resolves when the socket can take more output, or when the stream is
    // gone (client disconnected, stream ended or destroyed).
    const drained = () => new Promise((resolve) => {
      const done = () => {
        res.off('drain', done);
        res.off('close', done);
        res.off('finish', done);
        resolve();
      };
      res.on('drain', done);
      res.on('close', done);
      res.on('finish', done);
    });
    // Write without the overflow guard; wait for drain when the socket is full.
    const replayWrite = async (chunk) => {
      if (!res.write(chunk) && !gone()) await drained();
    };

    const replay = async () => {
      let cursor = resumeFrom;
      for (;;) {
        if (gone()) return;
        const page = queue.read(userId, { after: cursor, limit: REPLAY_PAGE, source, types });
        if (page.missed) await replayWrite(`event: missed\ndata: ${JSON.stringify({ after: cursor })}\n\n`);
        for (const event of page.events) {
          if (gone()) return;
          await replayWrite(frame(event));
        }
        cursor = page.cursor;
        if (page.events.length < REPLAY_PAGE) break;
      }
      // Send the live events that arrived during the replay and were not part
      // of it. More may arrive while this waits for drain; they join the list.
      while (pending.length > 0) {
        if (gone()) return;
        const batch = pending;
        pending = [];
        pendingBytes = 0;
        for (const { id, chunk } of batch) {
          if (gone()) return;
          if (id <= cursor) continue;
          cursor = id;
          await replayWrite(chunk);
        }
      }
      if (gone()) return;
      replaying = false;
    };

    replay().catch(() => {
      cleanup();
      if (!res.destroyed) res.destroy();
    });
  };
}

export { parseEventQuery, eventsHandler, eventsStreamHandler };

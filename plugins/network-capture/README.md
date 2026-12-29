# Network Capture Plugin

Capture a tab's network traffic for a fixed window and return the requests or responses whose URL matches a pattern. Typical use: read the JSON a single-page app fetches (GraphQL, REST) instead of scraping the rendered DOM.

## Enable

Disabled by default.

```bash
ENABLE_NETWORK_CAPTURE=1 npm start
```

Or in `camofox.config.json`:

```json
{
  "plugins": {
    "network-capture": { "enabled": true }
  }
}
```

## Usage

Start the capture, then trigger the traffic (navigate, click, scroll) from another request while the window is open. Both routes require auth (API key or loopback).

### `POST /tabs/:tabId/capture-network`

Captures responses.

```bash
curl -X POST http://localhost:9377/tabs/$TAB/capture-network \
  -H 'Content-Type: application/json' \
  -d '{"userId": "agent1", "urlPattern": "graphql", "durationMs": 10000}'
```

```json
{
  "ok": true,
  "captures": [{ "url": "https://example.com/graphql", "status": 200, "len": 1834, "body": "{\"data\":...}" }],
  "captureCount": 1,
  "droppedByLimit": 0,
  "pendingBodies": 0
}
```

### `POST /tabs/:tabId/capture-requests`

Captures outgoing requests. Request headers are left out by default because they can contain cookies and tokens; pass `"includeHeaders": true` to include them.

```json
{
  "ok": true,
  "captures": [{ "url": "https://example.com/graphql", "method": "POST", "len": 92, "body": "{\"query\":...}", "headers": {} }],
  "captureCount": 1,
  "droppedByLimit": 0
}
```

### MCP tools

When the plugin is enabled, the MCP server also lists both routes as tools:

| Tool | Route |
|------|-------|
| `camofox_network_capture_responses` | `capture-network` |
| `camofox_network_capture_requests` | `capture-requests` |

A call returns only when the window closes, so the traffic has to happen meanwhile: from a parallel tool call, or because the page polls by itself.

### Parameters

| Field | Type | Default | Range | Notes |
|-------|------|---------|-------|-------|
| `userId` | string | — | — | Required |
| `urlPattern` | string | `graphql` | ≤ 200 chars | Case-insensitive text the URL must contain; `*` matches any run of characters, `\|` separates alternatives. Not a regex |
| `durationMs` | number | `15000` | 100–60000 | Capture window |
| `maxCaptures` | number | `100` | 1–500 | Further matches are counted in `droppedByLimit` |
| `maxBodyBytes` | number | `1000000` (responses), `200000` (requests) | 1024–5000000 | Longer bodies are cut and end with `__TRUNCATED__` |
| `includeHeaders` | boolean | `false` | — | `capture-requests` only. Opt-in; headers may contain cookies and tokens |

Invalid input returns `400` with `{ error, code }`. An unknown tab returns `404`.

### Body markers

- `__TRUNCATED__` — body exceeded `maxBodyBytes`
- `__BODY_PENDING__` — response body still loading 5s after the window closed (counted in `pendingBodies`)
- `__BODY_ERROR__:<reason>` — the body could not be read (redirects, aborted requests)

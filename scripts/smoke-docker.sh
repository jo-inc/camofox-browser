#!/usr/bin/env bash
# Smoke-test a built camofox-browser image (Dockerfile.ci).
#
# Starts the image detached on 127.0.0.1:9377, waits for GET /health, checks the
# non-root runtime layout (uid 1000, /home/camofox/.camofox data dirs, bundled
# uBlock Origin addon, writable /opt/camoufox-cache), then drives a real browser
# tab: POST /tabs -> evaluate document.title -> screenshot -> DELETE /tabs/:id.
#
# The first browser launch downloads the fpgen fingerprint model into
# /opt/camoufox-cache/camoufox/fpgen (Dockerfile.ci does not bake it), so tab
# creation is retried while the browser warms up.
#
# Usage: scripts/smoke-docker.sh [image]
#   image defaults to camofox-browser:release-smoke (or $SMOKE_IMAGE).
#   Env: SMOKE_PORT (9377), SMOKE_CONTAINER (camofox-release-smoke),
#        SMOKE_HEALTH_TIMEOUT (120), SMOKE_TAB_TIMEOUT (300),
#        SMOKE_URL (https://example.com).
set -euo pipefail

IMAGE="${1:-${SMOKE_IMAGE:-camofox-browser:release-smoke}}"
PORT="${SMOKE_PORT:-9377}"
CONTAINER="${SMOKE_CONTAINER:-camofox-release-smoke}"
BASE_URL="http://127.0.0.1:${PORT}"
USER_ID="release-smoke"
SESSION_KEY="smoke"
HEALTH_TIMEOUT="${SMOKE_HEALTH_TIMEOUT:-120}"
TAB_TIMEOUT="${SMOKE_TAB_TIMEOUT:-300}"
TARGET_URL="${SMOKE_URL:-https://example.com}"
FALLBACK_URL="http://127.0.0.1:9377/health"
SCREENSHOT_FILE=""

log() { printf '[smoke] %s\n' "$*"; }
fail() { printf '[smoke] FAIL: %s\n' "$*" >&2; exit 1; }

cleanup() {
  local status=$?
  if [ "$status" -ne 0 ]; then
    printf '[smoke] --- docker logs %s ---\n' "$CONTAINER" >&2
    docker logs "$CONTAINER" >&2 2>&1 || true
    printf '[smoke] --- end docker logs ---\n' >&2
  fi
  docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  if [ -n "$SCREENSHOT_FILE" ]; then rm -f "$SCREENSHOT_FILE"; fi
  exit "$status"
}
trap cleanup EXIT

json_field() {
  node -e '
    let s = "";
    process.stdin.on("data", (d) => (s += d)).on("end", () => {
      const value = process.argv[1]
        .split(".")
        .reduce((cur, key) => (cur == null ? cur : cur[key]), JSON.parse(s));
      process.stdout.write(value == null ? "" : String(value));
    });
  ' "$1"
}

# request METHOD PATH [BODY] [MAX_TIME] -> HTTP_STATUS, HTTP_BODY
request() {
  local method="$1" path="$2" data="${3:-}" max_time="${4:-90}" out
  if [ -n "$data" ]; then
    out=$(curl -sS --max-time "$max_time" -w $'\n%{http_code}' -X "$method" "$BASE_URL$path" \
      -H 'Content-Type: application/json' -d "$data" 2>&1) || out=$'\n000'
  else
    out=$(curl -sS --max-time "$max_time" -w $'\n%{http_code}' -X "$method" "$BASE_URL$path" 2>&1) || out=$'\n000'
  fi
  HTTP_STATUS=$(printf '%s\n' "$out" | tail -n1)
  HTTP_BODY=$(printf '%s\n' "$out" | sed '$d')
}

docker image inspect "$IMAGE" >/dev/null 2>&1 || fail "image $IMAGE not found; build it first: docker build -f Dockerfile.ci -t $IMAGE ."
docker rm -f "$CONTAINER" >/dev/null 2>&1 || true

log "starting $IMAGE as $CONTAINER on $BASE_URL"
docker run -d --name "$CONTAINER" -p "127.0.0.1:${PORT}:9377" "$IMAGE" >/dev/null

# 1. Wait for /health (unauthenticated; no CAMOFOX_ACCESS_KEY is set).
deadline=$((SECONDS + HEALTH_TIMEOUT))
while :; do
  request GET /health "" 5
  if [ "$HTTP_STATUS" = "200" ] && [ "$(printf '%s' "$HTTP_BODY" | json_field ok)" = "true" ]; then
    break
  fi
  if [ "$(docker inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null || echo false)" != "true" ]; then
    fail "container exited before /health became ready"
  fi
  if [ "$SECONDS" -ge "$deadline" ]; then
    fail "timed out after ${HEALTH_TIMEOUT}s waiting for $BASE_URL/health (last HTTP $HTTP_STATUS: $HTTP_BODY)"
  fi
  sleep 2
done
log "health ok: $HTTP_BODY"

# 2. Runtime user and data dirs.
uid=$(docker exec "$CONTAINER" id -u)
[ "$uid" = "1000" ] || fail "container runs as uid $uid, expected 1000"
log "runtime uid: $uid"

for dir in cookies uploads profiles traces; do
  docker exec "$CONTAINER" test -d "/home/camofox/.camofox/$dir" || fail "missing /home/camofox/.camofox/$dir"
done
docker exec "$CONTAINER" sh -c 'for d in cookies uploads profiles traces; do test -w "/home/camofox/.camofox/$d" || exit 1; done' \
  || fail "/home/camofox/.camofox dirs are not writable by uid 1000"
log "/home/camofox/.camofox/{cookies,uploads,profiles,traces} present and writable"

# 3. Create a tab and navigate. The first launch downloads the fpgen model, so
#    retry while the browser is warming up (503/504) or the connection resets.
create_tab() {
  local url="$1" body
  body=$(printf '{"userId":"%s","sessionKey":"%s","url":"%s"}' "$USER_ID" "$SESSION_KEY" "$url")
  tab_id=""
  deadline=$((SECONDS + TAB_TIMEOUT))
  attempt=0
  while [ -z "$tab_id" ]; do
    attempt=$((attempt + 1))
    request POST /tabs "$body" 90
    case "$HTTP_STATUS" in
      200)
        tab_id=$(printf '%s' "$HTTP_BODY" | json_field tabId)
        if [ -z "$tab_id" ]; then
          log "POST /tabs returned 200 without a tabId: $HTTP_BODY"
          return 1
        fi
        log "tab created at $url: $tab_id ($HTTP_BODY)"
        return 0
        ;;
      503|504|000)
        if [ "$SECONDS" -ge "$deadline" ]; then
          log "timed out after ${TAB_TIMEOUT}s waiting for POST /tabs $url (attempt $attempt, HTTP $HTTP_STATUS: $HTTP_BODY)"
          return 1
        fi
        log "browser warming up (attempt $attempt, HTTP $HTTP_STATUS); retrying"
        sleep 5
        ;;
      *)
        log "POST /tabs $url failed with HTTP $HTTP_STATUS: $HTTP_BODY"
        return 1
        ;;
    esac
  done
}

used_fallback=0
if ! create_tab "$TARGET_URL"; then
  log "navigation to $TARGET_URL failed; falling back to $FALLBACK_URL (no external network needed)"
  used_fallback=1
  create_tab "$FALLBACK_URL" || fail "POST /tabs failed for both $TARGET_URL and $FALLBACK_URL"
fi

# 4. Evaluate the page: document.title for the real site, body text for the
#    local JSON fallback (which has no title).
if [ "$used_fallback" -eq 1 ]; then
  request POST "/tabs/$tab_id/evaluate" "{\"userId\":\"$USER_ID\",\"expression\":\"document.body.innerText\"}" 60
  [ "$HTTP_STATUS" = "200" ] || fail "evaluate failed with HTTP $HTTP_STATUS: $HTTP_BODY"
  [ "$(printf '%s' "$HTTP_BODY" | json_field ok)" = "true" ] || fail "evaluate returned not ok: $HTTP_BODY"
  page_text=$(printf '%s' "$HTTP_BODY" | json_field result)
  grep -q '"ok":true' <<<"$page_text" || fail "fallback page did not render /health JSON: $page_text"
  log "evaluate document.body.innerText ok (fallback page)"
else
  request POST "/tabs/$tab_id/evaluate" "{\"userId\":\"$USER_ID\",\"expression\":\"document.title\"}" 60
  [ "$HTTP_STATUS" = "200" ] || fail "evaluate failed with HTTP $HTTP_STATUS: $HTTP_BODY"
  [ "$(printf '%s' "$HTTP_BODY" | json_field ok)" = "true" ] || fail "evaluate returned not ok: $HTTP_BODY"
  title=$(printf '%s' "$HTTP_BODY" | json_field result)
  [ -n "$title" ] || fail "document.title is empty: $HTTP_BODY"
  log "document.title: $title"
fi

# 5. Screenshot.
SCREENSHOT_FILE=$(mktemp "${TMPDIR:-/tmp}/camofox-smoke-XXXXXX")
shot_status=$(curl -sS --max-time 60 -o "$SCREENSHOT_FILE" -w '%{http_code}' "$BASE_URL/tabs/$tab_id/screenshot?userId=$USER_ID") || shot_status=000
[ "$shot_status" = "200" ] || fail "screenshot failed with HTTP $shot_status"
shot_size=$(wc -c < "$SCREENSHOT_FILE" | tr -d ' ')
[ "$shot_size" -gt 1000 ] || fail "screenshot is too small (${shot_size} bytes)"
shot_magic=$(od -An -tx1 -N4 "$SCREENSHOT_FILE" | tr -d ' \n')
[ "$shot_magic" = "89504e47" ] || fail "screenshot is not a PNG (magic: $shot_magic)"
log "screenshot ok: ${shot_size} bytes PNG"

# 6. Close the tab.
request DELETE "/tabs/$tab_id?userId=$USER_ID" "" 30
[ "$HTTP_STATUS" = "200" ] || fail "DELETE /tabs/$tab_id failed with HTTP $HTTP_STATUS: $HTTP_BODY"
[ "$(printf '%s' "$HTTP_BODY" | json_field ok)" = "true" ] || fail "DELETE /tabs/$tab_id returned not ok: $HTTP_BODY"
log "tab closed: $tab_id"

# 7. uBlock Origin addon and writable cache. The official camoufox package
#    bundles UBO beside the browser binary (/opt/camoufox/addons/UBO); the
#    writable cache holds the fpgen model and the fontconfig runtime conf the
#    package writes at launch.
docker exec "$CONTAINER" test -f /opt/camoufox/addons/UBO/manifest.json \
  || fail "uBlock Origin addon missing at /opt/camoufox/addons/UBO/manifest.json"
log "uBlock Origin addon present: /opt/camoufox/addons/UBO"

docker exec "$CONTAINER" sh -c 'test -f /opt/camoufox-cache/camoufox/fpgen/.pinned-model && ls /opt/camoufox-cache/camoufox/fontconfig/fonts-*.conf >/dev/null 2>&1' \
  || fail "writable cache /opt/camoufox-cache/camoufox was not populated (fpgen model / fontconfig)"
log "writable cache populated: /opt/camoufox-cache/camoufox/{fpgen,fontconfig}"

# 8. No permission errors or missing-addon warnings in the container logs.
logs=$(docker logs "$CONTAINER" 2>&1 || true)
if grep -qi 'EACCES' <<<"$logs"; then
  grep -i 'EACCES' <<<"$logs" >&2 || true
  fail "found EACCES in docker logs"
fi
if grep -Eqi 'addon_not_bundled|has no UBO addon' <<<"$logs"; then
  fail "browser launched without the bundled UBO addon (see docker logs)"
fi
log "no EACCES or missing-addon warnings in docker logs"

[ "$(docker inspect -f '{{.State.Running}}' "$CONTAINER")" = "true" ] || fail "container is not running at the end of the smoke test"
log "all smoke checks passed for $IMAGE"

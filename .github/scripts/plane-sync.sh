#!/usr/bin/env bash
# Sync GitHub issues and pull requests to a self-hosted Plane project (MIPI).
# Secrets are read from the environment and are never printed.
set -euo pipefail

# Plane Community Edition v1.5.x public API (canonical paths).
# Official docs: https://developers.plane.so/api-reference/issue/list-issues
# CE 1.5 still also serves the deprecated /issues/ aliases; this script uses
# /work-items/ only.

log() { printf '%s\n' "$*" >&2; }
die() { log "error: $*"; exit 1; }

require_env() {
  local name="$1"
  if [[ -z "${!name:-}" ]]; then
    die "missing required environment variable ${name}"
  fi
}

html_escape() {
  jq -nr --arg s "${1-}" '$s | @html'
}

# Convert a plain-text GitHub body plus issue URL into Plane description_html.
description_html_from_issue() {
  local body="${1-}"
  local url="${2-}"
  local body_html url_html
  body_html="$(html_escape "$body")"
  url_html="$(html_escape "$url")"
  body_html="${body_html//$'\r'/}"
  body_html="${body_html//$'\n'/<br>}"
  printf '<div><p>%s</p><p>GitHub issue: <a href="%s">%s</a></p></div>' \
    "$body_html" "$url_html" "$url_html"
}

# Print a short, secret-free snippet of an API body for error logs.
body_snippet() {
  local file="$1"
  if [[ -s "$file" ]]; then
    head -c 2000 "$file" >&2 || true
    printf '\n' >&2
  fi
}

# plane_request METHOD PATH [JSON_BODY] [ALLOW_STATUS]
# Uses curl --fail-with-body and never follows redirects (-L is not used).
# A 3xx from Cloudflare Access is treated as a hard failure.
plane_request() {
  local method="$1"
  local path="$2"
  local data="${3-}"
  local allow="${4-}"
  local url="${PLANE_BASE_URL}${path}"
  local body_file http_code curl_rc=0

  body_file="$(mktemp)"

  local -a args=(
    -sS
    --fail-with-body
    --max-redirs 0
    -o "$body_file"
    -w '%{http_code}'
    -X "$method"
    -H "Accept: application/json"
    -H "X-API-Key: ${PLANE_API_KEY}"
    -H "CF-Access-Client-Id: ${CF_ACCESS_CLIENT_ID}"
    -H "CF-Access-Client-Secret: ${CF_ACCESS_CLIENT_SECRET}"
  )
  if [[ -n "$data" ]]; then
    args+=(-H "Content-Type: application/json" --data-binary "$data")
  fi

  http_code="$(curl "${args[@]}" "$url")" || curl_rc=$?

  if [[ ! "$http_code" =~ ^[0-9]{3}$ ]]; then
    log "Plane API: curl failed for ${method} ${path} (exit ${curl_rc})"
    body_snippet "$body_file"
    rm -f "$body_file"
    return 1
  fi

  if [[ -n "$allow" && "$http_code" == "$allow" ]]; then
    cat "$body_file"
    rm -f "$body_file"
    return 0
  fi

  if (( http_code >= 300 && http_code < 400 )); then
    log "Plane API: HTTP ${http_code} redirect for ${method} ${path}."
    log "Redirects are not followed. Cloudflare Access is probably blocking this request; check CF_ACCESS_CLIENT_ID / CF_ACCESS_CLIENT_SECRET and the Service Auth policy."
    body_snippet "$body_file"
    rm -f "$body_file"
    return 1
  fi

  if (( http_code < 200 || http_code >= 300 )); then
    log "Plane API: HTTP ${http_code} for ${method} ${path}"
    body_snippet "$body_file"
    rm -f "$body_file"
    return 1
  fi

  cat "$body_file"
  rm -f "$body_file"
}

# Normalize a Plane list/detail JSON payload to a JSON array of objects.
as_items() {
  jq -c '
    if . == null or . == "" then []
    elif type == "array" then .
    elif type == "object" and has("results") then (.results // [])
    elif type == "object" and has("id") then [.]
    else []
    end
  '
}

# GET .../work-items/?external_id=&external_source=github
# Docs: List all work items query params include external_id and external_source.
# Also filter client-side in case an older build ignores the query.
find_work_item_by_external_id() {
  local external_id="$1"
  local encoded
  encoded="$(jq -nr --arg s "$external_id" '$s | @uri')"
  local path="/api/v1/workspaces/${PLANE_WORKSPACE_SLUG}/projects/${PLANE_PROJECT_ID}/work-items/?external_id=${encoded}&external_source=github&per_page=100"
  local raw items
  raw="$(plane_request GET "$path")"
  items="$(printf '%s' "$raw" | as_items)"
  jq -c --arg eid "$external_id" '
    [.[] | select((.external_id | tostring) == $eid and ((.external_source // "") == "github"))]
    | first // empty
  ' <<<"$items"
}

# GET /api/v1/workspaces/{slug}/work-items/{IDENTIFIER}-{seq}/
find_work_item_by_identifier() {
  local ident="$1"
  local path="/api/v1/workspaces/${PLANE_WORKSPACE_SLUG}/work-items/${ident}/"
  local raw
  raw="$(plane_request GET "$path" "" 404)" || return 1
  if [[ -z "$raw" || "$raw" == "null" ]]; then
    return 1
  fi
  if jq -e 'type == "object" and has("id")' <<<"$raw" >/dev/null 2>&1; then
    printf '%s' "$raw"
    return 0
  fi
  return 1
}

STATES_JSON="[]"

load_states() {
  local path="/api/v1/workspaces/${PLANE_WORKSPACE_SLUG}/projects/${PLANE_PROJECT_ID}/states/?per_page=100"
  local raw
  raw="$(plane_request GET "$path")"
  STATES_JSON="$(printf '%s' "$raw" | as_items)"
}

# Prefer a state named "Done" in group completed; otherwise the first completed state.
completed_state_id() {
  jq -r '
    ([.[] | select((.group // "") == "completed")] | sort_by(.sequence // 0)) as $c
    | ($c | map(select((.name // "" | ascii_downcase) == "done")) | first)
      // $c[0]
      // empty
    | .id // empty
  ' <<<"$STATES_JSON"
}

# Prefer Todo (group unstarted), then any unstarted, then Backlog (group backlog).
open_state_id() {
  jq -r '
    ([.[] | select((.group // "") == "unstarted")] | sort_by(.sequence // 0)) as $u
    | ([.[] | select((.group // "") == "backlog")] | sort_by(.sequence // 0)) as $b
    | ($u | map(select((.name // "" | ascii_downcase) | IN("todo", "to do", "to-do"))) | first)
      // $u[0]
      // ($b | map(select((.name // "" | ascii_downcase) == "backlog")) | first)
      // $b[0]
      // empty
    | .id // empty
  ' <<<"$STATES_JSON"
}

# In Review only when a started-group state is named "In Review". Otherwise empty.
in_review_state_id() {
  jq -r '
    ([.[] | select((.group // "") == "started")] | sort_by(.sequence // 0))
    | map(select((.name // "" | ascii_downcase) == "in review"))
    | first // empty
    | .id // empty
  ' <<<"$STATES_JSON"
}

work_item_identifier() {
  local item="$1"
  local seq
  seq="$(jq -r '.sequence_id // empty' <<<"$item")"
  if [[ -n "$seq" ]]; then
    printf '%s-%s' "$PLANE_PROJECT_IDENTIFIER" "$seq"
  fi
}

patch_work_item() {
  local item_id="$1"
  local payload="$2"
  local path="/api/v1/workspaces/${PLANE_WORKSPACE_SLUG}/projects/${PLANE_PROJECT_ID}/work-items/${item_id}/"
  plane_request PATCH "$path" "$payload" >/dev/null
}

set_work_item_state() {
  local item="$1"
  local state_id="$2"
  local label="$3"
  local item_id ident
  item_id="$(jq -r '.id' <<<"$item")"
  ident="$(work_item_identifier "$item")"
  if [[ -z "$state_id" ]]; then
    die "no Plane state found for ${label}"
  fi
  log "Moving ${ident:-$item_id} to ${label} (${state_id})"
  patch_work_item "$item_id" "$(jq -nc --arg s "$state_id" '{state: $s}')"
}

# POST comments with comment_html. Docs:
# https://developers.plane.so/api-reference/issue-comment/add-issue-comment
comment_on_work_item() {
  local item="$1"
  local html="$2"
  local external_id="${3-}"
  local item_id ident path payload
  item_id="$(jq -r '.id' <<<"$item")"
  ident="$(work_item_identifier "$item")"
  path="/api/v1/workspaces/${PLANE_WORKSPACE_SLUG}/projects/${PLANE_PROJECT_ID}/work-items/${item_id}/comments/"
  payload="$(jq -nc --arg html "$html" --arg eid "$external_id" '
    {comment_html: $html, external_source: "github"}
    + (if $eid != "" then {external_id: $eid} else {} end)
  ')"
  log "Commenting on ${ident:-$item_id}"
  if ! plane_request POST "$path" "$payload" >/dev/null; then
    log "warning: could not add comment on ${ident:-$item_id} (it may already exist)"
  fi
}

github_comment_on_issue() {
  local number="$1"
  local body="$2"
  if [[ -z "${GITHUB_TOKEN:-}" || -z "${GITHUB_REPOSITORY:-}" ]]; then
    log "warning: GITHUB_TOKEN or GITHUB_REPOSITORY unset; skipping GitHub comment"
    return 0
  fi
  local api="${GITHUB_API_URL:-https://api.github.com}"
  local url="${api}/repos/${GITHUB_REPOSITORY}/issues/${number}/comments"
  local body_file http_code curl_rc=0
  body_file="$(mktemp)"
  http_code="$(
    curl -sS --fail-with-body --max-redirs 0 \
      -o "$body_file" -w '%{http_code}' \
      -X POST \
      -H "Accept: application/vnd.github+json" \
      -H "Authorization: Bearer ${GITHUB_TOKEN}" \
      -H "X-GitHub-Api-Version: 2022-11-28" \
      -H "Content-Type: application/json" \
      --data-binary "$(jq -nc --arg b "$body" '{body: $b}')" \
      "$url"
  )" || curl_rc=$?
  if [[ ! "$http_code" =~ ^[0-9]{3}$ ]] || (( http_code < 200 || http_code >= 300 )); then
    log "GitHub API: failed to comment on issue #${number} (HTTP ${http_code:-unknown}, exit ${curl_rc})"
    body_snippet "$body_file"
    rm -f "$body_file"
    return 1
  fi
  rm -f "$body_file"
}

create_work_item_from_issue() {
  local title="$1"
  local body="$2"
  local url="$3"
  local external_id="$4"
  local desc payload path raw
  desc="$(description_html_from_issue "$body" "$url")"
  payload="$(jq -nc \
    --arg name "$title" \
    --arg html "$desc" \
    --arg eid "$external_id" \
    '{
      name: $name,
      description_html: $html,
      external_source: "github",
      external_id: $eid
    }')"
  path="/api/v1/workspaces/${PLANE_WORKSPACE_SLUG}/projects/${PLANE_PROJECT_ID}/work-items/"
  raw="$(plane_request POST "$path" "$payload")"
  printf '%s' "$raw"
}

# Unique MIPI sequence numbers from title, body, and branch (case-insensitive).
extract_mipi_seqs() {
  # Always exit 0; no matches just prints nothing.
  printf '%s\n' "$@" \
    | grep -oEi '(^|[^A-Za-z0-9])MIPI-[0-9]+' \
    | grep -oE '[0-9]+' \
    | sort -n \
    | uniq || true
}

handle_issue_event() {
  local action number title body url external_id existing ident seq item

  action="$(jq -r '.action // empty' "$GITHUB_EVENT_PATH")"
  # Issue events also fire for pull requests. Those are handled by pull_request.
  if jq -e '.issue.pull_request != null' "$GITHUB_EVENT_PATH" >/dev/null; then
    log "Ignoring issue event ${action} for a pull request"
    return 0
  fi

  number="$(jq -r '.issue.number // empty' "$GITHUB_EVENT_PATH")"
  title="$(jq -r '.issue.title // empty' "$GITHUB_EVENT_PATH")"
  body="$(jq -r '.issue.body // ""' "$GITHUB_EVENT_PATH")"
  url="$(jq -r '.issue.html_url // empty' "$GITHUB_EVENT_PATH")"
  [[ -n "$number" ]] || die "issue event is missing issue.number"
  external_id="$number"

  case "$action" in
    opened)
      existing="$(find_work_item_by_external_id "$external_id" || true)"
      if [[ -n "$existing" ]]; then
        ident="$(work_item_identifier "$existing")"
        log "Work item already exists for GitHub issue #${number} (${ident:-unknown}); skipping create"
        return 0
      fi
      log "Creating Plane work item for GitHub issue #${number}"
      item="$(create_work_item_from_issue "$title" "$body" "$url" "$external_id")"
      ident="$(work_item_identifier "$item")"
      if [[ -z "$ident" ]]; then
        seq="$(jq -r '.sequence_id // empty' <<<"$item")"
        die "Plane create response was missing sequence_id"
      fi
      log "Created ${ident}"
      github_comment_on_issue "$number" "Tracked in Plane as ${ident}"
      ;;
    edited)
      existing="$(find_work_item_by_external_id "$external_id" || true)"
      if [[ -z "$existing" ]]; then
        log "No Plane work item with external_id=${external_id}; skipping title update"
        return 0
      fi
      ident="$(work_item_identifier "$existing")"
      log "Updating title of ${ident:-unknown} from GitHub issue #${number}"
      patch_work_item "$(jq -r '.id' <<<"$existing")" \
        "$(jq -nc --arg n "$title" '{name: $n}')"
      ;;
    closed)
      existing="$(find_work_item_by_external_id "$external_id" || true)"
      if [[ -z "$existing" ]]; then
        log "No Plane work item with external_id=${external_id}; skipping close"
        return 0
      fi
      set_work_item_state "$existing" "$(completed_state_id)" "Done"
      ;;
    reopened)
      existing="$(find_work_item_by_external_id "$external_id" || true)"
      if [[ -z "$existing" ]]; then
        log "No Plane work item with external_id=${external_id}; skipping reopen"
        return 0
      fi
      set_work_item_state "$existing" "$(open_state_id)" "Todo/Backlog"
      ;;
    *)
      log "Ignoring issue action ${action}"
      ;;
  esac
}

handle_referenced_items() {
  local mode="$1"
  shift
  local seqs=()
  local seq ident item state_id pr_url pr_number comment_html external_id extracted

  extracted="$(extract_mipi_seqs "$@")"
  if [[ -z "$extracted" ]]; then
    log "No ${PLANE_PROJECT_IDENTIFIER}-<n> references found"
    return 0
  fi
  mapfile -t seqs <<<"$extracted"

  pr_url="$(jq -r '.pull_request.html_url // empty' "$GITHUB_EVENT_PATH")"
  pr_number="$(jq -r '.pull_request.number // empty' "$GITHUB_EVENT_PATH")"

  for seq in "${seqs[@]}"; do
    [[ -n "$seq" ]] || continue
    ident="${PLANE_PROJECT_IDENTIFIER}-${seq}"
    if ! item="$(find_work_item_by_identifier "$ident")"; then
      log "warning: ${ident} not found; skipping"
      continue
    fi
    case "$mode" in
      merge)
        set_work_item_state "$item" "$(completed_state_id)" "Done"
        comment_html="$(
          jq -nr --arg url "$pr_url" --arg n "$pr_number" --arg repo "${GITHUB_REPOSITORY:-}" '
            "<p>Merged in <a href=\"\($url)\">\($repo | @html)#\($n | @html)</a>.</p>"
          '
        )"
        external_id="github-pr-${pr_number}"
        comment_on_work_item "$item" "$comment_html" "$external_id"
        ;;
      review)
        state_id="$(in_review_state_id)"
        if [[ -z "$state_id" ]]; then
          log "No 'In Review' state (group started) in this project; leaving ${ident} unchanged"
          continue
        fi
        set_work_item_state "$item" "$state_id" "In Review"
        ;;
    esac
  done
}

handle_pull_request_event() {
  local action merged title body branch
  action="$(jq -r '.action // empty' "$GITHUB_EVENT_PATH")"
  title="$(jq -r '.pull_request.title // ""' "$GITHUB_EVENT_PATH")"
  body="$(jq -r '.pull_request.body // ""' "$GITHUB_EVENT_PATH")"
  branch="$(jq -r '.pull_request.head.ref // ""' "$GITHUB_EVENT_PATH")"
  merged="$(jq -r '.pull_request.merged // false' "$GITHUB_EVENT_PATH")"

  case "$action" in
    opened)
      log "Pull request opened; looking for ${PLANE_PROJECT_IDENTIFIER}-<n> references"
      handle_referenced_items review "$title" "$body" "$branch"
      ;;
    closed)
      if [[ "$merged" == "true" ]]; then
        log "Pull request merged; moving referenced work items to Done"
        handle_referenced_items merge "$title" "$body" "$branch"
      else
        log "Pull request closed without merge; nothing to do"
      fi
      ;;
    *)
      log "Ignoring pull_request action ${action}"
      ;;
  esac
}

main() {
  require_env PLANE_API_KEY
  require_env CF_ACCESS_CLIENT_ID
  require_env CF_ACCESS_CLIENT_SECRET
  require_env PLANE_WORKSPACE_SLUG
  require_env PLANE_PROJECT_ID
  require_env GITHUB_EVENT_PATH

  if [[ ! -f "$GITHUB_EVENT_PATH" ]]; then
    die "GITHUB_EVENT_PATH is not a file: ${GITHUB_EVENT_PATH}"
  fi

  PLANE_BASE_URL="${PLANE_BASE_URL:-https://plane.nuttydev.space}"
  PLANE_BASE_URL="${PLANE_BASE_URL%/}"
  PLANE_PROJECT_IDENTIFIER="${PLANE_PROJECT_IDENTIFIER:-MIPI}"

  local event_name
  event_name="${GITHUB_EVENT_NAME:-}"
  if [[ -z "$event_name" ]]; then
    # Fall back to inferring from the payload when run locally.
    if jq -e 'has("issue") and (has("pull_request") | not)' "$GITHUB_EVENT_PATH" >/dev/null; then
      event_name="issues"
    elif jq -e 'has("pull_request")' "$GITHUB_EVENT_PATH" >/dev/null; then
      event_name="pull_request"
    else
      die "GITHUB_EVENT_NAME is unset and the payload is not an issue or pull_request event"
    fi
  fi

  case "$event_name" in
    issues)
      load_states
      handle_issue_event
      ;;
    pull_request)
      load_states
      handle_pull_request_event
      ;;
    *)
      die "unsupported GITHUB_EVENT_NAME: ${event_name}"
      ;;
  esac
}

main "$@"

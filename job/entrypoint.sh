#!/usr/bin/env bash
# Runs the investigation Job in three steps, each its own container of one Pod sharing /work:
#   prepare  has the GitHub token: clones the repo, renders the prompt
#   agent    has NO GitHub token: runs the model, which only edits files under /work
#   publish  has the GitHub token: pushes the fix and the report, opens the draft PR
# The agent can run any command, so it must share neither a container (/proc/<pid>/environ) nor a git
# directory (.git/config, hooks) with the token. publish treats everything in /work as untrusted data.
set -euo pipefail

STEP="${1:-all}"
JOB_DIR="$(cd "$(dirname "$0")" && pwd)"
WORK="${WORK_DIR:-/work}"
TRUSTED="${TRUSTED_DIR:-/trusted}"   # prepare -> publish only; not mounted in the agent container
REPO="${TARGET_REPO:-xpadev-net/infra}"
REPO_URL="https://github.com/${REPO}.git"
BASE="${TARGET_BASE_BRANCH:-master}"
MODEL="${OPENCODE_MODEL:-opencode-go/deepseek-v4.1-flash}"
REPORT_BRANCH="${REPORT_BRANCH:-$BASE}"      # reports are committed straight to the base branch
REPORT_FALLBACK_BRANCH="${REPORT_FALLBACK_BRANCH:-alert-reports}"   # orphan branch if the base branch rejects the push

# git reads the token from the environment on demand, so it is never written to .git/config or argv.
use_github_token() {
  : "${GITHUB_TOKEN:?}"
  export GIT_TERMINAL_PROMPT=0 GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=credential.https://github.com.helper
  export GIT_CONFIG_VALUE_0='!f() { [ "$1" = get ] && printf "username=x-access-token\npassword=%s\n" "$GITHUB_TOKEN"; }; f'
}

github_api() { # path, extra curl args...
  local path="$1"; shift
  curl -fsS --connect-timeout 5 --max-time 20 -H "Authorization: Bearer ${GITHUB_TOKEN}" -H 'Accept: application/vnd.github+json' \
    "$@" "https://api.github.com/repos/${REPO}/${path}"
}

prepare() {
  : "${ALERT_JSON:?}"
  use_github_token
  mkdir -p "$WORK"
  git clone --depth 50 --branch "$BASE" "$REPO_URL" "$WORK/repo"
  git -C "$WORK/repo" rev-parse HEAD > "$TRUSTED/base-sha"

  # Open alert-agent PRs (head claude/alert-*): shown to the agent, which decides whether its fix duplicates one.
  local prs txt="" n files prompt
  prs="$(github_api "pulls?state=open&per_page=100" 2>/dev/null \
    | jq -c '[.[] | select(.head.ref | startswith("claude/alert-")) | {number, title, url: .html_url}]' 2>/dev/null || echo '[]')"
  : "${prs:=[]}"
  for n in $(jq -r '.[].number' <<<"$prs"); do
    files="$(github_api "pulls/${n}/files?per_page=100" 2>/dev/null | jq -r '[.[].filename] | join(", ")' 2>/dev/null || true)"
    txt+="- #${n} $(jq -r --argjson n "$n" '.[]|select(.number==$n)|.title' <<<"$prs") (files: ${files})"$'\n'
  done
  : "${txt:=(なし)}"
  echo "open alert-agent PRs: ${txt}"

  prompt="$(sed "s|__ALERT_JSON__|$(jq -c . <<<"$ALERT_JSON" | sed 's/[&|\\]/\\&/g')|" "$JOB_DIR/prompt.md")"
  printf '%s' "${prompt//__OPEN_PRS__/"$txt"}" > "$WORK/prompt.txt"

  if grep -rqF -- "$GITHUB_TOKEN" "$WORK"; then echo "GitHub token found in $WORK; aborting" >&2; exit 1; fi
}

agent() {
  [ -z "${GITHUB_TOKEN:-}" ] || { echo "GITHUB_TOKEN must not reach the agent" >&2; exit 1; }
  # OpenCode credentials: exchange the projected ServiceAccount token (OIDC) unless a static key is given.
  if [ -z "${OPENCODE_API_KEY:-}" ]; then
    : "${OPENCODE_CLIENT_ID:?OPENCODE_CLIENT_ID or OPENCODE_API_KEY required}"
    local ex="" i
    for i in 1 2 3 4 5; do
      ex="$(curl -sS --fail-with-body --connect-timeout 5 --max-time 20 https://opencode.ai/console/auth/oauth/token \
        -d grant_type=urn:ietf:params:oauth:grant-type:token-exchange \
        -d subject_token_type=urn:ietf:params:oauth:token-type:jwt \
        -d client_id="$OPENCODE_CLIENT_ID" \
        --data-urlencode subject_token@/var/run/secrets/opencode/token)" && break
      echo "token exchange attempt $i failed: $ex" >&2; ex=""; sleep $((i * 5))
    done
    [ -n "$ex" ] || { echo "token exchange failed after retries" >&2; exit 1; }
    OPENCODE_API_KEY="$(jq -er .access_token <<<"$ex")"
    echo "opencode token exchanged (expires_in=$(jq -r .expires_in <<<"$ex"))"
  fi
  mkdir -p "$HOME/.local/share/opencode"
  jq -n --arg k "$OPENCODE_API_KEY" '{"opencode-go": {type: "api", key: $k}}' > "$HOME/.local/share/opencode/auth.json"

  # Preflight: does the (exchanged) token work on the Go endpoint, and is the model listed?
  local model_id="${MODEL#opencode-go/}" http rc
  http="$(curl -sS --connect-timeout 5 --max-time 15 -o "$WORK/models.json" -w '%{http_code}' -H "Authorization: Bearer ${OPENCODE_API_KEY}" https://opencode.ai/inference/go/v1/models || true)"
  echo "preflight: GET /inference/go/v1/models -> HTTP ${http}; model '${model_id}' listed: $(jq -r --arg m "$model_id" '[.data[]?.id] | index($m) != null' "$WORK/models.json" 2>/dev/null || echo unknown)"
  echo "available models: $(jq -r '[.data[]?.id] | join(", ")' "$WORK/models.json" 2>/dev/null | head -c 600)"
  export OPENCODE_CONFIG_CONTENT="$(jq -n --arg m "$MODEL" '{"$schema":"https://opencode.ai/config.json", model:$m, autoupdate:false, share:"disabled", permission:{edit:"allow", bash:"allow", external_directory:{"/work/*":"allow"}, webfetch:"deny"}}')"

  cd "$WORK/repo"
  set +e
  env -u OPENCODE_API_KEY -u OPENCODE_CLIENT_ID -u ALERT_JSON \
    timeout 1200 opencode run --print-logs --log-level "${OPENCODE_LOG_LEVEL:-INFO}" --model "$MODEL" "$(cat "$WORK/prompt.txt")" 2>&1
  rc=$?
  set -e
  echo "agent exit code: $rc"
  echo "$rc" > "$WORK/agent-rc" # exit 0 regardless, so that publish still reports a crash or timeout
}

# Publish the full report as a file committed directly to the base branch (no PR, no size limit).
# The commit message carries [skip ci]; the infra workflows are also path-filtered, so reports/ triggers nothing.
# Prints the report URL on stdout. Never fails the Job.
publish_report() {
  local file="$1" day time path dir
  day="$(date -u +%F)"; time="$(date -u +%H%M%S)"
  path="reports/${day}/${time}-$(tr -c "A-Za-z0-9._-" "-" <<<"${ALERTNAME}" | sed "s/--*/-/g;s/^-//;s/-$//")-${JOB_NAME}.md"
  dir="$(mktemp -d)"
  (
    set -e; cd "$dir"
    git init -q; git config user.name "alert-agent"; git config user.email "alert-agent@users.noreply.github.com"
    git remote add origin "$REPO_URL"
    for br in "$REPORT_BRANCH" "$REPORT_FALLBACK_BRANCH"; do
      for i in 1 2 3; do
        if git fetch -q --depth=1 origin "$br" 2>/dev/null; then git checkout -q -B "$br" FETCH_HEAD; else git checkout -q --orphan "$br"; git rm -rfq . 2>/dev/null || true; fi
        mkdir -p "$(dirname "$path")"; cp "$file" "$path"
        git add -A && git commit -q -m "report: ${ALERTNAME} (${JOB_NAME}) [skip ci]"
        if git push -q origin "$br"; then echo "$br" > "$dir.branch"; break 2; fi
        sleep 2
      done
    done
    [ -f "$dir.branch" ]
  ) >&2 || { echo ""; return 0; }
  echo "https://github.com/${REPO}/blob/$(cat "$dir.branch")/${path}"
}

finish() { # $1 = JSON for the controller (read from the termination message)
  printf '%s' "$1" | head -c 3500 >"${TERMINATION_LOG:-/dev/termination-log}" || true
}

# Copies one agent output into $IN. Never follows a symlink: it could point at /proc/self/environ.
take() {
  [ -f "$WORK/$1" ] && [ ! -L "$WORK/$1" ] || return 0
  head -c 500000 "$WORK/$1" > "$IN/$1"
  if [ "$(wc -c < "$WORK/$1")" -gt 500000 ]; then printf '\n\n(truncated at 500000 bytes)\n' >> "$IN/$1"; fi
}

publish() {
  : "${ALERT_JSON:?}" "${JOB_NAME:?}"
  use_github_token
  ALERTNAME="$(jq -r '.alertname' <<<"$ALERT_JSON")"
  local branch="claude/alert-${JOB_NAME}" f rc base_sha verdict pr_url="" title body pr_json clone report report_url summary
  IN="$(mktemp -d)"
  for f in report.md pr.md verdict.json agent-rc; do take "$f"; done
  rc="$(cat "$IN/agent-rc" 2>/dev/null || true)"
  [[ "$rc" =~ ^[0-9]+$ ]] || rc=1
  base_sha="$(cat "$TRUSTED/base-sha")"

  # The agent's verdict; null when missing or malformed, which the controller escalates.
  verdict="$(jq -ce 'if (.escalate | type) == "boolean" and (.reason | type) == "string"
    then {escalate, reason: .reason[0:250], action: ((.action // "") | tostring)[0:250]} else error("malformed") end' "$IN/verdict.json" 2>/dev/null)" || verdict=null
  # A crashed or timed-out agent may have left a stale verdict behind.
  [ -n "$verdict" ] && [ "$rc" = 0 ] || verdict=null

  # Take only the files from the agent's checkout, into a fresh clone. Running git in the agent's own
  # checkout would execute whatever it left in .git (hooks, fsmonitor, filters).
  [ -d "$WORK/repo" ] && [ ! -L "$WORK/repo" ] || { echo "bad working tree" >&2; exit 1; }
  clone="$IN/clone"
  git clone -q --depth 50 --branch "$BASE" "$REPO_URL" "$clone"
  cd "$clone"
  git cat-file -e "$base_sha" 2>/dev/null || git fetch -q --depth 1 origin "$base_sha"
  git config user.name "alert-agent"
  git config user.email "alert-agent@users.noreply.github.com"
  git checkout -q -b "$branch" "$base_sha"
  find . -mindepth 1 -maxdepth 1 ! -name .git -exec rm -rf {} +
  tar -C "$WORK/repo" --exclude=.git -cf - . | tar -xf -

  if [ -n "$(git status --porcelain)" ]; then
    title="$(head -n1 "$IN/pr.md" 2>/dev/null | sed 's/^# *//' || true)"; : "${title:=Fix: ${ALERTNAME}}"
    body="$(tail -n +2 "$IN/pr.md" 2>/dev/null || echo 'See alert-agent investigation.')"
    body+=$'\n\n---\n'"Triggered by Grafana alert \`${ALERTNAME}\` (job \`${JOB_NAME}\`). Auto-generated; review carefully. Never auto-merged."
    git add -A && git commit -q -m "${title}"
    git push -q origin "$branch"
    pr_json="$(jq -n --arg t "[alert-agent] $title" --arg b "$body" --arg h "$branch" --arg base "$BASE" '{title:$t, body:$b, head:$h, base:$base, draft:true}' \
      | github_api pulls -d @-)" || { echo "PR creation failed" >&2; pr_json="{}"; }
    pr_url="$(jq -r '.html_url // empty' <<<"$pr_json")"
    # A fix that never became a PR would otherwise go unnoticed.
    [ -n "$pr_url" ] || verdict="$(jq -nc --arg b "$branch" '{escalate: true, reason: "修正PRの作成に失敗しました", action: "ブランチ \($b) からPRを作成する"}')"
  fi

  # Full report: the agent's report.md, else the PR description, else a stub.
  report="$IN/final-report.md"
  {
    echo "# ${ALERTNAME} (${JOB_NAME})"; echo
    echo "- time: $(date -u +%FT%TZ)  agent exit: ${rc}"
    [ -z "$pr_url" ] || echo "- draft PR: ${pr_url}"
    jq -r 'if . == null then "- verdict: (none)" else "- escalate: \(.escalate) — \(.reason)" end' <<<"$verdict"
    echo
    if [ -s "$IN/report.md" ]; then cat "$IN/report.md"
    elif [ -s "$IN/pr.md" ]; then cat "$IN/pr.md"
    else echo "(no conclusion; see agent log)"; fi
    echo; echo "## Alert"; echo '```json'; jq . <<<"$ALERT_JSON"; echo '```'
  } > "$report"
  report_url="$(publish_report "$report")"
  summary="$( { grep -v '^[#`-]' "$IN/report.md" 2>/dev/null | grep -v '^[[:space:]]*$' | head -n3 | tr '\n' ' ' | cut -c1-300; } 2>/dev/null || true )"
  finish "$(jq -nc --arg r "$report_url" --arg p "$pr_url" --arg s "$summary" --arg rc "$rc" --argjson v "$verdict" '{reportUrl:$r, prUrl:$p, summary:$s, agentExit:$rc, verdict:$v}')"
  echo "report: ${report_url:-<publish failed>} pr: ${pr_url:-none}"
}

case "$STEP" in
  prepare|agent|publish) "$STEP" ;;
  # Controllers older than the three-container Job pass no step. That gives no isolation; remove once rolled out.
  all) TRUSTED_DIR="$(mktemp -d)"; export TRUSTED_DIR
    "$0" prepare; env -u GITHUB_TOKEN "$0" agent; "$0" publish ;;
  *) echo "unknown step: $STEP" >&2; exit 2 ;;
esac

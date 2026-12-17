#!/usr/bin/env bash
# Runs inside the investigation Job. The agent only edits the working tree;
# this wrapper (not the model) holds the GitHub token and does push + PR.
set -euo pipefail

: "${GITHUB_TOKEN:?}" "${ALERT_JSON:?}" "${JOB_NAME:?}"
REPO="${TARGET_REPO:-xpadev-net/infra}"
BASE="${TARGET_BASE_BRANCH:-master}"
MODEL="${OPENCODE_MODEL:-opencode-go/deepseek-v4.1-flash}"
ALERTNAME="$(jq -r '.alertname' <<<"$ALERT_JSON")"
BRANCH="claude/alert-${JOB_NAME}"

REPORT_BRANCH="${REPORT_BRANCH:-$BASE}"      # reports are committed straight to the base branch
REPORT_FALLBACK_BRANCH="${REPORT_FALLBACK_BRANCH:-alert-reports}"   # orphan branch if the base branch rejects the push

# Publish the full report as a file committed directly to the base branch (no PR, no size limit).
# The commit message carries [skip ci]; the infra workflows are also path-filtered, so reports/ triggers nothing.
# Prints the report URL on stdout. Never fails the Job.
publish_report() {
  local file="$1" day path dir
  day="$(date -u +%F)"; path="reports/${day}/$(tr -c "A-Za-z0-9._-" "-" <<<"${ALERTNAME}" | sed "s/--*/-/g;s/^-//;s/-$//")-${JOB_NAME}.md"
  dir="$(mktemp -d)"
  (
    set -e; cd "$dir"
    git init -q; git config user.name "alert-agent"; git config user.email "alert-agent@users.noreply.github.com"
    git remote add origin "https://x-access-token:${GITHUB_TOKEN}@github.com/${REPO}.git"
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
  printf '%s' "$1" | head -c 3500 >/dev/termination-log || true
}

# OpenCode credentials: exchange the projected ServiceAccount token (OIDC) unless a static key is given.
if [ -z "${OPENCODE_API_KEY:-}" ]; then
  : "${OPENCODE_CLIENT_ID:?OPENCODE_CLIENT_ID or OPENCODE_API_KEY required}"
  EX=""
  for i in 1 2 3 4 5; do
    EX="$(curl -sS --fail-with-body --connect-timeout 5 --max-time 20 https://opencode.ai/console/auth/oauth/token \
      -d grant_type=urn:ietf:params:oauth:grant-type:token-exchange \
      -d subject_token_type=urn:ietf:params:oauth:token-type:jwt \
      -d client_id="$OPENCODE_CLIENT_ID" \
      --data-urlencode subject_token@/var/run/secrets/opencode/token)" && break
    echo "token exchange attempt $i failed: $EX" >&2; EX=""; sleep $((i * 5))
  done
  [ -n "$EX" ] || { echo "token exchange failed after retries" >&2; exit 1; }
  OPENCODE_API_KEY="$(jq -er .access_token <<<"$EX")"
  echo "opencode token exchanged (expires_in=$(jq -r .expires_in <<<"$EX"))"
fi
mkdir -p /work "$HOME/.local/share/opencode"
git clone --depth 50 "https://x-access-token:${GITHUB_TOKEN}@github.com/${REPO}.git" /work/repo
cd /work/repo
git config user.name "alert-agent"
git config user.email "alert-agent@users.noreply.github.com"
git checkout -b "$BRANCH" "origin/${BASE}"

jq -n --arg k "$OPENCODE_API_KEY" '{"opencode-go": {type: "api", key: $k}}' > "$HOME/.local/share/opencode/auth.json"
# Preflight: does the (exchanged) token work on the Go endpoint, and is the model listed?
MODEL_ID="${MODEL#opencode-go/}"
MODELS_HTTP="$(curl -sS --connect-timeout 5 --max-time 15 -o /work/models.json -w '%{http_code}' -H "Authorization: Bearer ${OPENCODE_API_KEY}" https://opencode.ai/inference/go/v1/models || true)"
echo "preflight: GET /inference/go/v1/models -> HTTP ${MODELS_HTTP}; model '${MODEL_ID}' listed: $(jq -r --arg m "$MODEL_ID" '[.data[]?.id] | index($m) != null' /work/models.json 2>/dev/null || echo unknown)"
echo "available models: $(jq -r '[.data[]?.id] | join(", ")' /work/models.json 2>/dev/null | head -c 600)"
export OPENCODE_CONFIG_CONTENT="$(jq -n --arg m "$MODEL" '{"$schema":"https://opencode.ai/config.json", model:$m, autoupdate:false, share:"disabled", permission:{edit:"allow", bash:"allow", external_directory:{"/work/*":"allow"}, webfetch:"deny"}}')"

# Open alert-agent PRs (head claude/alert-*): shown to the agent and used for the duplicate guard below.
OPEN_PRS_JSON="$(curl -fsS --connect-timeout 5 --max-time 20 -H "Authorization: Bearer ${GITHUB_TOKEN}" -H 'Accept: application/vnd.github+json' \
  "https://api.github.com/repos/${REPO}/pulls?state=open&per_page=100" 2>/dev/null \
  | jq -c '[.[] | select(.head.ref | startswith("claude/alert-")) | {number, title, url: .html_url}]' 2>/dev/null || echo '[]')"
: "${OPEN_PRS_JSON:=[]}"
OPEN_PRS_TXT=""
for n in $(jq -r '.[].number' <<<"$OPEN_PRS_JSON"); do
  files="$(curl -fsS --connect-timeout 5 --max-time 20 -H "Authorization: Bearer ${GITHUB_TOKEN}" -H 'Accept: application/vnd.github+json' \
    "https://api.github.com/repos/${REPO}/pulls/${n}/files?per_page=100" 2>/dev/null | jq -r '[.[].filename] | join(", ")' 2>/dev/null || true)"
  echo "$files" | tr ',' '\n' | sed 's/^ *//' > "/work/pr-files-${n}.txt"
  OPEN_PRS_TXT+="- #${n} $(jq -r --argjson n "$n" '.[]|select(.number==$n)|.title' <<<"$OPEN_PRS_JSON") (files: ${files})"$'\n'
done
: "${OPEN_PRS_TXT:=(なし)}"
echo "open alert-agent PRs: ${OPEN_PRS_TXT}"

PROMPT="$(sed "s|__ALERT_JSON__|$(jq -c . <<<"$ALERT_JSON" | sed 's/[&|\\]/\\&/g')|" /job/prompt.md)"
PROMPT="${PROMPT//__OPEN_PRS__/$OPEN_PRS_TXT}"

# Strip every secret from the agent's environment.
set +e
env -u GITHUB_TOKEN -u OPENCODE_API_KEY -u OPENCODE_CLIENT_ID -u DISCORD_WEBHOOK_URL -u ALERT_JSON \
  timeout 1200 opencode run --print-logs --log-level "${OPENCODE_LOG_LEVEL:-INFO}" --model "$MODEL" "$PROMPT" 2>&1 | tee /work/agent.log
AGENT_RC=${PIPESTATUS[0]}
set -e
echo "agent exit code: $AGENT_RC"

PR_URL=""; DUP_PR=""
if [ -n "$(git status --porcelain)" ]; then
  # Duplicate guard: an open alert-agent PR that already touches one of the changed files wins.
  git status --porcelain | awk '{print $NF}' | sort -u > /work/changed-files.txt
  for n in $(jq -r '.[].number' <<<"$OPEN_PRS_JSON"); do
    if [ -s "/work/pr-files-${n}.txt" ] && grep -qxFf /work/changed-files.txt "/work/pr-files-${n}.txt"; then DUP_PR="$(jq -r --argjson n "$n" '.[]|select(.number==$n)|.url' <<<"$OPEN_PRS_JSON")"; break; fi
  done
  if [ -n "$DUP_PR" ]; then
    echo "duplicate of open PR ${DUP_PR}; not opening a new PR"
    git diff > /work/proposed.diff || true
    git checkout -q -- . ; git clean -fdq
  fi
fi
if [ -n "$(git status --porcelain)" ]; then
  TITLE="$(head -n1 /work/pr.md 2>/dev/null | sed 's/^# *//')"; : "${TITLE:=Fix: ${ALERTNAME}}"
  BODY="$(tail -n +2 /work/pr.md 2>/dev/null || echo 'See alert-agent investigation.')"
  git add -A && git commit -q -m "${TITLE}"
  git push -q origin "$BRANCH"
  PR_JSON="$(jq -n --arg t "[alert-agent] $TITLE" --arg b "$BODY

---
Triggered by Grafana alert \`${ALERTNAME}\` (job \`${JOB_NAME}\`). Auto-generated; review carefully. Never auto-merged." --arg h "$BRANCH" --arg base "$BASE" '{title:$t, body:$b, head:$h, base:$base, draft:true}' \
    | curl -fsS -H "Authorization: Bearer ${GITHUB_TOKEN}" -H 'Accept: application/vnd.github+json' -d @- "https://api.github.com/repos/${REPO}/pulls")" || { echo "PR creation failed" >&2; PR_JSON="{}"; }
  PR_URL="$(jq -r '.html_url // empty' <<<"$PR_JSON")"
fi

# Full report: the agent's report.md, else the PR description, else a stub.
REPORT=/work/final-report.md
{
  echo "# ${ALERTNAME} (${JOB_NAME})"; echo
  echo "- time: $(date -u +%FT%TZ)  agent exit: ${AGENT_RC}"
  [ -n "$PR_URL" ] && echo "- draft PR: ${PR_URL}"
  [ -n "$DUP_PR" ] && echo "- duplicate of existing open PR: ${DUP_PR} (no new PR opened)"
  echo
  if [ -s /work/report.md ]; then cat /work/report.md
  elif [ -s /work/pr.md ]; then cat /work/pr.md
  else echo "(no conclusion; see agent log)"; fi
  if [ -s /work/proposed.diff ]; then echo; echo "## Proposed diff (not opened as a PR)"; echo '```diff'; cat /work/proposed.diff; echo '```'; fi
  echo; echo "## Alert"; echo '```json'; jq . <<<"$ALERT_JSON"; echo '```'
} > "$REPORT"
REPORT_URL="$(publish_report "$REPORT")"
SUMMARY="$( { grep -v '^[#`-]' /work/report.md 2>/dev/null | grep -v '^[[:space:]]*$' | head -n3 | tr '\n' ' ' | cut -c1-300; } 2>/dev/null || true )"
finish "$(jq -nc --arg r "$REPORT_URL" --arg p "$PR_URL" --arg s "$SUMMARY" --arg rc "$AGENT_RC" '{reportUrl:$r, prUrl:$p, summary:$s, agentExit:$rc}')"
echo "report: ${REPORT_URL:-<publish failed>} pr: ${PR_URL:-none}"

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

post_discord() {
  [ -n "${DISCORD_WEBHOOK_URL:-}" ] || return 0
  jq -n --arg c "$1" '{content: ($c[0:1900])}' | curl -fsS -H 'Content-Type: application/json' -d @- "$DISCORD_WEBHOOK_URL" >/dev/null || true
}

# OpenCode credentials: exchange the projected ServiceAccount token (OIDC) unless a static key is given.
if [ -z "${OPENCODE_API_KEY:-}" ]; then
  : "${OPENCODE_CLIENT_ID:?OPENCODE_CLIENT_ID or OPENCODE_API_KEY required}"
  EX="$(curl -sS --fail-with-body https://opencode.ai/console/auth/oauth/token \
    -d grant_type=urn:ietf:params:oauth:grant-type:token-exchange \
    -d subject_token_type=urn:ietf:params:oauth:token-type:jwt \
    -d client_id="$OPENCODE_CLIENT_ID" \
    --data-urlencode subject_token@/var/run/secrets/opencode/token)" || { echo "token exchange failed: $EX" >&2; exit 1; }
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

PROMPT="$(sed "s|__ALERT_JSON__|$(jq -c . <<<"$ALERT_JSON" | sed 's/[&|\\]/\\&/g')|" /job/prompt.md)"

# Strip every secret from the agent's environment.
set +e
env -u GITHUB_TOKEN -u OPENCODE_API_KEY -u OPENCODE_CLIENT_ID -u DISCORD_WEBHOOK_URL -u ALERT_JSON \
  timeout 1200 opencode run --print-logs --log-level "${OPENCODE_LOG_LEVEL:-INFO}" --model "$MODEL" "$PROMPT" 2>&1 | tee /work/agent.log
AGENT_RC=${PIPESTATUS[0]}
set -e
echo "agent exit code: $AGENT_RC"

if [ -n "$(git status --porcelain)" ]; then
  TITLE="$(head -n1 /work/pr.md 2>/dev/null | sed 's/^# *//')"; : "${TITLE:=Fix: ${ALERTNAME}}"
  BODY="$(tail -n +2 /work/pr.md 2>/dev/null || echo 'See alert-agent investigation.')"
  git add -A && git commit -q -m "${TITLE}"
  git push -q origin "$BRANCH"
  PR_JSON="$(jq -n --arg t "[alert-agent] $TITLE" --arg b "$BODY

---
Triggered by Grafana alert \`${ALERTNAME}\` (job \`${JOB_NAME}\`). Auto-generated; review carefully. Never auto-merged." --arg h "$BRANCH" --arg base "$BASE" '{title:$t, body:$b, head:$h, base:$base, draft:true}' \
    | curl -fsS -H "Authorization: Bearer ${GITHUB_TOKEN}" -H 'Accept: application/vnd.github+json' -d @- "https://api.github.com/repos/${REPO}/pulls")"
  post_discord "🛠️ alert-agent: 修正PRを作成しました (${ALERTNAME}): $(jq -r .html_url <<<"$PR_JSON")"
elif [ -s /work/report.md ]; then
  post_discord "📝 alert-agent: 調査結果 (${ALERTNAME})
$(head -c 1500 /work/report.md)"
else
  post_discord "⚠️ alert-agent: ${ALERTNAME} の調査は結論なしで終了しました (exit ${AGENT_RC}, job ${JOB_NAME})"
fi

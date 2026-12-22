// Discord notifications. Used by the controller only: the webhook URL must never reach
// the worker namespace. The agent can read Pod logs cluster-wide, so errors are logged
// without their message (fetch errors can embed the URL).
import { log } from "./k8s.mjs";

const RETRY_MS = 60_000;

// "everyone", "user:<id>" or "role:<id>"; anything else means no mention.
export function parseMention(s) {
  if ((s || "").trim() === "everyone") return { text: "@everyone", allowed: { parse: ["everyone"] } };
  const m = /^(user|role):(\d+)$/.exec((s || "").trim());
  if (!m) return { text: "", allowed: { parse: [] } };
  return m[1] === "user"
    ? { text: `<@${m[2]}>`, allowed: { parse: [], users: [m[2]] } }
    : { text: `<@&${m[2]}>`, allowed: { parse: [], roles: [m[2]] } };
}

function target(cr) {
  try {
    const l = JSON.parse(cr.spec.alertJson).labels || {};
    return [l.namespace, l.job_name || l.persistentvolumeclaim || l.pod].filter(Boolean).join("/");
  } catch { return ""; }
}
const title = (cr) => { const t = target(cr); return `**${cr.spec.alertname}**${t ? ` \`${t}\`` : ""}`; };

export function resultMessage(cr, mention) {
  const s = cr.status;
  const escalate = s.verdict === "escalate";
  return [
    escalate ? `🚨 **要対応** ${mention.text}`.trim() : "🛠️ **修正PRのレビュー待ち**",
    title(cr),
    s.verdictReason && `理由: ${s.verdictReason}`,
    s.verdictAction && `対応: ${s.verdictAction}`,
    s.prUrl && `PR: ${s.prUrl}`,
    s.reportUrl && `レポート: ${s.reportUrl}`,
    `調査: \`${cr.metadata.name}\``,
  ].filter(Boolean).join("\n");
}

export function queueMessage(crs, mention) {
  // Bounded lines, so the "ほかN件" line always survives the content limit in send().
  const shown = crs.slice(0, 10).map((c) => `- ${title(c).slice(0, 120)} (${(c.status?.message || "waiting").slice(0, 40)})`);
  if (crs.length > shown.length) shown.push(`- ほか${crs.length - shown.length}件`);
  return [`⏳ **調査が開始できていません** ${mention.text}`.trim(), ...shown].join("\n");
}

export function createNotifier({ url, mention }) {
  let retryAt = 0;
  if (!url) log("discord disabled: no webhook url");
  // Resolves to true once Discord accepted the message; never throws.
  // Pings only when `ping` is set, whatever the content says.
  return async function send(content, { ping = false } = {}) {
    if (!url || Date.now() < retryAt) return false;
    try {
      // Without wait=true Discord may answer 2xx for a message it never stored.
      const u = new URL(url);
      u.searchParams.set("wait", "true");
      const res = await fetch(u, {
        method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(10_000),
        // Text comes from an LLM that reads untrusted logs: only the configured mention may ping. flags 4 = no link previews.
        body: JSON.stringify({ content: content.slice(0, 1900).toWellFormed(), allowed_mentions: ping ? mention.allowed : { parse: [] }, flags: 4 }),
      });
      if (res.ok) return true;
      log("discord failed", { status: res.status });
    } catch (e) { log("discord failed", { err: e?.name || "error" }); }
    retryAt = Date.now() + RETRY_MS;
    return false;
  };
}

// Grafana webhook -> Kubernetes Job dispatcher. Zero dependencies (Node >= 20).
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import { k8s, log, CR_PATH, GROUP, VERSION } from "../lib/k8s.mjs";

const env = (k, d) => process.env[k] ?? d;
const PORT = Number(env("PORT", "8080"));
const NAMESPACE = env("NAMESPACE", "alert-agent"); // where AlertInvestigation CRs live
const SHARED_SECRET = env("WEBHOOK_SECRET", "");
const ALLOWED_ALERTS = env("ALLOWED_ALERTS", "Kubernetes Job failed").split(",").map((s) => s.trim()).filter(Boolean);
const COOLDOWN_S = Number(env("COOLDOWN_SECONDS", "21600"));
const MAX_CONCURRENT = Number(env("MAX_CONCURRENT", "1"));
const MAX_PER_DAY = Number(env("MAX_PER_DAY", "10"));
const USAGE_MAX_PERCENT = Number(env("USAGE_MAX_PERCENT", "90"));
const OPENCODE_API_KEY = env("OPENCODE_API_KEY", ""); // optional fallback; OIDC is preferred
const OPENCODE_CLIENT_ID = env("OPENCODE_CLIENT_ID", ""); // OpenCode service account (custom OIDC) client id, not a secret
const OIDC_TOKEN_FILE = env("OIDC_TOKEN_FILE", "/var/run/secrets/opencode/token");
const DISCORD_WEBHOOK_URL = env("DISCORD_WEBHOOK_URL", "");
const OWNER_DEPLOYMENT = env("DISPATCHER_DEPLOYMENT", "alert-agent-dispatcher");

const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 30) || "alert";
const fpHash = (s) => crypto.createHash("sha256").update(s).digest("hex").slice(0, 16);

function authorized(req) {
  const h = req.headers["authorization"] || "";
  const given = Buffer.from(h.replace(/^Bearer\s+/i, ""));
  const want = Buffer.from(SHARED_SECRET);
  return want.length > 0 && given.length === want.length && crypto.timingSafeEqual(given, want);
}

async function notify(text) {
  if (!DISCORD_WEBHOOK_URL) return;
  try {
    await fetch(DISCORD_WEBHOOK_URL, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content: text.slice(0, 1900) }) });
  } catch (e) { log("discord failed", { err: String(e) }); }
}

// Exchange the projected ServiceAccount token (audience https://opencode.ai/console)
// for a short-lived OpenCode access token (RFC 8693 token exchange).
let cached = { token: "", exp: 0 };
async function opencodeToken() {
  if (OPENCODE_API_KEY) return OPENCODE_API_KEY;
  if (!OPENCODE_CLIENT_ID) return "";
  if (cached.token && Date.now() < cached.exp) return cached.token;
  const subject = fs.readFileSync(OIDC_TOKEN_FILE, "utf8").trim();
  const res = await fetch("https://opencode.ai/console/auth/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
      client_id: OPENCODE_CLIENT_ID,
      subject_token: subject,
    }),
  });
  if (!res.ok) throw new Error(`token exchange failed: ${res.status} ${(await res.text()).slice(0, 300)}`);
  const j = await res.json();
  cached = { token: j.access_token, exp: Date.now() + Math.max(30, (j.expires_in ?? 300) - 30) * 1000 };
  return cached.token;
}

// OpenCode Go usage meters (rolling / weekly / monthly). The exact response schema is
// not documented in detail, so parse defensively and fail open (but log).
async function usageOk() {
  try {
    const key = await opencodeToken();
    if (!key) return true;
    const res = await fetch("https://opencode.ai/inference/go/v1/usage", { headers: { Authorization: `Bearer ${key}` } });
    if (!res.ok) { log("usage check http error", { status: res.status }); return true; }
    const j = await res.json();
    const percents = [];
    for (const k of ["rolling", "weekly", "monthly"]) {
      const m = j?.[k] ?? j?.data?.[k];
      if (!m) continue;
      const p = m.usagePercent ?? m.percent ?? m.usedPercent ?? (m.limit ? (100 * (m.used ?? 0)) / m.limit : undefined);
      if (typeof p === "number") percents.push(p);
    }
    log("usage", { percents });
    return !percents.some((p) => p >= USAGE_MAX_PERCENT);
  } catch (e) { log("usage check failed", { err: String(e) }); return true; }
}

// CRs are created at runtime, so Argo CD doesn't track them. Owning them by the
// (Argo-managed, same-namespace) dispatcher Deployment makes them show up under it in the Argo CD tree
// without becoming tracked/prunable resources.
let ownerRef;
async function ownerReferences() {
  if (ownerRef === undefined) {
    try {
      const d = await k8s("GET", `/apis/apps/v1/namespaces/${NAMESPACE}/deployments/${OWNER_DEPLOYMENT}`);
      ownerRef = [{ apiVersion: "apps/v1", kind: "Deployment", name: d.metadata.name, uid: d.metadata.uid }];
    } catch (e) { log("owner lookup failed", { err: String(e) }); return undefined; }
  }
  return ownerRef;
}

async function listInvestigations() {
  return (await k8s("GET", CR_PATH(NAMESPACE))).items || [];
}
const isActive = (c) => !["Succeeded", "Failed"].includes(c.status?.phase);

// Concurrent webhook deliveries (Grafana retries/duplicates) must not race the
// list-then-create checks, or MAX_CONCURRENT / cooldown can be bypassed.
let queue = Promise.resolve();
const serialized = (fn) => { const run = queue.then(fn, fn); queue = run.catch(() => {}); return run; };

async function handleAlert(a) {
  const labels = a.labels || {};
  const alertname = labels.alertname || "unknown";
  if (!ALLOWED_ALERTS.includes(alertname)) return { skipped: "not-allowlisted" };
  const fp = fpHash(a.fingerprint || JSON.stringify(labels));

  const jobs = await listInvestigations();
  const now = Date.now();
  const age = (j) => (now - Date.parse(j.metadata.creationTimestamp)) / 1000;
  if (jobs.some((j) => j.spec?.fingerprint === fp && age(j) < COOLDOWN_S)) return { skipped: "cooldown" };
  const active = jobs.filter(isActive).length;
  if (active >= MAX_CONCURRENT) { await notify(`⏭️ alert-agent: 同時実行上限のため調査をスキップ: ${alertname}`); return { skipped: "concurrency" }; }
  if (jobs.filter((j) => age(j) < 86400).length >= MAX_PER_DAY) { await notify(`⏭️ alert-agent: 1日の上限のため調査をスキップ: ${alertname}`); return { skipped: "daily-cap" }; }
  if (!(await usageOk())) { await notify(`⏭️ alert-agent: OpenCode Goの枠が少ないため調査をスキップ: ${alertname}`); return { skipped: "usage" }; }

  const name = `alert-${slug(alertname)}-${fp.slice(0, 6)}-${now.toString(36)}`;
  const alertJson = JSON.stringify({ alertname, status: a.status, labels, annotations: a.annotations, startsAt: a.startsAt, generatorURL: a.generatorURL, valueString: a.valueString }).slice(0, 8000);
  await k8s("POST", CR_PATH(NAMESPACE), {
    apiVersion: `${GROUP}/${VERSION}`, kind: "AlertInvestigation",
    metadata: { name, namespace: NAMESPACE, labels: { "alert-agent/fingerprint": fp }, ownerReferences: await ownerReferences() },
    spec: { alertname, fingerprint: fp, alertJson },
  });
  await notify(`🔎 alert-agent: 調査を開始しました: ${alertname} (${name})`);
  return { created: name };
}

http.createServer(async (req, res) => {
  const send = (code, obj) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
  if (req.method === "GET" && req.url === "/healthz") return send(200, { ok: true });
  if (req.method !== "POST" || req.url !== "/webhook/grafana") return send(404, { error: "not found" });
  if (!authorized(req)) return send(401, { error: "unauthorized" });
  let body = "";
  for await (const c of req) { body += c; if (body.length > 1_000_000) return send(413, { error: "too large" }); }
  try {
    const payload = JSON.parse(body);
    const results = [];
    for (const a of payload.alerts || []) {
      if (a.status !== "firing") continue;
      try { results.push(await serialized(() => handleAlert(a))); } catch (e) { log("alert failed", { err: String(e) }); results.push({ error: String(e) }); }
    }
    log("webhook handled", { results });
    send(200, { results });
  } catch (e) { send(400, { error: String(e) }); }
}).listen(PORT, () => log("listening", { port: PORT, namespace: NAMESPACE, allowed: ALLOWED_ALERTS }));

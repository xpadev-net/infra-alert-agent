// OpenCode access helpers shared by the controller (zero dependencies).
import fs from "node:fs";
import { log } from "./k8s.mjs";

const env = (k, d) => process.env[k] ?? d;
const OPENCODE_API_KEY = env("OPENCODE_API_KEY", ""); // optional fallback; OIDC is preferred
const OPENCODE_CLIENT_ID = env("OPENCODE_CLIENT_ID", ""); // OpenCode service account (custom OIDC) client id, not a secret
const OIDC_TOKEN_FILE = env("OIDC_TOKEN_FILE", "/var/run/secrets/opencode/token");
const USAGE_MAX_PERCENT = Number(env("USAGE_MAX_PERCENT", "90"));

// Exchange the projected ServiceAccount token (audience https://opencode.ai/console)
// for a short-lived OpenCode access token (RFC 8693 token exchange).
let cached = { token: "", exp: 0 };
export async function opencodeToken() {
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
export async function usageOk() {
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
    log("usage", { percents, keys: Object.keys(j || {}) });
    return !percents.some((p) => p >= USAGE_MAX_PERCENT);
  } catch (e) { log("usage check failed", { err: String(e) }); return true; }
}


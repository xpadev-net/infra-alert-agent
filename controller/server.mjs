// AlertInvestigation controller: turns CRs (namespace NAMESPACE) into investigation
// Jobs in WORKER_NAMESPACE and mirrors the Job result back into CR status.
// Zero dependencies (Node >= 20). Polling instead of watch keeps it simple and robust.
import { k8s, mergePatch, log, CR_PATH, GROUP, VERSION } from "../lib/k8s.mjs";
import { usageOk } from "../lib/opencode.mjs";

const env = (k, d) => process.env[k] ?? d;
const NAMESPACE = env("NAMESPACE", "alert-agent");
const WORKER_NAMESPACE = env("WORKER_NAMESPACE", "alert-agent-worker");
const INTERVAL_MS = Number(env("RECONCILE_INTERVAL_MS", "10000"));
const JOB_IMAGE = env("JOB_IMAGE", "ghcr.io/xpadev-net/infra-alert-agent:latest");
const JOB_SA = env("JOB_SERVICE_ACCOUNT", "alert-agent-job");
const JOB_SECRET = env("JOB_SECRET_NAME", "alert-agent-job");
const DEADLINE_S = Number(env("JOB_DEADLINE_SECONDS", "1500"));
const OPENCODE_CLIENT_ID = env("OPENCODE_CLIENT_ID", ""); // not a secret
const OPENCODE_MODEL = env("OPENCODE_MODEL", ""); // empty = entrypoint default
const MAX_CONCURRENT = Number(env("MAX_CONCURRENT", "1"));
const MAX_PER_DAY = Number(env("MAX_PER_DAY", "10"));
const QUEUE_TTL_S = Number(env("QUEUE_TTL_SECONDS", "86400")); // Pending longer than this -> Expired (dead letter)
const DISCORD_WEBHOOK_URL = env("DISCORD_WEBHOOK_URL", "");
const RETENTION_S = Number(env("CR_RETENTION_SECONDS", "604800"));
// Argo CD can't follow ownerReferences across namespaces, so Jobs (and their Pods, via the
// Job's own ownerReference) would be invisible in the app tree. When set, Jobs carry the app's
// tracking-id so they show up under it; IgnoreExtraneous keeps them from making the app
// OutOfSync and Prune=false keeps Argo from ever deleting them.
const ARGO_APP_NAME = env("ARGO_APP_NAME", "");

async function notify(text) {
  if (!DISCORD_WEBHOOK_URL) return;
  try {
    await fetch(DISCORD_WEBHOOK_URL, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content: text.slice(0, 1900) }) });
  } catch (e) { log("discord failed", { err: String(e) }); }
}

// usageOk() hits the OpenCode API; don't do that on every 10s tick while blocked.
let usageCache = { ok: true, at: 0 };
async function usageAllows() {
  if (Date.now() - usageCache.at > 60_000) usageCache = { ok: await usageOk(), at: Date.now() };
  return usageCache.ok;
}

const crPath = (name) => `${CR_PATH(NAMESPACE)}/${name}`;
const jobsPath = `/apis/batch/v1/namespaces/${WORKER_NAMESPACE}/jobs`;
const setStatus = (name, status) => mergePatch(`${crPath(name)}/status`, { status });

function jobFor(cr) {
  const name = cr.metadata.name;
  return {
    apiVersion: "batch/v1", kind: "Job",
    metadata: {
      name, namespace: WORKER_NAMESPACE, labels: { app: "alert-agent-job", "alert-agent/investigation": name },
      ...(ARGO_APP_NAME && { annotations: {
        "argocd.argoproj.io/tracking-id": `${ARGO_APP_NAME}:batch/Job:${WORKER_NAMESPACE}/${name}`,
        "argocd.argoproj.io/compare-options": "IgnoreExtraneous",
        "argocd.argoproj.io/sync-options": "Prune=false",
      } }),
    },
    spec: {
      backoffLimit: 0, activeDeadlineSeconds: DEADLINE_S, ttlSecondsAfterFinished: 86400,
      template: {
        metadata: { labels: { app: "alert-agent-job" } },
        spec: {
          restartPolicy: "Never", serviceAccountName: JOB_SA,
          volumes: [{ name: "opencode-oidc", projected: { sources: [{ serviceAccountToken: { audience: "https://opencode.ai/console", expirationSeconds: 3600, path: "token" } }] } }],
          containers: [{
            name: "agent", image: JOB_IMAGE, command: ["/job/entrypoint.sh"], imagePullPolicy: "Always",
            env: [
              { name: "ALERT_JSON", value: cr.spec.alertJson }, { name: "JOB_NAME", value: name },
              { name: "OPENCODE_CLIENT_ID", value: OPENCODE_CLIENT_ID },
              ...(OPENCODE_MODEL ? [{ name: "OPENCODE_MODEL", value: OPENCODE_MODEL }] : []),
            ],
            volumeMounts: [{ name: "opencode-oidc", mountPath: "/var/run/secrets/opencode", readOnly: true }],
            envFrom: [{ secretRef: { name: JOB_SECRET } }],
            resources: { requests: { cpu: "200m", memory: "512Mi" }, limits: { cpu: "1", memory: "2Gi" } },
          }],
        },
      },
    },
  };
}

// Running CRs follow their Job; terminal CRs (Succeeded / Failed = dead letters /
// Expired) are kept for inspection and garbage-collected after RETENTION_S.
async function reconcile(cr) {
  const name = cr.metadata.name;
  const phase = cr.status?.phase;
  if (phase === "Running") {
    let job;
    try { job = await k8s("GET", `${jobsPath}/${name}`); }
    catch (e) {
      if (e.status === 404) { await setStatus(name, { phase: "Failed", message: "job disappeared", finishedAt: new Date().toISOString() }); return; }
      throw e;
    }
    if (job.status?.succeeded) await setStatus(name, { phase: "Succeeded", finishedAt: new Date().toISOString() });
    else if (job.status?.failed) {
      const cond = (job.status.conditions || []).find((c) => c.type === "Failed");
      await setStatus(name, { phase: "Failed", message: cond?.reason || "job failed", finishedAt: new Date().toISOString() });
    }
    return;
  }
  if (phase && phase !== "Pending" && (Date.now() - Date.parse(cr.metadata.creationTimestamp)) / 1000 > RETENTION_S) {
    await k8s("DELETE", crPath(name));
    log("cr deleted", { name });
  }
}

// FIFO queue: start Pending CRs oldest-first while the concurrency / daily caps and
// the OpenCode usage meter allow it; otherwise leave them Pending (they wait, they are
// not dropped). Pending longer than QUEUE_TTL_S -> Expired.
async function schedule(items) {
  const now = Date.now();
  let running = items.filter((c) => c.status?.phase === "Running").length;
  let startedToday = items.filter((c) => c.status?.startedAt && now - Date.parse(c.status.startedAt) < 86_400_000).length;
  const pending = items
    .filter((c) => !c.status?.phase || c.status.phase === "Pending")
    .sort((a, b) => Date.parse(a.metadata.creationTimestamp) - Date.parse(b.metadata.creationTimestamp));
  const wait = async (cr, reason) => {
    if (cr.status?.message !== reason) await setStatus(cr.metadata.name, { phase: "Pending", message: reason });
  };
  for (const cr of pending) {
    const name = cr.metadata.name;
    if ((now - Date.parse(cr.metadata.creationTimestamp)) / 1000 > QUEUE_TTL_S) {
      await setStatus(name, { phase: "Expired", message: "waited in the queue too long", finishedAt: new Date().toISOString() });
      await notify(`⌛ alert-agent: 順番待ちの期限が切れたため調査をやめました: ${cr.spec.alertname} (${name})`);
      continue;
    }
    if (running >= MAX_CONCURRENT) { await wait(cr, "waiting: concurrency"); continue; }
    if (startedToday >= MAX_PER_DAY) { await wait(cr, "waiting: daily cap"); continue; }
    if (!(await usageAllows())) { await wait(cr, "waiting: opencode usage"); continue; }
    try { await k8s("POST", jobsPath, jobFor(cr)); } catch (e) { if (e.status !== 409) throw e; }
    await setStatus(name, { phase: "Running", jobName: name, startedAt: new Date().toISOString(), message: "" });
    running++; startedToday++;
    log("job created", { name });
    await notify(`🔎 alert-agent: 調査を開始しました: ${cr.spec.alertname} (job ${name})`);
  }
}

async function tick() {
  const items = (await k8s("GET", CR_PATH(NAMESPACE))).items || [];
  for (const cr of items) {
    try { await reconcile(cr); } catch (e) { log("reconcile failed", { name: cr.metadata.name, err: String(e) }); }
  }
  const fresh = (await k8s("GET", CR_PATH(NAMESPACE))).items || [];
  try { await schedule(fresh); } catch (e) { log("schedule failed", { err: String(e) }); }
}

log("controller starting", { namespace: NAMESPACE, workerNamespace: WORKER_NAMESPACE, crd: `${GROUP}/${VERSION}` });
for (;;) {
  try { await tick(); } catch (e) { log("tick failed", { err: String(e) }); }
  await new Promise((r) => setTimeout(r, INTERVAL_MS));
}

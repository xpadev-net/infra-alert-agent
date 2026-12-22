// AlertInvestigation controller: turns CRs (namespace NAMESPACE) into investigation
// Jobs in WORKER_NAMESPACE and mirrors the Job result back into CR status.
// Zero dependencies (Node >= 20). Polling instead of watch keeps it simple and robust.
import { k8s, mergePatch, log, CR_PATH, GROUP, VERSION } from "../lib/k8s.mjs";
import { usageOk } from "../lib/opencode.mjs";
import { decide } from "../lib/verdict.mjs";
import { createNotifier, parseMention, queueMessage, resultMessage } from "../lib/discord.mjs";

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
const QUEUE_ALERT_S = Number(env("QUEUE_ALERT_SECONDS", "3600")); // Pending longer than this -> tell a human
const MENTION = parseMention(env("ESCALATION_MENTION", "")); // everyone, user:<id> or role:<id>
const DISCORD_URL = env("DISCORD_WEBHOOK_URL", "");
const discord = createNotifier({ url: DISCORD_URL, mention: MENTION });
const RETENTION_S = Number(env("CR_RETENTION_SECONDS", "604800"));

// usageOk() hits the OpenCode API; don't do that on every 10s tick while blocked.
let usageCache = { ok: true, at: 0 };
async function usageAllows() {
  if (Date.now() - usageCache.at > 60_000) usageCache = { ok: await usageOk(), at: Date.now() };
  return usageCache.ok;
}

const crPath = (name) => `${CR_PATH()}/${name}`;
const jobsPath = `/apis/batch/v1/namespaces/${WORKER_NAMESPACE}/jobs`;
const setStatus = (name, status) => mergePatch(`${crPath(name)}/status`, { status });

function jobFor(cr) {
  const name = cr.metadata.name;
  return {
    apiVersion: "batch/v1", kind: "Job",
    metadata: { name, namespace: WORKER_NAMESPACE, labels: { app: "alert-agent-job", "alert-agent/investigation": name },
      ownerReferences: [{ apiVersion: `${GROUP}/${VERSION}`, kind: "AlertInvestigation", name, uid: cr.metadata.uid }] },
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

// The Job publishes its report and writes {reportUrl, prUrl, summary, verdict} to its termination message.
async function result(name) {
  try {
    const pods = await k8s("GET", `/api/v1/namespaces/${WORKER_NAMESPACE}/pods?labelSelector=${encodeURIComponent(`job-name=${name}`)}`);
    for (const p of pods.items || []) {
      const msg = p.status?.containerStatuses?.[0]?.state?.terminated?.message;
      if (msg) { const r = JSON.parse(msg); return { reportUrl: r.reportUrl || undefined, prUrl: r.prUrl || undefined, summary: r.summary || undefined, verdict: r.verdict }; }
    }
  } catch (e) { log("result read failed", { name, err: String(e) }); }
  return {};
}

// Terminal status for a finished Job, including whether a human is needed.
async function finished(name, phase, message) {
  const r = await result(name);
  const { verdict: _, ...links } = r;
  return { phase, ...(message ? { message } : {}), ...links, ...decide({ jobFailed: phase === "Failed", message, r }), finishedAt: new Date().toISOString() };
}

// Sends once, then records it in status. `sent` keeps a failing status write from re-sending every tick.
const sent = new Set();
async function sendOnce(key, content, opts, record) {
  if (!sent.has(key)) {
    if (!(await discord(content, opts))) return;
    sent.add(key);
  }
  await record();
}

const undelivered = (cr) => ["escalate", "review_pr"].includes(cr.status?.verdict) && !cr.status.notifiedAt;

async function notify(items) {
  for (const cr of items) {
    if (!undelivered(cr)) continue;
    const name = cr.metadata.name;
    try { await sendOnce(name, resultMessage(cr, MENTION), { ping: cr.status.verdict === "escalate" }, () => setStatus(name, { notifiedAt: new Date().toISOString() })); }
    catch (e) { log("notify failed", { name, err: String(e) }); }
  }
  // Investigations stuck in the queue: one message for all of them.
  const stuck = items.filter((c) => (!c.status?.phase || c.status.phase === "Pending") && !c.status?.queueAlertedAt
    && (Date.now() - Date.parse(c.metadata.creationTimestamp)) / 1000 > QUEUE_ALERT_S);
  const unsent = stuck.filter((c) => !sent.has(`queue/${c.metadata.name}`));
  if (unsent.length && (await discord(queueMessage(unsent, MENTION), { ping: true }))) {
    for (const c of unsent) sent.add(`queue/${c.metadata.name}`);
  }
  for (const c of stuck.filter((x) => sent.has(`queue/${x.metadata.name}`))) {
    try { await setStatus(c.metadata.name, { queueAlertedAt: new Date().toISOString() }); }
    catch (e) { log("notify failed", { name: c.metadata.name, err: String(e) }); }
  }
}

// Running CRs follow their Job; terminal CRs (Succeeded / Failed = dead letters /
// Expired) are kept for inspection and garbage-collected after RETENTION_S, but not
// before their notification was delivered.
async function reconcile(cr) {
  const name = cr.metadata.name;
  const phase = cr.status?.phase;
  if (phase === "Running") {
    let job;
    try { job = await k8s("GET", `${jobsPath}/${name}`); }
    catch (e) {
      if (e.status === 404) { await setStatus(name, await finished(name, "Failed", "job disappeared")); return; }
      throw e;
    }
    if (job.status?.succeeded) await setStatus(name, await finished(name, "Succeeded"));
    else if (job.status?.failed) {
      const cond = (job.status.conditions || []).find((c) => c.type === "Failed");
      await setStatus(name, await finished(name, "Failed", cond?.reason || "job failed"));
    }
    return;
  }
  if (phase && phase !== "Pending" && !(DISCORD_URL && undelivered(cr)) && (Date.now() - Date.parse(cr.metadata.creationTimestamp)) / 1000 > RETENTION_S) {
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
      await setStatus(name, { phase: "Expired", message: "waited in the queue too long",
        verdict: "escalate", verdictReason: "キューの期限切れで調査されませんでした", verdictAction: "アラートを直接確認する", finishedAt: new Date().toISOString() });
      continue;
    }
    if (running >= MAX_CONCURRENT) { await wait(cr, "waiting: concurrency"); continue; }
    if (startedToday >= MAX_PER_DAY) { await wait(cr, "waiting: daily cap"); continue; }
    if (!(await usageAllows())) { await wait(cr, "waiting: opencode usage"); continue; }
    try { await k8s("POST", jobsPath, jobFor(cr)); } catch (e) { if (e.status !== 409) throw e; }
    await setStatus(name, { phase: "Running", jobName: name, startedAt: new Date().toISOString(), message: "" });
    running++; startedToday++;
    log("job created", { name });
  }
}

async function tick() {
  const items = (await k8s("GET", CR_PATH())).items || [];
  for (const cr of items) {
    try { await reconcile(cr); } catch (e) { log("reconcile failed", { name: cr.metadata.name, err: String(e) }); }
  }
  const fresh = (await k8s("GET", CR_PATH())).items || [];
  try { await schedule(fresh); } catch (e) { log("schedule failed", { err: String(e) }); }
  await notify((await k8s("GET", CR_PATH())).items || []);
}

log("controller starting", { namespace: NAMESPACE, workerNamespace: WORKER_NAMESPACE, crd: `${GROUP}/${VERSION}` });
for (;;) {
  try { await tick(); } catch (e) { log("tick failed", { err: String(e) }); }
  await new Promise((r) => setTimeout(r, INTERVAL_MS));
}

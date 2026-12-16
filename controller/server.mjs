// AlertInvestigation controller: turns CRs (namespace NAMESPACE) into investigation
// Jobs in WORKER_NAMESPACE and mirrors the Job result back into CR status.
// Zero dependencies (Node >= 20). Polling instead of watch keeps it simple and robust.
import { k8s, mergePatch, log, CR_PATH, GROUP, VERSION } from "../lib/k8s.mjs";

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
const RETENTION_S = Number(env("CR_RETENTION_SECONDS", "604800"));

const crPath = (name) => `${CR_PATH(NAMESPACE)}/${name}`;
const jobsPath = `/apis/batch/v1/namespaces/${WORKER_NAMESPACE}/jobs`;
const setStatus = (name, status) => mergePatch(`${crPath(name)}/status`, { status });

function jobFor(cr) {
  const name = cr.metadata.name;
  return {
    apiVersion: "batch/v1", kind: "Job",
    metadata: { name, namespace: WORKER_NAMESPACE, labels: { app: "alert-agent-job", "alert-agent/investigation": name } },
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

async function reconcile(cr) {
  const name = cr.metadata.name;
  const phase = cr.status?.phase;
  if (!phase || phase === "Pending") {
    try { await k8s("POST", jobsPath, jobFor(cr)); } catch (e) { if (e.status !== 409) throw e; }
    await setStatus(name, { phase: "Running", jobName: name, startedAt: new Date().toISOString() });
    log("job created", { name });
    return;
  }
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
  // Terminal: garbage-collect old CRs (Jobs are removed by their own TTL).
  if ((Date.now() - Date.parse(cr.metadata.creationTimestamp)) / 1000 > RETENTION_S) {
    await k8s("DELETE", crPath(name));
    log("cr deleted", { name });
  }
}

async function tick() {
  const items = (await k8s("GET", CR_PATH(NAMESPACE))).items || [];
  for (const cr of items) {
    try { await reconcile(cr); } catch (e) { log("reconcile failed", { name: cr.metadata.name, err: String(e) }); }
  }
}

log("controller starting", { namespace: NAMESPACE, workerNamespace: WORKER_NAMESPACE, crd: `${GROUP}/${VERSION}` });
for (;;) {
  try { await tick(); } catch (e) { log("tick failed", { err: String(e) }); }
  await new Promise((r) => setTimeout(r, INTERVAL_MS));
}

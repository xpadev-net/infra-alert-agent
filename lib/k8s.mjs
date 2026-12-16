// Minimal Kubernetes API client (zero dependencies, Node >= 20).
// TLS: the cluster CA comes from NODE_EXTRA_CA_CERTS (set in the Deployments).
import fs from "node:fs";

const K8S = "https://kubernetes.default.svc";
const SA = "/var/run/secrets/kubernetes.io/serviceaccount";
const token = () => fs.readFileSync(`${SA}/token`, "utf8");

export const GROUP = "alertagent.xpa.dev";
export const VERSION = "v1alpha1";
// AlertInvestigation is cluster-scoped so that Jobs in another namespace can reference it via ownerReferences
// (which makes Argo CD show CRD -> CR -> Job -> Pod).
export const CR_PATH = () => `/apis/${GROUP}/${VERSION}/alertinvestigations`;
export const CRD_NAME = `alertinvestigations.${GROUP}`;

export async function k8s(method, path, body, contentType = "application/json") {
  const res = await fetch(K8S + path, {
    method,
    headers: { Authorization: `Bearer ${token()}`, "Content-Type": contentType },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) {
    const e = new Error(`k8s ${method} ${path} -> ${res.status}: ${text.slice(0, 300)}`);
    e.status = res.status;
    throw e;
  }
  return text ? JSON.parse(text) : {};
}

export const mergePatch = (path, obj) => k8s("PATCH", path, obj, "application/merge-patch+json");
export const log = (msg, extra = {}) => console.log(JSON.stringify({ t: new Date().toISOString(), msg, ...extra }));

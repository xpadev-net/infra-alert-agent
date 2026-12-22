// The investigation Job: prepare -> agent -> publish, one container each, so that the
// GitHub token never shares a container with the model (see job/entrypoint.sh).
import { GROUP, VERSION } from "./k8s.mjs";

export function jobFor(cr, { workerNamespace, image, serviceAccount, secretName, deadlineSeconds, clientId, model }) {
  const name = cr.metadata.name;
  const work = { name: "work", mountPath: "/work" };
  const trusted = { name: "trusted", mountPath: "/trusted" }; // never mounted in the agent container
  const small = { requests: { cpu: "50m", memory: "128Mi" }, limits: { cpu: "500m", memory: "512Mi" } };
  const step = (s, imagePullPolicy, rest) => ({ name: s, image, imagePullPolicy, command: ["/job/entrypoint.sh", s], ...rest });
  const withToken = {
    env: [{ name: "ALERT_JSON", value: cr.spec.alertJson }, { name: "JOB_NAME", value: name }],
    envFrom: [{ secretRef: { name: secretName } }], volumeMounts: [work, trusted], resources: small,
  };
  return {
    apiVersion: "batch/v1", kind: "Job",
    metadata: { name, namespace: workerNamespace, labels: { app: "alert-agent-job", "alert-agent/investigation": name },
      ownerReferences: [{ apiVersion: `${GROUP}/${VERSION}`, kind: "AlertInvestigation", name, uid: cr.metadata.uid }] },
    spec: {
      backoffLimit: 0, activeDeadlineSeconds: deadlineSeconds, ttlSecondsAfterFinished: 86400,
      template: {
        metadata: { labels: { app: "alert-agent-job" } },
        spec: {
          restartPolicy: "Never", serviceAccountName: serviceAccount, shareProcessNamespace: false,
          volumes: [
            { name: "work", emptyDir: { sizeLimit: "2Gi" } },
            { name: "trusted", emptyDir: { sizeLimit: "1Mi" } },
            { name: "opencode-oidc", projected: { sources: [{ serviceAccountToken: { audience: "https://opencode.ai/console", expirationSeconds: 3600, path: "token" } }] } },
          ],
          // Pull once, so that all three steps run the same image even if the tag moves.
          initContainers: [
            step("prepare", "Always", withToken),
            step("agent", "IfNotPresent", {
              env: [{ name: "OPENCODE_CLIENT_ID", value: clientId }, ...(model ? [{ name: "OPENCODE_MODEL", value: model }] : [])],
              volumeMounts: [work, { name: "opencode-oidc", mountPath: "/var/run/secrets/opencode", readOnly: true }],
              resources: { requests: { cpu: "200m", memory: "512Mi" }, limits: { cpu: "1", memory: "2Gi" } },
            }),
          ],
          // The controller reads the result from this container's termination message.
          containers: [step("publish", "IfNotPresent", withToken)],
        },
      },
    },
  };
}

# infra-alert-agent

Grafana alert → in-cluster dispatcher → `AlertInvestigation` CR → controller → Kubernetes Job (in a separate worker namespace) running [OpenCode](https://opencode.ai) (OpenCode Go quota) → draft PR against `xpadev-net/infra`.

- `dispatcher/server.mjs`: validates the Grafana webhook (Bearer secret), allowlists alerts, de-duplicates (cooldown per fingerprint), then creates an `AlertInvestigation` custom resource (it has no permission to create Jobs).
- `controller/server.mjs`: a FIFO queue. It starts Pending CRs oldest-first as Jobs in the worker namespace (`WORKER_NAMESPACE`) while the concurrency cap, daily cap and OpenCode Go usage meter allow it; otherwise they stay Pending (nothing is dropped). Pending longer than `QUEUE_TTL_SECONDS` becomes `Expired`; failed runs stay as `Failed` CRs (the dead-letter list, `kubectl get ainv`) until garbage-collected.
- `job/entrypoint.sh`: one Pod, three containers run in order and sharing only `/work`. `prepare` clones infra and renders the prompt; `agent` runs `opencode run` with a read-only kubeconfig (ServiceAccount) and **no** GitHub token; `publish` copies the changed files into a fresh clone, pushes a `claude/alert-*` branch and opens a **draft** PR. Never merges. `publish` treats `/work` as untrusted: it never runs git in the agent's checkout and never follows its symlinks. Logs: `kubectl logs -n alert-agent-worker job/<name> -c agent`.
- Manifests live in `xpadev-net/infra` (ArgoCD). This repo is public: no secrets here.

Env/secrets (Job secret `alert-agent-job`, `prepare` and `publish` containers only): `GITHUB_TOKEN` (fine-grained, infra only: contents+pull requests write).
Model is `OPENCODE_MODEL` (set on the controller, passed to Jobs; default `opencode-go/deepseek-v4.1-flash`; verify against `/inference/go/v1/models`).

## CRD

`deploy/crd` is a kustomize base for the `AlertInvestigation` CRD. Consume it from the manifests repo pinned to a commit so the CRD and the controller image stay in step:

```yaml
resources:
  - github.com/xpadev-net/infra-alert-agent//deploy/crd?ref=<commit-sha>
```

## Reports
Each investigation publishes its full report as `reports/YYYY-MM-DD/HHMMSS-<alert>-<job>.md` (UTC) on the base branch of the target repo (`[skip ci]`; falls back to the orphan branch `alert-reports` if the push is rejected; override with `REPORT_BRANCH`). The Job passes `{reportUrl, prUrl, summary}` to the controller via its termination message, which lands in the CR `status`. The draft fix PR (if any) is separate.

## Escalation
The agent writes `/work/verdict.json` (`{escalate, reason, action}`); the wrapper passes it along in the termination message and the controller stores the outcome in the CR `status.verdict` and posts to Discord:

| verdict | when | Discord |
|---|---|---|
| `no_action` | nothing left to do | none |
| `review_pr` | a draft PR was opened and is enough | message, no mention |
| `escalate` | a human must act; also failed or expired investigations and missing/malformed verdicts | message with mention |

Investigations still queued after `QUEUE_ALERT_SECONDS` (default 3600) are reported once as well. `status.notifiedAt` / `status.queueAlertedAt` record delivery; failed deliveries are retried.

Controller env: `DISCORD_WEBHOOK_URL` (secret) and `ESCALATION_MENTION` (`everyone`, `user:<id>` or `role:<id>`, optional). The webhook URL belongs to the controller only: never add it to the Job secret or log it, since the agent can read Pod logs. Roll out the CRD before (or together with) the controller, otherwise the new status fields are pruned.

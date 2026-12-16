# infra-alert-agent

Grafana alert → in-cluster dispatcher → Kubernetes Job running [OpenCode](https://opencode.ai) (OpenCode Go quota) → draft PR against `xpadev-net/infra`.

- `dispatcher/server.mjs`: validates the Grafana webhook (Bearer secret), allowlists alerts, de-duplicates (cooldown per fingerprint), enforces concurrency/daily caps and the OpenCode Go usage meter, then creates a Job.
- `job/entrypoint.sh`: clones infra, runs `opencode run` with a read-only kubeconfig (ServiceAccount) and **no** GitHub token in the agent's environment; the wrapper pushes a `claude/alert-*` branch and opens a **draft** PR. Never merges.
- Manifests live in `xpadev-net/infra` (ArgoCD). This repo is public: no secrets here.

Env/secrets (Job secret `alert-agent-job`): `OPENCODE_API_KEY`, `GITHUB_TOKEN` (fine-grained, infra only: contents+pull requests write), `DISCORD_WEBHOOK_URL`.
Model is `OPENCODE_MODEL` (set on the dispatcher, passed to Jobs; default `opencode-go/deepseek-v4.1-flash`; verify against `/inference/go/v1/models`).

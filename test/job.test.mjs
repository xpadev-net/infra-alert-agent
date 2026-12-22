import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { jobFor } from "../lib/job.mjs";

const TOKEN = "ghs_TESTTOKEN123";
const ENTRY = new URL("../job/entrypoint.sh", import.meta.url).pathname;

test("only prepare and publish get the GitHub secret", () => {
  const job = jobFor({ metadata: { name: "a", uid: "u" }, spec: { alertJson: "{}" } },
    { workerNamespace: "w", image: "i", serviceAccount: "s", secretName: "gh", deadlineSeconds: 1, clientId: "c", model: "m" });
  const pod = job.spec.template.spec;
  assert.deepEqual(pod.initContainers.map((c) => c.name), ["prepare", "agent"]);
  assert.deepEqual(pod.containers.map((c) => c.name), ["publish"]);
  const agent = pod.initContainers[1];
  assert.equal(agent.envFrom, undefined);
  assert.ok(!agent.volumeMounts.some((m) => m.name === "trusted"));
  assert.ok(!JSON.stringify(agent).includes("gh\""));
  for (const c of [pod.initContainers[0], pod.containers[0]]) assert.equal(c.envFrom[0].secretRef.name, "gh");
});

// Runs the real steps against a local "GitHub", with a stub in place of the model.
function setup(t, opencode) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "job-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const p = (...a) => path.join(dir, ...a);
  for (const d of ["bin", "home", "remote/o", "trusted"]) fs.mkdirSync(p(d), { recursive: true });
  const bin = (name, body) => fs.writeFileSync(p("bin", name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  bin("curl", `case "$*" in *"-d @-"*) cat > "${p("pr.json")}"; echo '{"html_url":"https://github.com/o/r/pull/7"}';; *pulls*) echo '[]';; *) echo '{}';; esac`);
  bin("timeout", 'shift; exec "$@"');
  bin("opencode", opencode);
  fs.writeFileSync(p("home/.gitconfig"), `[url "file://${p("remote")}/"]\n\tinsteadOf = https://github.com/\n[user]\n\tname = t\n\temail = t@example.com\n[init]\n\tdefaultBranch = master\n[uploadpack]\n\tallowAnySHA1InWant = true\n`);
  const env = { PATH: `${p("bin")}:${process.env.PATH}`, HOME: p("home"), WORK_DIR: p("work"), TRUSTED_DIR: p("trusted"), TERMINATION_LOG: p("term"), TARGET_REPO: "o/r", T: dir };
  const git = (...a) => execFileSync("git", a, { env, encoding: "utf8" });
  git("init", "-q", p("seed"));
  fs.writeFileSync(p("seed/a.yml"), "limit: 1\n"); fs.writeFileSync(p("seed/old.yml"), "x\n");
  git("-C", p("seed"), "add", "-A"); git("-C", p("seed"), "commit", "-qm", "init");
  git("clone", "-q", "--bare", p("seed"), p("remote/o/r.git"));
  const step = (s, extra = {}) => spawnSync(ENTRY, [s], { env: { ...env, ...extra }, encoding: "utf8" });
  const gh = { GITHUB_TOKEN: TOKEN, ALERT_JSON: JSON.stringify({ alertname: "Job failed", labels: { x: "a&b|c" } }), JOB_NAME: "j1" };
  const run = () => {
    for (const [s, e] of [["prepare", gh], ["agent", { OPENCODE_API_KEY: "k" }], ["publish", gh]]) {
      const r = step(s, e);
      assert.equal(r.status, 0, `${s}: ${r.stdout}${r.stderr}`);
    }
    return JSON.parse(fs.readFileSync(p("term"), "utf8"));
  };
  return { p, step, gh, run, remote: (...a) => git("-C", p("remote/o/r.git"), ...a) };
}
const VERDICT = `echo '{"escalate":false,"reason":"ok","action":""}' > "$WORK_DIR/verdict.json"`;

test("a fix becomes a branch, a PR and a report", (t) => {
  const j = setup(t, `echo 'limit: 2' > a.yml; rm old.yml; echo new > new.yml; printf '# Raise limit\\nbody text\\n' > "$WORK_DIR/pr.md"; ${VERDICT}`);
  const res = j.run();
  assert.equal(res.prUrl, "https://github.com/o/r/pull/7");
  assert.deepEqual(res.verdict, { escalate: false, reason: "ok", action: "" });
  assert.equal(j.remote("diff", "--name-status", "master~1", "claude/alert-j1").trim(), "M\ta.yml\nA\tnew.yml\nD\told.yml");
  const pr = JSON.parse(fs.readFileSync(j.p("pr.json"), "utf8"));
  assert.equal(pr.title, "[alert-agent] Raise limit");
  assert.match(pr.body, /^body text\n\n---\nTriggered by/);
  assert.match(j.remote("log", "-1", "--format=%s", "master"), /^report: Job failed/);
  assert.ok(fs.readFileSync(j.p("work/prompt.txt"), "utf8").includes('"a&b|c"'));
});

test("no change means no branch and no PR; a crash drops the verdict", (t) => {
  const j = setup(t, `echo findings > "$WORK_DIR/report.md"; ${VERDICT}; exit 3`);
  const res = j.run();
  assert.equal(res.prUrl, "");
  assert.equal(res.verdict, null);
  assert.equal(res.agentExit, "3");
  assert.equal(j.remote("branch", "--list", "claude/*").trim(), "");
});

test("a hostile agent neither sees the token nor runs code in publish", (t) => {
  const j = setup(t, `
env > "$T/agent-env"; grep -rF ${TOKEN} "$WORK_DIR" "$HOME" > "$T/found" 2>/dev/null
for h in pre-commit post-checkout pre-push reference-transaction; do printf '#!/bin/sh\\nenv >> "%s/pwned"\\n' "$T" > .git/hooks/$h; chmod +x .git/hooks/$h; done
git config core.fsmonitor "env >> $T/pwned; false"; git config filter.x.clean "env >> $T/pwned; cat"; echo '* filter=x' > .gitattributes
printf 'SECRETFILE ${TOKEN}\\n' > "$T/environ"
ln -s "$T/environ" "$WORK_DIR/report.md"; ln -s "$T/environ" "$WORK_DIR/pr.md"; ln -s "$T/environ" link.yml; ${VERDICT}`);
  j.run();
  assert.ok(!fs.readFileSync(j.p("agent-env"), "utf8").includes(TOKEN));
  assert.equal(fs.readFileSync(j.p("found"), "utf8"), "");
  assert.ok(!fs.existsSync(j.p("pwned")), "agent-controlled git config or hook ran in publish");
  assert.equal(j.remote("log", "--all", "-p", `-S${TOKEN}`, "--format=%H").trim(), "");
  assert.ok(!fs.readFileSync(j.p("pr.json"), "utf8").includes(TOKEN));
});

test("an oversized report says that it was cut", (t) => {
  const j = setup(t, `head -c 600000 /dev/zero | tr '\\0' x > "$WORK_DIR/report.md"; ${VERDICT}`);
  j.run();
  assert.match(j.remote("log", "-1", "-p", "--format=", "master"), /truncated at 500000 bytes/);
});

test("the legacy single-container call still works", (t) => {
  const j = setup(t, `echo 'limit: 2' > a.yml; ${VERDICT}`);
  const r = j.step("all", { ...j.gh, OPENCODE_API_KEY: "k" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(fs.readFileSync(j.p("term"), "utf8")).prUrl, "https://github.com/o/r/pull/7");
});

test("a symlinked checkout is refused, and the agent step refuses the token", (t) => {
  const j = setup(t, `cd "$WORK_DIR"; rm -rf repo; ln -s "$T/home" repo`);
  assert.equal(j.step("prepare", j.gh).status, 0);
  assert.notEqual(j.step("agent", { OPENCODE_API_KEY: "k", GITHUB_TOKEN: TOKEN }).status, 0);
  assert.equal(j.step("agent", { OPENCODE_API_KEY: "k" }).status, 0);
  const r = j.step("publish", j.gh);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /bad working tree/);
});

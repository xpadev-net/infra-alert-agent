import test from "node:test";
import assert from "node:assert/strict";
import { decide } from "../lib/verdict.mjs";
import { parseMention, resultMessage, queueMessage, createNotifier } from "../lib/discord.mjs";

const ok = { escalate: false, reason: "修正済み", action: "" };
const cr = (status) => ({
  metadata: { name: "alert-x" },
  spec: { alertname: "Kubernetes Job failed", alertJson: JSON.stringify({ labels: { namespace: "tickets", job_name: "reminder-1" } }) },
  status,
});

test("decide", () => {
  assert.equal(decide({ r: { verdict: ok } }).verdict, "no_action");
  assert.equal(decide({ r: { verdict: ok, prUrl: "https://github.com/x/pull/1" } }).verdict, "review_pr");
  assert.equal(decide({ r: { verdict: { ...ok, escalate: true }, prUrl: "https://github.com/x/pull/1" } }).verdict, "escalate");
});

test("decide fails safe", () => {
  assert.equal(decide({}).verdict, "escalate");
  assert.equal(decide({ r: { verdict: null } }).verdict, "escalate");
  assert.equal(decide({ r: { verdict: { escalate: "false" } } }).verdict, "escalate");
  const failed = decide({ jobFailed: true, message: "DeadlineExceeded", r: { verdict: ok } });
  assert.equal(failed.verdict, "escalate");
  assert.match(failed.verdictReason, /DeadlineExceeded/);
});

test("only escalations mention", () => {
  const m = parseMention("user:123");
  assert.match(resultMessage(cr({ verdict: "escalate", verdictReason: "r" }), m), /<@123>[\s\S]*tickets\/reminder-1/);
  assert.doesNotMatch(resultMessage(cr({ verdict: "review_pr" }), m), /<@/);
  assert.match(queueMessage(Array(12).fill(cr({ message: "waiting: daily cap" })), m), /ほか2件/);
  assert.deepEqual(parseMention("role:9").allowed, { parse: [], roles: ["9"] });
  assert.deepEqual(parseMention("@everyone"), { text: "", allowed: { parse: [] } });
});

test("queue message keeps the omitted count within the limit", () => {
  const long = cr({ message: "waiting: daily cap" });
  long.spec.alertname = "A".repeat(500);
  const msg = queueMessage(Array(15).fill(long), parseMention("everyone"));
  assert.ok(msg.length <= 1900);
  assert.match(msg, /ほか5件$/);
});

test("everyone pings only when asked to", async (t) => {
  const mention = parseMention("everyone");
  assert.match(resultMessage(cr({ verdict: "escalate" }), mention), /@everyone/);
  const bodies = [];
  t.mock.method(globalThis, "fetch", async (u, o) => { assert.equal(String(u), "https://discord.invalid/x?thread_id=1&wait=true"); bodies.push(JSON.parse(o.body)); return new Response(null, { status: 204 }); });
  const send = createNotifier({ url: "https://discord.invalid/x?thread_id=1", mention });
  assert.equal(await send("injected @everyone"), true);
  assert.equal(await send("@everyone", { ping: true }), true);
  assert.deepEqual(bodies.map((b) => b.allowed_mentions), [{ parse: [] }, { parse: ["everyone"] }]);
});

test("the webhook url never reaches the logs, and failures back off", async (t) => {
  const lines = [];
  t.mock.method(console, "log", (l) => lines.push(l));
  const url = "https://discord.invalid/api/webhooks/1/SECRET";
  const mention = parseMention("");
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => { calls++; throw new TypeError(`Failed to parse URL from ${url}`); });
  const send = createNotifier({ url, mention });
  assert.equal(await send("x"), false);
  assert.equal(await send("x"), false);
  assert.equal(calls, 1);
  t.mock.method(globalThis, "fetch", async () => new Response(url, { status: 404 }));
  assert.equal(await createNotifier({ url, mention })("x"), false);
  assert.equal(lines.length, 2);
  assert.ok(!lines.join().includes("SECRET"));
});

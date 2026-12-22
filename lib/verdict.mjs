// Decides whether a finished investigation needs a human. Fails safe: anything
// without a well-formed verdict from the Job escalates.
const text = (v) => (typeof v === "string" ? v.trim().slice(0, 300) : "");

// r = the Job's termination message ({reportUrl, prUrl, summary, verdict}), or {} if unreadable.
export function decide({ jobFailed = false, message = "", r = {} }) {
  const v = r.verdict;
  if (jobFailed) {
    return { verdict: "escalate", verdictReason: `調査Jobが失敗しました (${message || "job failed"})`, verdictAction: "アラートと調査Jobのログを確認する" };
  }
  if (!v || typeof v.escalate !== "boolean") {
    return { verdict: "escalate", verdictReason: "agentの判定が得られませんでした", verdictAction: "レポートとアラートを確認する" };
  }
  const verdict = v.escalate ? "escalate" : r.prUrl ? "review_pr" : "no_action";
  return { verdict, verdictReason: text(v.reason), verdictAction: text(v.action) };
}

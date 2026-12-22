// The merge decision. Plain code: no model and no network. See SPEC.md, "The gate".

export interface CheckState {
  sha: string;
  status: string;
  conclusion: string | null;
}

export type GateAction = "merge" | "wait" | "retry" | "park" | "done";

export interface GateInput {
  headSha: string | null;
  /** `open`, `closed` or `merged`. */
  prState: string;
  sonarCheck: CheckState | null;
  ciCheck: CheckState | null;
  /** The quality gate status: `OK`, `ERROR`, `NONE`, or anything else for unknown. */
  gateStatus: string | null;
  inspectorApprovedSha: string | null;
  waitedMs: number;
  timeoutMs: number;
}

export interface GateDecision {
  action: GateAction;
  reason: string;
}

export type CheckVerdict = "passed" | "failed" | "pending";

const refusals = new Set(["failure", "neutral", "cancelled", "timed_out", "action_required", "skipped", "stale", "startup_failure"]);

/** A stale SHA, unfinished check or unknown result cannot authorize a merge or a new attempt. */
export function checkVerdict(check: CheckState | null, headSha: string): CheckVerdict {
  if (!check || check.sha !== headSha || check.status !== "completed") return "pending";
  if (check.conclusion === "success") return "passed";
  return refusals.has(check.conclusion ?? "") ? "failed" : "pending";
}

export function decideMerge(input: GateInput): GateDecision {
  if (input.prState === "merged") return { action: "done", reason: "the pull request is already merged" };
  if (input.prState !== "open") return { action: "park", reason: `the pull request is ${input.prState || "missing"}` };
  if (!input.headSha) return { action: "park", reason: "the pull request has no head commit" };
  if (input.inspectorApprovedSha !== input.headSha) return { action: "park", reason: "the Inspector did not approve the head commit" };

  const sonar = checkVerdict(input.sonarCheck, input.headSha);
  const ci = checkVerdict(input.ciCheck, input.headSha);
  const failed: string[] = [];
  if (sonar === "failed") failed.push(`SonarQube check ${input.sonarCheck?.conclusion}`);
  if (ci === "failed") failed.push(`CI tests ${input.ciCheck?.conclusion}`);
  // The quality gate does not say which commit it describes. If it says ERROR while the check on this SHA passed,
  // it may still show an older commit, so that is a reason to wait, not a failure.
  if (sonar === "failed" && input.gateStatus === "ERROR") failed.push("quality gate ERROR");
  if (failed.length > 0) return { action: "retry", reason: failed.join("; ") };

  if (sonar === "passed" && ci === "passed" && input.gateStatus === "OK") return { action: "merge", reason: "SonarQube, CI and the quality gate passed on the head commit" };

  const waitingFor: string[] = [];
  if (sonar === "pending") waitingFor.push("SonarQube check");
  if (ci === "pending") waitingFor.push("CI check");
  if (sonar !== "pending" && input.gateStatus !== "OK") waitingFor.push(`quality gate (${input.gateStatus ?? "unknown"})`);
  const what = waitingFor.join(", ");
  if (input.waitedMs >= input.timeoutMs) return { action: "park", reason: `no result after ${Math.round(input.waitedMs / 60000)} minutes: still waiting for ${what}` };
  return { action: "wait", reason: `waiting for ${what}` };
}

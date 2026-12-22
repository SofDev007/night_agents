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

type CheckVerdict = "passed" | "failed" | "pending";

function verdict(check: CheckState | null, headSha: string): CheckVerdict {
  if (!check || check.sha !== headSha || check.status !== "completed") return "pending";
  return check.conclusion === "success" ? "passed" : "failed";
}

export function decideMerge(input: GateInput): GateDecision {
  if (input.prState === "merged") return { action: "done", reason: "the pull request is already merged" };
  if (input.prState !== "open") return { action: "park", reason: `the pull request is ${input.prState || "missing"}` };
  if (!input.headSha) return { action: "park", reason: "the pull request has no head commit" };
  if (input.inspectorApprovedSha !== input.headSha) return { action: "park", reason: "the Inspector did not approve the head commit" };

  const sonar = verdict(input.sonarCheck, input.headSha);
  const ci = verdict(input.ciCheck, input.headSha);
  const failed: string[] = [];
  if (sonar === "failed") failed.push(`SonarQube check ${input.sonarCheck?.conclusion ?? "failed"}`);
  if (ci === "failed") failed.push(`CI tests ${input.ciCheck?.conclusion ?? "failed"}`);
  // The quality gate does not say which commit it describes, so it only counts once the SonarQube check on this SHA is done.
  if (sonar !== "pending" && input.gateStatus === "ERROR") failed.push("quality gate ERROR");
  if (failed.length > 0) return { action: "retry", reason: failed.join("; ") };

  if (sonar === "passed" && ci === "passed" && input.gateStatus === "OK") return { action: "merge", reason: "SonarQube, CI and the quality gate passed on the head commit" };

  const waitingFor: string[] = [];
  if (sonar === "pending") waitingFor.push("SonarQube check");
  if (ci === "pending") waitingFor.push("CI check");
  if (sonar !== "pending" && input.gateStatus !== "OK") waitingFor.push(`quality gate (${input.gateStatus ?? "unknown"})`);
  const what = waitingFor.join(", ") || "results";
  if (input.waitedMs >= input.timeoutMs) return { action: "park", reason: `no result after ${Math.round(input.waitedMs / 60000)} minutes: still waiting for ${what}` };
  return { action: "wait", reason: `waiting for ${what}` };
}

// The Gatekeeper's waiting and merging. It gathers facts and acts; the decision itself is `decideMerge`, which is pure.
import type { Config } from "../config.ts";
import type { Clock } from "../log.ts";
import type { GitHub } from "../adapters/github.ts";
import type { GateStatus, Sonar } from "../adapters/sonar.ts";
import type { GateResult } from "../ledger.ts";
import { checkVerdict, decideMerge, type CheckState, type GateAction, type GateDecision } from "./decide.ts";

export interface GatekeeperDeps {
  config: Pick<Config, "sonarCheckName" | "ciCheckName" | "gatePollMs" | "gateTimeoutMs">;
  clock: Clock;
  github: GitHub;
  sonar: Sonar;
  log(message: string): void;
}

export interface GateOutcome {
  action: Exclude<GateAction, "wait">;
  reason: string;
  gate: GateResult;
}

const MINUTE = 60_000;
/** How often to ask again for the failed conditions when the gate API lags behind the check. */
const CONDITION_TRIES = 5;

/** The gate status to record. It only counts once the SonarQube check on this commit is done. */
function gateResult(check: CheckState | null, sha: string, status: string | null): GateResult {
  const verdict = checkVerdict(check, sha);
  if (verdict === "pending") return "NONE";
  if (verdict === "failed") return status === "ERROR" || check?.conclusion === "failure" ? "ERROR" : "NONE";
  return status === "OK" || status === "ERROR" ? status : "NONE";
}

/** Why SonarQube refused this commit: the failed conditions, plus the PR's issues (which can be empty). */
async function refusalDetails(deps: GatekeeperDeps, pr: number, sonarFailed: boolean, first: GateStatus | null): Promise<string[]> {
  const details: string[] = [];
  if (sonarFailed) {
    let status = first;
    for (let i = 0; i < CONDITION_TRIES && status?.status !== "ERROR"; i++) {
      await deps.clock.sleep(deps.config.gatePollMs);
      status = await deps.sonar.gate(pr).catch(() => null);
    }
    if (status?.status === "ERROR" && status.failedConditions.length) details.push(`failed conditions: ${status.failedConditions.join(", ")}`);
  }
  const issues = await deps.sonar.prIssues(pr).catch(() => []);
  if (issues.length) details.push(`SonarQube issues: ${issues.map((i) => `${i.rule} at ${i.file}:${i.line ?? "?"} ${i.message}`).join("; ")}`);
  return details;
}

/** Polls until there is a result for exactly `sha`, or the time is up. */
export async function waitForGate(deps: GatekeeperDeps, pr: number, sha: string, approvedSha: string | null): Promise<GateOutcome> {
  const { config, clock } = deps;
  const started = clock.now().getTime();
  let loggedAt = -Infinity;
  for (;;) {
    const waitedMs = clock.now().getTime() - started;
    let decision: GateDecision;
    let sonarCheck: CheckState | null = null;
    let status: GateStatus | null = null;
    try {
      const pull = await deps.github.getPr(pr);
      if (pull.state === "open" && !pull.merged && pull.headSha !== sha && waitedMs < Math.min(MINUTE, config.gateTimeoutMs)) {
        // Right after a push GitHub can still show the previous head. Waiting is safe; after a minute the decision parks it.
        decision = { action: "wait", reason: "waiting for GitHub to show the pushed commit" };
      } else {
        // Never let checks for a different head authorize this attempt, even if the saved approval is stale.
        if (!pull.merged && pull.state === "open" && pull.headSha !== sha) {
          return { action: "park", gate: "NONE", reason: "GitHub did not show the pushed commit" };
        }
        const checks = pull.merged || pull.state !== "open" ? {} : await deps.github.checkRuns(sha, [config.sonarCheckName, config.ciCheckName]);
        sonarCheck = checks[config.sonarCheckName] ?? null;
        if (checkVerdict(sonarCheck, sha) !== "pending") status = await deps.sonar.gate(pr).catch(() => null);
        decision = decideMerge({
          headSha: pull.headSha, prState: pull.merged ? "merged" : pull.state,
          sonarCheck, ciCheck: checks[config.ciCheckName] ?? null,
          gateStatus: status?.status ?? null, inspectorApprovedSha: approvedSha, waitedMs, timeoutMs: config.gateTimeoutMs,
        });
      }
    } catch (error) {
      const why = (error as Error).message;
      decision = waitedMs >= config.gateTimeoutMs ? { action: "park", reason: `no result: ${why}` } : { action: "wait", reason: `not passed yet: ${why}` };
    }

    if (decision.action === "wait") {
      if (waitedMs - loggedAt >= MINUTE) {
        deps.log(`gate: ${decision.reason}`);
        loggedAt = waitedMs;
      }
      await clock.sleep(Math.min(Math.max(1, config.gatePollMs), config.gateTimeoutMs - waitedMs));
      continue;
    }

    const verdict = checkVerdict(sonarCheck, sha);
    let reason = decision.reason;
    // Until the SonarQube check on this commit is done, its API still describes an older one, so nothing is quoted from it.
    if (decision.action === "retry" && verdict !== "pending") {
      reason = [reason, ...await refusalDetails(deps, pr, verdict === "failed", status)].join("; ");
    }
    deps.log(`gate: ${decision.action}, ${reason}`);
    return { action: decision.action, reason, gate: gateResult(sonarCheck, sha, status?.status ?? null) };
  }
}

/**
 * Merges `sha`, and nothing else. Looks first whether the PR is already merged, so it is safe to repeat.
 * GitHub can briefly answer "not mergeable" right after the checks finish, so a refusal is tried again for a minute.
 */
export async function mergeApproved(deps: GatekeeperDeps, pr: number, sha: string, title: string): Promise<{ merged: boolean; reason: string }> {
  const started = deps.clock.now().getTime();
  for (;;) {
    try {
      const pull = await deps.github.getPr(pr);
      if (pull.merged) return { merged: true, reason: "the pull request is already merged" };
      if (pull.state !== "open") return { merged: false, reason: `merge refused: the pull request is ${pull.state}` };
      if (pull.headSha !== sha) return { merged: false, reason: "merge refused: the branch has moved since the gate passed" };
      await deps.github.merge(pr, sha, title);
      return { merged: true, reason: "" };
    } catch (error) {
      if (deps.clock.now().getTime() - started >= MINUTE) return { merged: false, reason: `merge refused: ${(error as Error).message}` };
      await deps.clock.sleep(Math.max(deps.config.gatePollMs, 1));
    }
  }
}

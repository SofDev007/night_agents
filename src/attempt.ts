// One attempt at one job, as an Omega workflow of eight checkpointed steps. See SPEC.md, "One attempt at one job".
import { agent, agentStep, defineWorkflow, tool, toolStep } from "@future-agi/omega-core/framework";
import type { ModelProvider } from "@future-agi/omega-core";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "./config.ts";
import type { Clock, Logger, Role } from "./log.ts";
import type { Git } from "./adapters/git.ts";
import type { GitHub } from "./adapters/github.ts";
import type { Sonar } from "./adapters/sonar.ts";
import type { Tirion, TirionResult } from "./adapters/tirion.ts";
import type { RunShell } from "./adapters/proc.ts";
import type { Leftovers } from "./leftovers.ts";
import { decideMerge, type GateAction } from "./gate/decide.ts";
import { appendLedger, type GateResult, type Outcome } from "./ledger.ts";
import { allowedFiles, branchOf, briefText, MAX_ATTEMPTS, parsePlan, parseReview, plannerPrompt, PLANNER_INSTRUCTIONS, type Job, type Plan } from "./jobs.ts";

export const STEPS = ["claim", "brief", "fix", "inspect", "publish", "gate", "settle", "record"] as const;
export type StepName = (typeof STEPS)[number];

export const STEP_ROLES: Record<StepName, Role> = {
  claim: "Crew", brief: "Planner", fix: "Fixer", inspect: "Inspector", publish: "Gatekeeper", gate: "Gatekeeper", settle: "Gatekeeper", record: "Crew",
};

export const INSPECTOR_INSTRUCTIONS = [
  "You are the Inspector of a night crew. You never edit code.",
  "You review one diff against its brief. Reject it if it does more or less than the brief asks, changes behaviour, or hides problems.",
  'Answer with one JSON object and nothing else: {"approve": true|false, "reason": "..."}.',
].join("\n");

export interface Paths {
  runDir: string;
  repoDir: string;
  worktreesDir: string;
  ledgerFile: string;
}

export interface AttemptDeps {
  config: Config;
  clock: Clock;
  log: Logger;
  git: Git;
  github: GitHub;
  sonar: Sonar;
  tirion: Tirion;
  shell: RunShell;
  leftovers: Leftovers;
  /** Asks the Inspector model; resolves to its raw answer. */
  review(prompt: string): Promise<string>;
  /** Environment for the target's own install and test commands: no keys. */
  targetEnv: NodeJS.ProcessEnv;
  paths: Paths;
}

/** What the crew starts an attempt with. */
export interface AttemptInput {
  job: Job;
  attempt: number;
  lastRefusal: string | null;
  resumeSessionId: string | null;
  /** Build on this commit (after a SonarQube or CI refusal) instead of the latest main. */
  buildOn: string | null;
}

/** Passed from step to step, and so saved in every checkpoint. Holds no secret. */
export interface AttemptState extends AttemptInput {
  startedAt: number;
  base: string;
  branch: string;
  worktree: string;
  briefPath: string;
  plannerPrompt: string;
  plan?: Plan;
  sha: string | null;
  sessionId: string | null;
  costUsd: number;
  approvedSha: string | null;
  pr: number | null;
  prUrl: string | null;
  gate: GateResult;
  decision?: GateAction;
  outcome?: Outcome;
  reason: string;
}

const STATE_SCHEMA = { type: "object", properties: { state: { type: "object" }, plan: {} }, required: ["state"], additionalProperties: true };

const MAX_DIFF_CHARS = 20_000;

async function withWaits(deps: AttemptDeps, job: string, run: () => Promise<TirionResult>): Promise<TirionResult> {
  let wait = deps.config.waitMs;
  for (;;) {
    const result = await run();
    if (result.status !== "usage-limit" && result.status !== "provider-lost") return result;
    const why = result.status === "usage-limit" ? "usage limit" : "provider connection lost";
    deps.log("Fixer", job, `waiting: ${why}, trying again in ${Math.round(wait / 1000)}s`);
    await deps.clock.sleep(wait);
    wait = Math.min(wait * 2, 30 * 60_000);
  }
}

export function createAttemptSteps(deps: AttemptDeps) {
  const { config, log } = deps;

  const claim = async (input: AttemptInput): Promise<AttemptState> => {
    const base = await deps.git.sync(config.targetRemote, deps.paths.repoDir);
    const briefDir = join(deps.paths.runDir, "briefs");
    mkdirSync(briefDir, { recursive: true });
    log("Crew", input.job.id, `attempt ${input.attempt} of ${MAX_ATTEMPTS} on ${input.job.file}, main is ${base.slice(0, 12)}`);
    return {
      ...input,
      startedAt: deps.clock.now().getTime(),
      base,
      branch: branchOf(input.job.id),
      worktree: join(deps.paths.worktreesDir, input.job.id),
      briefPath: join(briefDir, `${input.job.id}-attempt-${input.attempt}.md`),
      plannerPrompt: plannerPrompt(input.job, input.attempt, input.lastRefusal),
      sha: null, sessionId: input.resumeSessionId, costUsd: 0, approvedSha: null, pr: null, prUrl: null, gate: "NONE", reason: "",
    };
  };

  const fix = async (s: AttemptState, planAnswer: unknown): Promise<AttemptState> => {
    const plan = parsePlan(planAnswer);
    const state: AttemptState = { ...s, plan };
    if (!plan.safe) {
      log("Planner", s.job.id, `not safe: ${plan.reason || "no reason given"}`);
      return { ...state, outcome: "parked", reason: `the Planner called it unsafe: ${plan.reason || "no reason given"}` };
    }
    log("Planner", s.job.id, `brief: ${plan.goal || "fix the issue"}`);
    writeFileSync(s.briefPath, briefText(s.job, s.attempt, plan, s.lastRefusal));

    // This step may be running again after a crash: stop what the last run left behind, then start clean.
    const stopped = await deps.leftovers.stop(s.briefPath);
    if (stopped > 0) log("Fixer", s.job.id, `stopped ${stopped} leftover process${stopped > 1 ? "es" : ""}`);
    const start = s.buildOn ?? s.base;
    await deps.git.worktree(deps.paths.repoDir, s.worktree, s.branch, start);

    if (config.installCommand) {
      const install = await deps.shell(config.installCommand, { cwd: s.worktree, env: deps.targetEnv });
      if (install.code !== 0) return { ...state, outcome: "rejected", reason: `installing dependencies failed (exit ${install.code})` };
    }

    log("Fixer", s.job.id, s.resumeSessionId ? `Tirion resumes session ${s.resumeSessionId}` : "Tirion starts");
    const result = await withWaits(deps, s.job.id, () =>
      deps.tirion.run({ briefPath: s.briefPath, cwd: s.worktree, resumeSessionId: s.resumeSessionId, timeoutSec: 1200 }));
    if (result.status === "timed-out") await deps.leftovers.stop(s.briefPath);
    const after: AttemptState = { ...state, sessionId: result.sessionId ?? s.sessionId, costUsd: s.costUsd + result.costUsd };
    log("Fixer", s.job.id, `Tirion ${result.status} (exit ${result.exitCode}), cost $${result.costUsd.toFixed(2)}`);
    if (result.status !== "completed") return { ...after, outcome: "rejected", reason: `Tirion ${result.status}: ${result.error}`.slice(0, 500) };

    const sha = await deps.git.commitAll(s.worktree, `night: ${s.job.rule} in ${s.job.file} (${s.job.id})`);
    if (!sha) return { ...after, outcome: "rejected", reason: "Tirion changed nothing" };
    log("Fixer", s.job.id, `committed ${sha.slice(0, 12)}`);
    return { ...after, sha };
  };

  const inspect = async (s: AttemptState): Promise<AttemptState> => {
    if (s.outcome || !s.sha) return s;
    const start = s.buildOn ?? s.base;
    const allowed = allowedFiles(s.job);
    const changed = await deps.git.changedFiles(s.worktree, start, s.sha);
    const outside = changed.filter((f) => !allowed.includes(f));
    if (outside.length > 0) return { ...s, outcome: "rejected", reason: `outside-brief: ${outside.join(", ")}` };

    if (config.testCommand) {
      const tests = await deps.shell(config.testCommand, { cwd: s.worktree, env: deps.targetEnv });
      if (tests.code !== 0) return { ...s, outcome: "rejected", reason: `tests-failed: the target's tests fail (exit ${tests.code})` };
    }

    const diff = await deps.git.diff(s.worktree, start, s.sha);
    let answer = "";
    try {
      answer = await deps.review([
        `Job: ${s.job.id}`, `File: ${s.job.file}`, `Rule: ${s.job.rule}`, `Message: ${s.job.message}`,
        `Goal: ${s.plan?.goal ?? ""}`, `Acceptance: ${s.plan?.acceptance ?? ""}`, "", "Diff:", diff.slice(0, MAX_DIFF_CHARS),
      ].join("\n"));
    } catch (error) {
      log("Inspector", s.job.id, `review unavailable: ${(error as Error).message}`);
    }
    const review = parseReview(answer);
    if (!review.approve) return { ...s, outcome: "rejected", reason: `Inspector: ${review.reason || "not approved"}` };
    log("Inspector", s.job.id, `approved ${s.sha.slice(0, 12)}: ${review.reason || "ok"}`);
    return { ...s, approvedSha: s.sha };
  };

  const publish = async (s: AttemptState): Promise<AttemptState> => {
    if (s.outcome || !s.sha) return s;
    await deps.git.push(s.worktree, s.sha, s.branch);
    let pr = await deps.github.findPr(s.branch);
    if (!pr || pr.state !== "open") {
      const title = `night: ${s.job.rule} in ${s.job.file}`;
      const body = [`Job: ${s.job.id}`, `File: ${s.job.file}`, `Rule: ${s.job.rule}`, `Message: ${s.job.message}`, "", "Written by Tirion for the night crew."].join("\n");
      pr = await deps.github.openPr(s.branch, title, body);
      log("Gatekeeper", s.job.id, `opened PR #${pr.number}`);
    } else {
      log("Gatekeeper", s.job.id, `PR #${pr.number} already open`);
    }
    return { ...s, pr: pr.number, prUrl: pr.url };
  };

  const gate = async (s: AttemptState): Promise<AttemptState> => {
    if (s.outcome || !s.pr || !s.sha) return s;
    const started = deps.clock.now().getTime();
    let gateResult: GateResult = "NONE";
    for (;;) {
      const waitedMs = deps.clock.now().getTime() - started;
      let decision;
      try {
        const pr = await deps.github.getPr(s.pr);
        const checks = pr.headSha ? await deps.github.checkRuns(pr.headSha, [config.sonarCheckName, config.ciCheckName]) : {};
        const status = await deps.sonar.gate(s.pr).then((g) => g.status, () => "UNKNOWN");
        decision = decideMerge({
          headSha: pr.headSha, prState: pr.merged ? "merged" : pr.state,
          sonarCheck: checks[config.sonarCheckName] ?? null, ciCheck: checks[config.ciCheckName] ?? null,
          gateStatus: status, inspectorApprovedSha: s.approvedSha, waitedMs, timeoutMs: config.gateTimeoutMs,
        });
        if (status === "OK" || status === "ERROR") gateResult = status;
      } catch (error) {
        decision = waitedMs >= config.gateTimeoutMs
          ? { action: "park" as const, reason: `no result: ${(error as Error).message}` }
          : { action: "wait" as const, reason: `not passed yet: ${(error as Error).message}` };
      }
      if (decision.action === "wait") { await deps.clock.sleep(config.gatePollMs); continue; }
      log("Gatekeeper", s.job.id, `gate: ${decision.action}, ${decision.reason}`);
      let reason = decision.reason;
      if (decision.action === "retry") {
        const issues = await deps.sonar.prIssues(s.pr).catch(() => []);
        if (issues.length) reason += `; SonarQube issues: ${issues.map((i) => `${i.rule} at ${i.file}:${i.line ?? "?"} ${i.message}`).join("; ")}`;
      }
      return { ...s, gate: decision.action === "merge" || decision.action === "done" ? "OK" : gateResult, decision: decision.action, reason };
    }
  };

  const park = async (s: AttemptState, reason: string): Promise<AttemptState> => {
    if (s.pr) {
      await deps.github.addLabels(s.pr, ["needs-human"]).catch((e: Error) => log("Gatekeeper", s.job.id, `could not label PR #${s.pr}: ${e.message}`));
    }
    return { ...s, outcome: "parked", reason };
  };

  const settle = async (s: AttemptState): Promise<AttemptState> => {
    const last = s.attempt >= MAX_ATTEMPTS;
    if (s.outcome === "rejected") return last ? park(s, s.reason) : s;
    if (s.outcome) return s.outcome === "parked" ? park(s, s.reason) : s;
    if (!s.pr || !s.sha) return park(s, "nothing to settle");
    const pr = await deps.github.getPr(s.pr);
    if (pr.merged || s.decision === "done") return { ...s, outcome: "merged" };
    if (s.decision === "merge") {
      try {
        await deps.github.merge(s.pr, s.sha, `night: ${s.job.rule} in ${s.job.file} (#${s.pr})`);
      } catch (error) {
        const again = await deps.github.getPr(s.pr);
        if (!again.merged) return last ? park(s, `merge refused: ${(error as Error).message}`) : { ...s, outcome: "retry", reason: `merge refused: ${(error as Error).message}` };
      }
      log("Gatekeeper", s.job.id, `merged PR #${s.pr} at ${s.sha.slice(0, 12)}`);
      return { ...s, outcome: "merged" };
    }
    if (s.decision === "retry") return last ? park(s, s.reason) : { ...s, outcome: "retry" };
    return park(s, s.reason);
  };

  const record = async (s: AttemptState): Promise<AttemptState> => {
    const outcome = s.outcome ?? "parked";
    const written = appendLedger(deps.paths.ledgerFile, {
      job: s.job.id, kind: s.job.kind, issueKey: s.job.issueKey, attempt: s.attempt, sha: s.sha, pr: s.pr, prUrl: s.prUrl, gate: s.gate,
      outcome, reason: s.reason, durationMs: deps.clock.now().getTime() - s.startedAt, costUsd: Math.round(s.costUsd * 10000) / 10000,
      sessionId: s.sessionId, at: new Date(deps.clock.now()).toISOString(),
    });
    log("Crew", s.job.id, written ? `outcome ${outcome}${s.reason ? `: ${s.reason}` : ""}` : `attempt ${s.attempt} was already recorded`);
    return { ...s, outcome };
  };

  return { claim, fix, inspect, publish, gate, settle, record };
}

export type AttemptSteps = ReturnType<typeof createAttemptSteps>;

/** The workflow: each step is its own superstep, so each one is checkpointed. */
export function attemptWorkflow(steps: AttemptSteps, model: ModelProvider) {
  const stateTool = (name: StepName, run: (state: AttemptState, plan: unknown) => Promise<AttemptState>) => tool({
    name: `night_${name}`,
    description: `Night crew step: ${name}`,
    inputSchema: STATE_SCHEMA,
    execute: async (input: Record<string, unknown>) => (await run(input.state as AttemptState, input.plan)) as unknown as Record<string, never>,
  });
  const claimTool = tool({
    name: "night_claim",
    description: "Night crew step: claim",
    inputSchema: { type: "object", properties: { input: { type: "object" } }, required: ["input"], additionalProperties: true },
    execute: async (input: Record<string, unknown>) => (await steps.claim(input.input as AttemptInput)) as unknown as Record<string, never>,
  });
  const planner = agent({ id: "planner", name: "Planner", instructions: PLANNER_INSTRUCTIONS, model: model.id, tools: [] });
  const tools = {
    fix: stateTool("fix", steps.fix), inspect: stateTool("inspect", steps.inspect), publish: stateTool("publish", steps.publish),
    gate: stateTool("gate", steps.gate), settle: stateTool("settle", steps.settle), record: stateTool("record", steps.record),
  };
  const workflow = defineWorkflow({
    id: "night-attempt",
    name: "Night crew attempt",
    steps: [
      toolStep("claim", claimTool, { arguments: { input: "{{input}}" } }),
      // A model outage or an unusable answer leaves the brief empty, which counts as "not safe".
      agentStep("brief", planner, { input: "{{nodes.claim.content.plannerPrompt}}", onError: () => ({ update: { content: "" } }) }),
      toolStep("fix", tools.fix, { arguments: { state: "{{nodes.claim.content}}", plan: "{{nodes.brief.content}}" } }),
      toolStep("inspect", tools.inspect, { arguments: { state: "{{nodes.fix.content}}" } }),
      toolStep("publish", tools.publish, { arguments: { state: "{{nodes.inspect.content}}" } }),
      toolStep("gate", tools.gate, { arguments: { state: "{{nodes.publish.content}}" } }),
      toolStep("settle", tools.settle, { arguments: { state: "{{nodes.gate.content}}" } }),
      toolStep("record", tools.record, { arguments: { state: "{{nodes.settle.content}}" } }),
    ],
  });
  return { workflow, agents: [planner], tools: [claimTool, ...Object.values(tools)] };
}

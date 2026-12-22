// Wires the adapters together and runs jobs. Every outside call goes through an adapter in `Adapters`.
import { createModels } from "./adapters/models.ts";
import { createOmega, runAgent } from "@future-agi/omega-core/framework";
import type { AgentWorkflowCheckpoint, AgentWorkflowStreamEvent, ModelProvider } from "@future-agi/omega-core";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { writeAtomic } from "./state.ts";
export { writeAtomic } from "./state.ts";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { secretsOf, type Config } from "./config.ts";
import { postDiscord } from "./adapters/discord.ts";
import { writeReport } from "./report/report.ts";
import { createLogger, isoLocal, systemClock, type Clock, type Logger } from "./log.ts";
import { createGit, githubAuthEnv, type Git } from "./adapters/git.ts";
import { createGitHub, type GitHub } from "./adapters/github.ts";
import { createSonar, type Sonar } from "./adapters/sonar.ts";
import { createTirion, type Tirion } from "./adapters/tirion.ts";
import { runShell, type RunShell } from "./adapters/proc.ts";
import { createLeftovers, type Leftovers } from "./leftovers.ts";
import { attemptWorkflow, createAttemptSteps, INSPECTOR_INSTRUCTIONS, STEP_ROLES, STEPS, type AttemptInput, type AttemptState, type Paths, type StepName } from "./attempt.ts";
import { jobFinished, nextAttempt, readLedger, type LedgerLine } from "./ledger.ts";
import { jobFromIssue, jobFromUncoveredFile, MAX_ATTEMPTS, testJobId, type Job } from "./jobs.ts";

export const CREW_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

export interface Adapters {
  clock: Clock;
  git: Git;
  github: GitHub;
  sonar: Sonar;
  tirion: Tirion;
  shell: RunShell;
  leftovers: Leftovers;
  models: typeof createModels;
}

export function defaultAdapters(config: Config, env: NodeJS.ProcessEnv): Adapters {
  return {
    clock: systemClock,
    git: createGit({ remoteEnv: () => githubAuthEnv(config.targetRemote, config.githubToken), env: targetEnv(env) }),
    github: createGitHub({ apiUrl: config.githubApiUrl, token: config.githubToken, owner: config.owner, repo: config.repo }),
    sonar: createSonar({ apiUrl: config.sonarApiUrl, token: config.sonarToken, projectKey: config.sonarProjectKey }),
    tirion: createTirion({ bin: config.tirionBin, env }),
    shell: runShell,
    leftovers: createLeftovers(),
    models: createModels,
  };
}

const SECRET_NAME = /TOKEN|KEY|SECRET|WEBHOOK|PASSWORD|CREDENTIAL/i;

/** The environment for programs the crew runs in the target: everything except keys. */
export function targetEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !SECRET_NAME.test(name)));
}

export class AlreadyRunningError extends Error {
  constructor(pid: number) {
    super(`another crew is already running on this state folder (pid ${pid})`);
    this.name = "AlreadyRunningError";
  }
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

export interface Lock {
  release(): void;
  /** True when the lock was left by a crew that died: this start follows a stop. */
  tookOver: boolean;
}

/** Takes the state folder's lock. A lock left by a dead process is taken over. */
export function takeLock(stateDir: string, pid = process.pid): Lock {
  mkdirSync(stateDir, { recursive: true });
  const file = join(stateDir, "crew.lock");
  let tookOver = false;
  for (let tries = 0; tries < 5; tries++) {
    try {
      const fd = openSync(file, "wx");
      writeSync(fd, JSON.stringify({ pid }));
      closeSync(fd);
      const release = () => { try { if (JSON.parse(readFileSync(file, "utf8")).pid === pid) rmSync(file, { force: true }); } catch { /* already gone */ } };
      return { release, tookOver };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let owner = 0;
      try { owner = Number(JSON.parse(readFileSync(file, "utf8")).pid) || 0; } catch { /* half-written: treat as stale */ }
      if (owner && owner !== pid && alive(owner)) throw new AlreadyRunningError(owner);
      rmSync(file, { force: true });
      tookOver = true;
    }
  }
  throw new Error("could not take the lock on the state folder");
}

/** The run folder: the unfinished one named in `current-run`, else a new one. */
export function openRunDir(stateDir: string, clock: Clock): string {
  const pointer = join(stateDir, "current-run");
  if (existsSync(pointer)) {
    const name = readFileSync(pointer, "utf8").trim();
    if (name && existsSync(join(stateDir, name))) return join(stateDir, name);
  }
  const stamp = isoLocal(clock.now()).slice(0, 19).replace(/:/g, "-");
  let name = stamp;
  for (let n = 2; existsSync(join(stateDir, name)); n++) name = `${stamp}-${n}`;
  mkdirSync(join(stateDir, name), { recursive: true });
  writeAtomic(pointer, name);
  return join(stateDir, name);
}

export interface Crew {
  config: Config;
  log: Logger;
  paths: Paths;
  adapters: Adapters;
  /** Finds a job by id among the open SonarQube issues and uncovered files. */
  findJob(id: string): Promise<Job | null>;
  /** Every job the Scout can see now: open SonarQube issues, then uncovered files. */
  scan(): Promise<Job[]>;
  /** Finishes the attempt a stopped crew left in its checkpoint, then the rest of that job. Returns the job, or null. */
  resume(): Promise<Job | null>;
  /** Runs attempts until the job is merged or parked. */
  runJob(job: Job): Promise<LedgerLine[]>;
  /** The jobs of `jobs` that still need an attempt. */
  unfinished(jobs: readonly Job[]): Job[];
  report(): Promise<void>;
  close(): void;
}

interface SavedCheckpoint {
  job: string;
  attempt: number;
  input: AttemptInput;
  checkpoint: AgentWorkflowCheckpoint;
}

/** The saved checkpoint, or null when there is none or it cannot be read. */
export function readCheckpoint(file: string): SavedCheckpoint | null {
  if (!existsSync(file)) return null;
  try {
    const saved = JSON.parse(readFileSync(file, "utf8")) as SavedCheckpoint;
    return saved && saved.input && saved.checkpoint && Array.isArray(saved.checkpoint.nextNodeIds) ? saved : null;
  } catch {
    return null;
  }
}

export async function openCrew(config: Config, adapters: Adapters): Promise<Crew> {
  const stateDir = resolve(config.stateDir);
  const lock = takeLock(stateDir);
  const release = lock.release;
  try {
    const runDir = openRunDir(stateDir, adapters.clock);
    const paths: Paths = { runDir, repoDir: join(stateDir, "target"), worktreesDir: join(stateDir, "worktrees"), ledgerFile: join(runDir, "ledger.jsonl") };
    const log = createLogger({ file: join(runDir, "night-shift.log"), clock: adapters.clock, secrets: secretsOf(config) });
    const crewSha = await adapters.git.ownSha(CREW_ROOT);
    log("Crew", undefined, `night crew ${crewSha.slice(0, 12)} on ${config.targetRepo}; Planner, Inspector and Reporter use ${config.model}; Fixer is Tirion`);
    const heartbeat = setInterval(() => log("Crew", undefined, "heartbeat"), 5 * 60_000);
    heartbeat.unref();

    const models = adapters.models(config, adapters.clock, log);
    const review = async (prompt: string, job: string) => {
      const model = models("Inspector", job);
      const out = await runAgent({ id: "inspector", name: "Inspector", instructions: INSPECTOR_INSTRUCTIONS, model: model.id, tools: [] }, prompt, { providers: [model], maxTurns: 1 });
      return typeof out.content === "string" ? out.content : JSON.stringify(out.content);
    };
    const steps = createAttemptSteps({
      config, clock: adapters.clock, log, git: adapters.git, github: adapters.github, sonar: adapters.sonar, tirion: adapters.tirion,
      shell: adapters.shell, leftovers: adapters.leftovers, review, targetEnv: targetEnv(process.env), paths,
    });
    const checkpointFile = join(runDir, "checkpoint.json");

    if (lock.tookOver) log("Crew", undefined, "resumed after a stop: the last crew ended without closing");

    async function runAttempt(input: AttemptInput, from?: AgentWorkflowCheckpoint): Promise<AttemptState> {
      // Persist only the answer. Retries still get a fresh attempt number and refusal in the Fixer brief.
      const file = join(runDir, "briefs", `${input.job.id}.plan.json`);
      const planner = models("Planner", input.job.id);
      const cached: ModelProvider = {
        ...planner,
        async generate(request) {
          if (existsSync(file)) return { content: JSON.parse(readFileSync(file, "utf8")) };
          const answer = await planner.generate(request);
          writeAtomic(file, JSON.stringify(answer.content));
          return answer;
        },
      };
      const { workflow, agents, tools } = attemptWorkflow(steps, cached);
      const app = createOmega({ providers: [cached], agents, tools, maxTurns: 1 });
      // A step counts as done only once the checkpoint that holds it is on disk.
      const finished: StepName[] = [];
      const onEvent = async (event: AgentWorkflowStreamEvent) => {
        const step = event.nodeId as StepName | undefined;
        if (event.kind === "workflow.checkpointed" && event.checkpoint) {
          const saved: SavedCheckpoint = { job: input.job.id, attempt: input.attempt, input, checkpoint: event.checkpoint };
          writeAtomic(checkpointFile, JSON.stringify(saved));
          for (const s of finished.splice(0)) log(STEP_ROLES[s], input.job.id, `step ${s} done`);
        } else if (step && (STEPS as readonly string[]).includes(step)) {
          if (event.kind === "workflow.step.started") {
            log(STEP_ROLES[step], input.job.id, `step ${step} start`);
            if (config.stepDelayMs > 0) await adapters.clock.sleep(config.stepDelayMs);
          } else if (event.kind === "workflow.step.finished") {
            finished.push(step);
          } else if (event.kind === "workflow.step.failed") {
            log(STEP_ROLES[step], input.job.id, `step ${step} failed: ${event.error ?? "unknown error"}`);
          }
        }
      };
      const value = input as unknown as Record<string, never>;
      const out = from
        ? await app.resumeWorkflow(workflow, value, { checkpoint: from, onEvent })
        : await app.runWorkflow(workflow, value, { onEvent });
      const record = out.steps.find((s) => s.nodeId === "record" && s.status === "succeeded");
      const content = (record?.output as { content?: AttemptState } | undefined)?.content;
      if (out.status !== "succeeded" || !content) {
        const failed = out.steps.find((s) => s.status === "failed");
        throw new Error(`attempt ${input.attempt} of ${input.job.id} stopped in step ${failed?.nodeId ?? "?"}: ${failed?.error ?? out.status}`);
      }
      rmSync(checkpointFile, { force: true });
      return content;
    }

    const unfinished = (jobs: readonly Job[]) => {
      const ledger = readLedger(paths.ledgerFile);
      return jobs.filter((j) => !jobFinished(ledger, j.id) && nextAttempt(ledger, j.id) <= MAX_ATTEMPTS);
    };

    async function runJob(job: Job): Promise<LedgerLine[]> {
      let lastRefusal: string | null = null;
      let resumeSessionId: string | null = null;
      let buildOn: string | null = null;
      for (;;) {
        const ledger = readLedger(paths.ledgerFile);
        const mine = ledger.filter((l) => l.job === job.id);
        if (jobFinished(ledger, job.id)) return mine;
        const attempt = nextAttempt(ledger, job.id);
        if (attempt > MAX_ATTEMPTS) return mine;
        const previous = mine.at(-1);
        if (previous) {
          lastRefusal = previous.reason;
          resumeSessionId = previous.sessionId;
          buildOn = previous.outcome === "retry" ? previous.sha : null;
        }
        const result = await runAttempt({ job, attempt, lastRefusal, resumeSessionId, buildOn });
        log("Crew", job.id, `attempt ${attempt} ended: ${result.outcome}`);
      }
    }

    return {
      config, log, paths, adapters, runJob, unfinished,
      async scan() {
        const issues = await adapters.sonar.openIssues();
        const files = await adapters.sonar.uncoveredFiles(config.coverageBelow).catch((error: Error) => {
          log("Scout", undefined, `could not read coverage: ${error.message}`);
          return [] as string[];
        });
        const jobs = [...issues.map(jobFromIssue), ...files.map(jobFromUncoveredFile)];
        log("Scout", undefined, `found ${issues.length} open issue${issues.length === 1 ? "" : "s"} and ${files.length} low-coverage file${files.length === 1 ? "" : "s"}`);
        return jobs;
      },
      async resume() {
        const saved = readCheckpoint(checkpointFile);
        if (!saved) {
          if (existsSync(checkpointFile)) log("Crew", undefined, "the saved checkpoint could not be read; starting the job again");
          rmSync(checkpointFile, { force: true });
          return null;
        }
        const { input, checkpoint } = saved;
        const done = readLedger(paths.ledgerFile).some((l) => l.job === input.job.id && l.attempt === input.attempt);
        if (done) {
          rmSync(checkpointFile, { force: true });
          return input.job;
        }
        const next = checkpoint.nextNodeIds.find((id) => (STEPS as readonly string[]).includes(id)) ?? checkpoint.nextNodeIds[0] ?? "the end";
        const at = (STEPS as readonly string[]).indexOf(next);
        log("Crew", input.job.id, `resumed attempt ${input.attempt}, picked up again ${at >= 0 ? `from step ${at + 1} of ${STEPS.length} (${next})` : `at ${next}`}`);
        const result = await runAttempt(input, checkpoint);
        log("Crew", input.job.id, `attempt ${input.attempt} ended: ${result.outcome}`);
        await runJob(input.job);
        return input.job;
      },
      async findJob(id) {
        const issues = await adapters.sonar.openIssues();
        const issue = issues.find((i) => `issue-${i.key}` === id);
        if (issue) return jobFromIssue(issue);
        if (id.startsWith("test-")) {
          const file = (await adapters.sonar.uncoveredFiles(config.coverageBelow)).find((f) => testJobId(f) === id);
          if (file) return jobFromUncoveredFile(file);
        }
        return null;
      },
      async report() {
        await writeReport(runDir, {
          secrets: [...secretsOf(config), config.discordWebhookUrl],
          log: (message) => log("Reporter", undefined, message),
          post: config.discordWebhookUrl ? (body) => postDiscord(config.discordWebhookUrl, body) : undefined,
          wording: async (prompt) => {
            const model = models("Reporter");
            const out = await runAgent({
              id: "reporter", name: "Reporter", model: model.id, tools: [],
              instructions: "You are the Reporter. Given the ledger totals, choose the most informative opening sentence from options. Return that sentence exactly and nothing else.",
            }, prompt, { providers: [model], maxTurns: 1 });
            return typeof out.content === "string" ? out.content : "";
          },
        });
        rmSync(join(stateDir, "current-run"), { force: true });
      },
      close() {
        clearInterval(heartbeat);
        release();
      },
    };
  } catch (error) {
    release();
    throw error;
  }
}

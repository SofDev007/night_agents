import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { runProcess, type RunProcess } from "./proc.ts";

const IDENTITY = ["-c", "user.name=night-crew", "-c", "user.email=night-crew@users.noreply.github.com"];
// Override target-controlled helpers on every invocation, including credentialed remote operations.
const SAFE = [
  "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
  "-c", "core.autocrlf=false", "-c", "core.longpaths=true",
];

export interface Git {
  /** Clones the target once, or fetches it when the clone exists. Returns the SHA of `origin/main`. */
  sync(remote: string, dir: string): Promise<string>;
  show(dir: string, base: string, file: string): Promise<string>;
  /** A fresh worktree on `branch`, reset to `base`. Safe to call again. */
  worktree(repoDir: string, dir: string, branch: string, base: string): Promise<void>;
  /** Commits everything in the worktree. Returns the new SHA, or null when nothing changed. */
  commitAll(dir: string, message: string): Promise<string | null>;
  /** Unified diff between two commits. */
  diff(dir: string, from: string, to: string): Promise<string>;
  /** Files changed between two commits. */
  changedFiles(dir: string, from: string, to: string): Promise<string[]>;
  /** Pushes `sha` to `branch` on origin. */
  push(dir: string, sha: string, branch: string): Promise<void>;
  /** The SHA of a ref, or null. */
  revParse(dir: string, ref: string): Promise<string | null>;
  /** The crew's own commit, or "unknown". */
  ownSha(dir: string): Promise<string>;
}

export class GitError extends Error {
  constructor(args: readonly string[], stderr: string) {
    super(`git ${args.filter((a) => !a.startsWith("http.")).slice(0, 3).join(" ")} failed: ${stderr.trim().split("\n").slice(-3).join(" ")}`);
    this.name = "GitError";
  }
}

export interface GitOptions {
  run?: RunProcess;
  /** Extra environment for commands that talk to the remote (such as an auth header through GIT_CONFIG_*). */
  remoteEnv?: () => NodeJS.ProcessEnv;
  env?: NodeJS.ProcessEnv;
}

/** Git credentials for an https GitHub remote, passed through the environment so they never show in a command line. */
export function githubAuthEnv(remote: string, token: string): NodeJS.ProcessEnv {
  if (!/^https:\/\//i.test(remote) || !token) return {};
  const origin = new URL(remote).origin;
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  return { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `http.${origin}/.extraheader`, GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`, GIT_TERMINAL_PROMPT: "0" };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Renames, retrying while a virus scanner holds the new files (EPERM, EACCES, EBUSY). */
export async function renameWithRetry(from: string, to: string, tries = 10): Promise<void> {
  for (let i = 1; ; i++) {
    try { renameSync(from, to); return; } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (i >= tries || !["EPERM", "EACCES", "EBUSY"].includes(code)) throw error;
      await sleep(100 * i);
    }
  }
}

export function createGit(options: GitOptions = {}): Git {
  const run = options.run ?? runProcess;
  const baseEnv = options.env ?? process.env;
  async function git(cwd: string, args: string[], remote = false): Promise<string> {
    const env = remote && options.remoteEnv ? { ...baseEnv, ...options.remoteEnv() } : baseEnv;
    const result = await run("git", [...SAFE, ...args], { cwd, env });
    if (result.code !== 0) throw new GitError(args, result.stderr);
    // Source line numbers depend on preserving leading blank lines.
    return args[0] === "show" ? result.stdout : result.stdout.trim();
  }
  return {
    async sync(remote, dir) {
      if (!existsSync(dir)) {
        // Clone next to the target and rename, so a crash mid-clone never leaves a half clone in place.
        const partial = `${dir}.partial`;
        rmSync(partial, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        mkdirSync(dirname(dir), { recursive: true });
        await git(dirname(dir), ["clone", "-q", "-c", "core.autocrlf=false", "-c", "core.longpaths=true", "--no-checkout", remote, partial], true);
        await renameWithRetry(partial, dir);
      } else {
        await git(dir, ["fetch", "-q", "--prune", "origin"], true);
      }
      return git(dir, ["rev-parse", "origin/main"]);
    },
    show: (dir, base, file) => git(dir, ["show", `${base}:${file}`]),
    async worktree(repoDir, dir, branch, base) {
      if (existsSync(dir)) {
        try {
          await git(dir, ["checkout", "-q", "-f", "-B", branch, base]);
          await git(dir, ["reset", "-q", "--hard", base]);
          await git(dir, ["clean", "-q", "-fdx"]);
          return;
        } catch {
          rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        }
      }
      await git(repoDir, ["worktree", "prune"]);
      mkdirSync(dirname(dir), { recursive: true });
      await git(repoDir, ["worktree", "add", "-q", "-f", "-B", branch, dir, base]);
    },
    async commitAll(dir, message) {
      await git(dir, ["add", "-A"]);
      const status = await git(dir, ["status", "--porcelain"]);
      if (!status) return null;
      await git(dir, [...IDENTITY, "commit", "-q", "-m", message]);
      return git(dir, ["rev-parse", "HEAD"]);
    },
    diff: (dir, from, to) => git(dir, ["diff", "--no-color", "--no-ext-diff", `${from}..${to}`]),
    async changedFiles(dir, from, to) {
      const out = await git(dir, ["diff", "--name-only", `${from}..${to}`]);
      return out.split("\n").map((l) => l.trim()).filter(Boolean);
    },
    async push(dir, sha, branch) {
      await git(dir, ["push", "-q", "-f", "origin", `${sha}:refs/heads/${branch}`], true);
    },
    async revParse(dir, ref) {
      try { return await git(dir, ["rev-parse", "--verify", "-q", ref]); } catch { return null; }
    },
    async ownSha(dir) {
      try { return await git(dir, ["rev-parse", "HEAD"]); } catch { return "unknown"; }
    },
  };
}

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { createGit } from "../src/adapters/git.ts";
import { runProcess } from "../src/adapters/proc.ts";

test("crew Git disables hooks and fsmonitor, including pre-push in a target clone", async () => {
  const root = mkdtempSync(join(tmpdir(), "crew git "));
  const origin = join(root, "origin");
  const clone = join(root, "target");
  const work = join(root, "work");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const crew = createGit({ run: async (command, args, options) => {
    expect(args).toContain("core.fsmonitor=false");
    expect(args).toContain("core.hooksPath=/dev/null");
    return runProcess(command, args, options);
  } });
  try {
    git(root, "init", "-q", "-b", "main", origin);
    git(origin, "-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-q", "--allow-empty", "-m", "seed");
    const base = await crew.sync(origin, clone);
    const hooks = join(clone, ".git", "hooks");
    git(clone, "config", "core.hooksPath", hooks);
    writeFileSync(join(hooks, "pre-push"), "#!/bin/sh\ntouch hook-ran\n", { mode: 0o755 });
    const branch = "night/test";
    await crew.worktree(clone, work, branch, base);
    // Positive control: the worktree really inherits this executable hook from the clone.
    const marker = join(work, "hook-ran");
    git(work, "hook", "run", "pre-push");
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);
    writeFileSync(join(work, "change.txt"), "\n  change\n");
    const sha = await crew.commitAll(work, "change");
    expect(sha).toBeTruthy();
    writeFileSync(join(work, "change.txt"), "uncommitted");
    expect(await crew.show(clone, sha!, "change.txt")).toBe("\n  change\n");
    await crew.push(work, sha!, branch);
    expect(git(origin, "rev-parse", `refs/heads/${branch}`)).toBe(sha);
    expect(existsSync(marker)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});

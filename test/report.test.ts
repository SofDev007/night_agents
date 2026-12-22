import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { postDiscord } from "../src/adapters/discord.ts";
import { appendLedger, type LedgerLine } from "../src/ledger.ts";
import { buildFacts } from "../src/report/facts.ts";
import { writeReport } from "../src/report/report.ts";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "crew report "));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const add = (line: LedgerLine) => appendLedger(join(dir, "ledger.jsonl"), line);
  const read = () => readFileSync(join(dir, "morning-report.md"), "utf8");
  return { dir, add, read };
}

function row(attempt: number, outcome: LedgerLine["outcome"]): LedgerLine {
  return { job: "issue-A", kind: "issue", issueKey: "A", attempt, sha: null, pr: null, prUrl: null,
    gate: "NONE", outcome, reason: `reason ${attempt}`, costUsd: 0.1, durationMs: 50, sessionId: null, at: "" };
}

test("counts attempts and genuine log events, not quoted messages or checkpoint details", () => {
  const facts = buildFacts([row(1, "retry"), row(2, "rejected"), row(3, "merged")], [
    "t | Crew | - | resumed after a stop: stale lock", "t | Crew | issue-A | resumed attempt 1",
    "t | Fixer | issue-A | waiting: usage limit", "t | Crew | issue-A | outcome parked: waiting: usage limit", "partial",
  ]);
  expect(facts).toMatchObject({ attempts: 3, crashes: 1, waits: 1, costUsd: 0.3, needsYou: [] });
  expect(facts.refused.map((r) => r.attempt)).toEqual([1, 2]);
});

test("Caught red-handed keeps every refusal including ones later fixed and the last parked attempt", async () => {
  const t = fixture();
  t.add(row(1, "retry"));
  t.add(row(2, "merged"));
  t.add({ ...row(1, "rejected"), job: "issue-B", reason: "weak-tests" });
  t.add({ ...row(2, "parked"), job: "issue-B", reason: "sensitive\nreason", prUrl: "https://example.test/2" });
  const text = await writeReport(t.dir, { wording: async () => "Merged 999 PRs!", secrets: ["sensitive"] });
  expect(text).toBe(t.read());
  expect(text).not.toMatch(/999|sensitive/);
  expect(text).toContain("Cost: $0.40");
  const refused = text.split("## Caught red-handed")[1];
  expect(refused).toContain("issue-A, attempt 1 (retry): reason 1");
  expect(refused).toContain("weak-tests");
  expect(refused).toContain("https://example.test/2: *** reason");
  expect(refused).not.toContain("(merged)");
});

test("writes before delivery, falls back offline and does not post again on rebuild", async () => {
  const t = fixture();
  t.add(row(1, "merged"));
  const post = vi.fn(async (body: string) => { expect(t.read()).toBe(body); return true; });
  await writeReport(t.dir, { wording: async () => { throw new Error("offline"); }, post });
  expect(t.read()).toContain("Merged: 1");
  await writeReport(t.dir, { wording: async () => "The morning report is ready.", post });
  expect(t.read()).toContain("The morning report is ready.");
  expect(post).toHaveBeenCalledTimes(1);
});

test("an empty night works; a rejected delivery can retry but a lost reply cannot duplicate a post", async () => {
  const t = fixture();
  await expect(writeReport(t.dir)).rejects.toThrow("No log or ledger");
  writeFileSync(join(t.dir, "night-shift.log"), "");
  await writeReport(t.dir, { post: async () => false });
  expect(t.read()).toContain("Attempts: 0");
  const post = vi.fn(async () => { throw new Error("lost reply"); });
  await writeReport(t.dir, { post });
  await writeReport(t.dir, { post });
  expect(post).toHaveBeenCalledTimes(1);
});

test.each([50, 2000, 3000])("Discord limits %i characters and disables mentions", async (length) => {
  const text = "x".repeat(length);
  await postDiscord("https://example.test", text, async (_, init) => {
    const body = JSON.parse(String(init?.body));
    expect(body.allowed_mentions.parse).toEqual([]);
    expect(body.content.length).toBeLessThanOrEqual(2000);
    if (length <= 2000) expect(body.content).toBe(text);
    else expect(body.content).toContain("morning-report.md");
    return new Response(null, { status: 204 });
  });
});

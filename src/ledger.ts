import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { JobKind } from "./jobs.ts";

export type Outcome = "merged" | "retry" | "rejected" | "parked";
export type GateResult = "OK" | "ERROR" | "NONE";

export interface LedgerLine {
  job: string;
  kind: JobKind;
  issueKey: string | null;
  attempt: number;
  sha: string | null;
  pr: number | null;
  prUrl: string | null;
  gate: GateResult;
  outcome: Outcome;
  reason: string;
  durationMs: number;
  costUsd: number;
  sessionId: string | null;
  at: string;
}

/** Every whole line of the ledger. A half-written or broken line is skipped. */
export function readLedger(file: string): LedgerLine[] {
  if (!existsSync(file)) return [];
  const out: LedgerLine[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const value = JSON.parse(line);
      if (value && typeof value === "object" && typeof value.job === "string") out.push(value);
    } catch { /* a line cut short by a crash */ }
  }
  return out;
}

/** Appends one line per attempt. Returns false when that attempt is already recorded. */
export function appendLedger(file: string, line: LedgerLine): boolean {
  if (readLedger(file).some((l) => l.job === line.job && l.attempt === line.attempt)) return false;
  mkdirSync(dirname(file), { recursive: true });
  // Start on a fresh line if a crash left the last one unfinished.
  const prefix = existsSync(file) && !/(^|\n)$/.test(readFileSync(file, "utf8")) ? "\n" : "";
  appendFileSync(file, prefix + JSON.stringify(line) + "\n");
  return true;
}

/** True when the job needs no more attempts. */
export function jobFinished(lines: readonly LedgerLine[], job: string): boolean {
  return lines.some((l) => l.job === job && (l.outcome === "merged" || l.outcome === "parked"));
}

/** The next attempt number of a job: one past its last recorded attempt. */
export function nextAttempt(lines: readonly LedgerLine[], job: string): number {
  return lines.filter((l) => l.job === job).reduce((n, l) => Math.max(n, l.attempt), 0) + 1;
}

import type { LedgerLine } from "../ledger.ts";

export function buildFacts(ledgerLines: readonly LedgerLine[], logLines: readonly string[]) {
  const merged = ledgerLines.filter((line) => line.outcome === "merged");
  const parked = ledgerLines.filter((line) => line.outcome === "parked");
  const refused = ledgerLines.filter((line) => line.outcome !== "merged");
  const needsYou = parked.map(({ job, prUrl, reason }) => ({ job, prUrl, reason }));
  // The ledger records ten-thousandths of a dollar. Round only the display to cents.
  const units = ledgerLines.reduce((sum, line) => sum + Math.round(line.costUsd * 10_000), 0);
  let crashes = 0;
  let waits = 0;
  for (const line of logLines) {
    const message = line.split(" | ", 4)[3];
    if (message?.startsWith("resumed after a stop")) crashes++;
    if (message?.startsWith("waiting:")) waits++;
  }
  return { merged, parked, refused, needsYou, attempts: ledgerLines.length, costUsd: units / 10_000, crashes, waits };
}

export type Facts = ReturnType<typeof buildFacts>;

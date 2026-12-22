import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { readLedger, type LedgerLine } from "../ledger.ts";
import { scrub } from "../log.ts";
import { writeAtomic } from "../state.ts";
import { buildFacts, type Facts } from "./facts.ts";

interface Reporter {
  wording?: (prompt: string) => Promise<string>;
  post?: (report: string) => Promise<boolean>;
  secrets?: readonly string[];
  log?: (message: string) => void;
}

// Only accept wording that is true for this ledger. All numbers and links come from code.
async function introduction(facts: Facts, reporter: Reporter) {
  const options = ["Here’s the night shift summary.", "The morning report is ready."];
  if (facts.parked.length) options.unshift("Some jobs need your attention.");
  else if (facts.merged.length) options.unshift("The crew had a steady night.");
  if (!reporter.wording) return options[0];
  const prompt = JSON.stringify({ merged: facts.merged.length, parked: facts.parked.length, refused: facts.refused.length, options });
  try {
    const answer = (await reporter.wording(prompt)).trim();
    if (options.includes(answer)) return answer;
  } catch { /* The ledger is sufficient without the model. */ }
  reporter.log?.("using ledger wording: Reporter unavailable or invalid response");
  return options[0];
}

function render(facts: Facts, intro: string, secrets: readonly string[]) {
  const row = (line: LedgerLine) => {
    const link = line.prUrl ? ` — ${line.prUrl}` : "";
    return scrub(`- ${line.job}, attempt ${line.attempt} (${line.outcome})${link}: ${line.reason || "no reason recorded"}`, secrets);
  };
  const section = (title: string, lines: LedgerLine[]) => ["", `## ${title}`, "", ...(lines.length ? lines.map(row) : ["None."])];
  return [
    "# Morning report", "", intro, "",
    `Attempts: ${facts.attempts} · Merged: ${facts.merged.length} · Parked: ${facts.parked.length} · Refused: ${facts.refused.length}`,
    `Restarts: ${facts.crashes} · Waits: ${facts.waits} · Cost: $${facts.costUsd.toFixed(2)}`,
    ...section("Needs you — parked jobs", facts.parked),
    ...section("Merged", facts.merged),
    ...section("Caught red-handed", facts.refused), "",
  ].join("\n");
}

async function deliver(dir: string, report: string, reporter: Reporter) {
  const marker = join(dir, "discord-delivery");
  if (!reporter.post || existsSync(marker)) return;
  // Webhooks have no idempotency key. Reserve before POST so a lost reply cannot cause a duplicate.
  writeAtomic(marker, "pending");
  try {
    if (await reporter.post(report)) {
      writeAtomic(marker, "sent");
      reporter.log?.("posted morning report to Discord");
    } else {
      rmSync(marker);
      reporter.log?.("Discord refused the report; local copy retained");
    }
  } catch {
    reporter.log?.("Discord delivery uncertain; check the channel before reposting");
  }
}

export async function writeReport(dir: string, reporter: Reporter = {}) {
  const log = join(dir, "night-shift.log");
  const ledger = join(dir, "ledger.jsonl");
  if (!existsSync(log) && !existsSync(ledger)) throw new Error("No log or ledger for this run");
  const lines = existsSync(log) ? readFileSync(log, "utf8").split(/\r?\n/) : [];
  const facts = buildFacts(readLedger(ledger), lines);
  const report = render(facts, await introduction(facts, reporter), reporter.secrets ?? []);
  writeAtomic(join(dir, "morning-report.md"), report);
  reporter.log?.("wrote morning-report.md");
  await deliver(dir, report, reporter);
  return report;
}

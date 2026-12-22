type Rule = "test-deleted" | "test-skipped" | "assertion-removed" | "suppression-added" | "protected-file" | "outside-brief" | "too-large";
interface Violation { rule: Rule; file: string; detail: string }
interface DiffInput { diff: string; allowedFiles: readonly string[]; maxLines?: number }

const testPath = /(?:(?:^|\/)(?:tests?|__tests__|spec)\/)|(?:\.(?:test|spec)\.[cm]?[jt]sx?$)/i;
const protectedPath = /(?:^|\/)(?:\.github\/|\.sonar(?:cloud|scanner)?(?:[./]|$)|sonar(?:cloud|qube)?[-.](?:project|scanner|config|properties)|(?:npm-shrinkwrap|package-lock|packages\.lock)\.json$|pnpm-lock\.ya?ml$|bun\.lockb$|[^/]+\.lock$)/i;
const suppression = /\bNOSONAR\b|eslint-disable|@ts-(?:ignore|expect-error)|\b(?:c8|v8|istanbul|coverage|node:coverage)[ -]+ignore\b/i;
const skipped = /\b(?:test|it|describe|suite)\s*\.\s*(?:skip|todo|only|skipIf|runIf)\b|\bx(?:it|test|describe)\s*\(|\b(?:skip|todo|only)\s*:\s*(?:true|['"])|\bthis\.skip\s*\(/;
const assertion = /\b(?:assert(?:\.\w+)*|expect|should)\s*\(/g;
const testCase = /\b(?:it|test|describe|suite)\s*\(/g;
const vacuous = /\bassert(?:\.ok)?\s*\(\s*true\s*[,)]|\bexpect\s*\(\s*true\s*\)\.to(?:BeTruthy\(\)|Be\(true\))/;

function pathOf(header: string): string {
  const path = header.split("\t")[0];
  return path.replace(/^"?[ab]\//, "").replace(/"$/, "");
}

// Git may emit only mode or rename metadata, without ---/+++ or a hunk.
function paths(lines: string[]) {
  const split = lines[0].lastIndexOf(" b/");
  let before = pathOf(lines[0].slice(0, split));
  let after = pathOf(lines[0].slice(split + 1));
  for (const line of lines) {
    if (line.startsWith("@@")) break;
    if (line.startsWith("--- ")) before = pathOf(line.slice(4));
    if (line.startsWith("+++ ")) after = pathOf(line.slice(4));
    if (line.startsWith("rename from ")) before = line.slice(12);
    if (line.startsWith("rename to ")) after = line.slice(10);
    if (line.startsWith("deleted file mode")) after = "/dev/null";
  }
  return { before, after };
}

function changes(lines: string[]) {
  const added: string[] = [], removed: string[] = [];
  let inHunk = false;
  for (const line of lines) {
    if (line.startsWith("@@")) inHunk = true;
    if (!inHunk) continue;
    if (line.startsWith("+")) added.push(line.slice(1));
    if (line.startsWith("-")) removed.push(line.slice(1));
  }
  return { added, removed };
}

function countCalls(lines: string[], pattern: RegExp): number {
  return lines.filter((line) => !line.trimStart().startsWith("//")).join("\n").match(pattern)?.length ?? 0;
}

export function inspectDiff({ diff, allowedFiles, maxLines = 150 }: DiffInput) {
  const violations: Violation[] = [];
  let total = 0;
  for (const section of diff.split(/^diff --git /m).slice(1)) {
    const lines = section.split(/\r?\n/);
    const { before, after } = paths(lines);
    const { added, removed } = changes(lines);
    total += added.length + removed.length;
    const file = after === "/dev/null" ? before : after;
    const reject = (rule: Rule, detail: string) => violations.push({ rule, file, detail });
    for (const path of new Set([before, after])) {
      if (path === "/dev/null") continue;
      if (protectedPath.test(path)) violations.push({ rule: "protected-file", file: path, detail: "protected configuration or lockfile" });
      if (!allowedFiles.includes(path)) violations.push({ rule: "outside-brief", file: path, detail: "not in allowed files" });
    }
    if (added.some((line) => suppression.test(line))) reject("suppression-added", "warning or coverage suppression");
    if (!testPath.test(before) && !testPath.test(after)) continue;
    if (!testPath.test(after) || countCalls(removed, testCase) > countCalls(added, testCase)) {
      reject("test-deleted", "test removed or renamed out of discovery");
    }
    if (skipped.test(added.join("\n"))) reject("test-skipped", "disabled or focused test");
    if (countCalls(removed, assertion) > countCalls(added, assertion) ||
        (countCalls(removed, assertion) > 0 && added.some((line) => vacuous.test(line)))) {
      reject("assertion-removed", "assertion removed or weakened");
    }
  }
  if (total > maxLines) violations.push({ rule: "too-large", file: "*", detail: `${total} changed lines exceeds ${maxLines}` });
  return { ok: violations.length === 0, violations };
}

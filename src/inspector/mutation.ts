import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { runProcess, runShell, type RunShell } from "../adapters/proc.ts";

interface MutationInput {
  cwd: string;
  file: string;
  testCommand: string;
  testFile?: string;
  env?: NodeJS.ProcessEnv;
  shell?: RunShell;
}

const opposite = new Map([
  ["===", "!=="], ["!==", "==="], ["==", "!="], ["!=", "=="],
  [">=", "<"], ["<=", ">"], [">", "<="], ["<", ">="], ["&&", "||"], ["||", "&&"],
]);

// Skip comments, quoted text, arrows and shifts before looking for a comparison.
const tokens = /\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`|=>|>>>?|<<|[!=]==?|[<>]=?|&&|\|\||\breturn[ \t]+([\w$]+)(?=[ \t]*[;}\r\n])/g;

function mutant(source: string): string | null {
  let fallback: string | null = null;
  for (const match of source.matchAll(tokens)) {
    const [token, value] = match;
    const end = match.index + token.length;
    const replacement = opposite.get(token);
    if (replacement) return source.slice(0, match.index) + replacement + source.slice(end);
    if (value && !fallback) {
      const changed = value === "undefined" ? "null" : "undefined";
      fallback = source.slice(0, end - value.length) + changed + source.slice(end);
    }
  }
  return fallback;
}

function insideWorktree(cwd: string, file: string) {
  const path = realpathSync(resolve(cwd, file));
  const local = relative(realpathSync(cwd), path);
  if (isAbsolute(local) || local === ".." || local.startsWith(`..${sep}`)) throw new Error("mutation outside worktree");
  return path;
}

export async function mutationCheck({ cwd, file, testCommand, testFile, env, shell = runShell }: MutationInput) {
  if (!testCommand) return { killed: false, tried: 0, reason: "no test command" };
  const path = insideWorktree(cwd, file);
  const original = readFileSync(path);
  const changed = mutant(original.toString("utf8"));
  if (!changed) return { killed: false, tried: 0, reason: "no suitable mutation" };
  // Only narrow a known runner. Never interpolate a target-controlled filename into a shell command.
  const run = testFile && testCommand === "node --test"
    ? () => runProcess(process.execPath, ["--test", insideWorktree(cwd, testFile)], { cwd, env })
    : () => shell(testCommand, { cwd, env });
  if ((await run()).code !== 0) return { killed: false, tried: 0, reason: "tests already fail without mutation" };
  try {
    writeFileSync(path, changed);
    const result = await run();
    const killed = result.code === 1 && !/SyntaxError|ENOENT|ETIMEDOUT/.test(result.stdout + result.stderr);
    return { killed, tried: 1, reason: killed ? "test detected the mutation" : "no test failure detected for the mutation" };
  } finally {
    writeFileSync(path, original);
  }
}

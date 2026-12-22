// STAND-INS for GitHub, SonarQube Cloud, Discord and the AI model: one local HTTP server, plus a real git repo.
// Used only by tests. Every merge is checked against the truth, so a wrong merge is always caught.
import http from "node:http";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

const FILES = {
  ".gitattributes": "* text=auto eol=lf\n", // Git for Windows would otherwise check files out with CRLF
  "package.json": JSON.stringify({ name: "sample-target", version: "1.0.0", type: "module", scripts: { test: "node --test" } }, null, 2) + "\n",
  "src/clamp.js": "export function clamp(n, lo, hi) {\n  const unused = 1;\n  return n < lo ? lo : n > hi ? hi : n;\n}\n",
  "src/slug.js": "export function slug(text) {\n  const unused = 1;\n  return text.trim().toLowerCase().replaceAll(\" \", \"-\");\n}\n",
  "src/total.js": "export function total(items) {\n  const unused = 1;\n  return items.reduce((sum, item) => sum + item, 0);\n}\n",
  "src/shipping.js": "export function shipping(cost) {\n  if (cost >= 50) return 0;\n  return 5;\n}\n",
  "test/clamp.test.js": "import { test } from \"node:test\";\nimport assert from \"node:assert/strict\";\nimport { clamp } from \"../src/clamp.js\";\n\ntest(\"clamp\", () => {\n  assert.equal(clamp(9, 0, 5), 5);\n  assert.equal(clamp(3, 0, 5), 3);\n});\n",
  "test/slug.test.js": "import { test } from \"node:test\";\nimport assert from \"node:assert/strict\";\nimport { slug } from \"../src/slug.js\";\n\ntest(\"slug\", () => {\n  assert.equal(slug(\" Night Shift \"), \"night-shift\");\n});\n",
  "test/total.test.js": "import { test } from \"node:test\";\nimport assert from \"node:assert/strict\";\nimport { total } from \"../src/total.js\";\n\ntest(\"total\", () => {\n  assert.equal(total([1, 2, 3]), 6);\n});\n"
};
export const ISSUES = {
  AX1: { file: "src/clamp.js", line: 2 }, AX2: { file: "src/slug.js", line: 2 }, AX3: { file: "src/total.js", line: 2 }
};
const MODEL = {
  Planner: () => JSON.stringify({ safe: true, reason: "small, local change", goal: "Fix the issue without changing behaviour", acceptance: "All tests pass" }),
  Inspector: () => JSON.stringify({ approve: true, reason: "matches the brief" }),
  Reporter: () => "The crew had a steady night."
};

/** options: issues, untested, tirion {jobs, delayMs, holdFirst}, model {Planner, Inspector, Reporter}, sonar {pendingPolls, gateErrors, hidePrIssues},
 *  holdReply: "pr-opened" | "merged" (GitHub does the work, but the first answer never arrives) */
export async function createWorld(options = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "night-")));
  const bare = join(dir, "target.git"), seed = join(dir, "seed");
  mkdirSync(seed);
  for (const [name, body] of Object.entries(FILES)) { mkdirSync(dirname(join(seed, name)), { recursive: true }); writeFileSync(join(seed, name), body); }
  git(seed, "init", "-q", "-b", "main"); git(seed, "add", ".");
  git(seed, "-c", "user.name=seed", "-c", "user.email=seed@example.test", "commit", "-qm", "seed");
  git(dir, "clone", "-q", "--bare", seed, bare);
  writeFileSync(join(dir, "scenario.json"), JSON.stringify({ tirion: { jobs: {}, ...options.tirion } }));
  // Windows ends Node's own children when the crew is killed, but not everything a real Tirion may have started.
  // So the stand-in works in a detached process, which outlives the crew and has to be found and stopped.
  const tirion = join(dir, "tirion.mjs");
  writeFileSync(tirion, `import { spawn } from "node:child_process";
const child = spawn(process.execPath, [${JSON.stringify(join(here, "tirion.mjs"))}, ...process.argv.slice(2)], { detached: true, windowsHide: true, stdio: "inherit", env: { ...process.env, STANDIN_DIR: ${JSON.stringify(dir)} } });
child.once("error", (error) => { console.error(error); process.exit(1); });
child.once("exit", (code) => process.exit(code ?? 1));
`);

  let held = false;
  const effects = [], pulls = [], polls = new Map(), analysed = new Map();
  let gateErrors = options.sonar?.gateErrors ?? 0;
  const pendingPolls = options.sonar?.pendingPolls ?? 1;
  const refSha = (ref) => { try { return git(bare, "rev-parse", "--verify", "-q", `refs/heads/${ref}`); } catch { return null; } };
  const added = (sha) => git(bare, "diff", `${git(bare, "merge-base", "main", sha)}..${sha}`).split("\n").filter((l) => l.startsWith("+")).join("\n");
  const truth = (sha) => ({ gate: added(sha).includes("BAD") ? "ERROR" : "OK", ci: added(sha).includes("BREAKS-CI") ? "failure" : "success" });
  const view = (p) => ({ number: p.number, html_url: `https://example.test/pull/${p.number}`, state: p.merged ? "closed" : "open", merged: p.merged, merged_at: p.merged ? p.mergedAt : null,
    title: p.title, labels: p.labels.map((name) => ({ name })), head: { ref: p.head, sha: p.merged ? p.mergedSha : refSha(p.head) }, base: { ref: "main" } });
  const log = (kind, data = {}) => effects.push({ at: Date.now(), kind, ...data });

  function route(method, url, body) {
    const path = url.pathname, q = url.searchParams;
    let m;
    if (path.endsWith("/chat/completions")) {
      const text = JSON.stringify(body.messages);
      const role = ["Planner", "Inspector", "Reporter"].find((r) => text.includes(`You are the ${r}`));
      if (!role) return [400, { error: { message: "stand-in: instructions must contain 'You are the Planner', 'You are the Inspector' or 'You are the Reporter'" } }];
      log("model", { role });
      const answer = (options.model?.[role] ?? MODEL[role])(text);
      return answer === null ? [500, { error: { message: "stand-in model outage" } }] : ["MODEL", answer];
    }
    if (path === "/discord") { log("discord", { content: body.content }); return [204, null]; }
    if (path === "/api/issues/search") {
      const pr = q.get("pullRequest");
      if (pr) {
        const sha = analysed.get(Number(pr));
        const failing = sha && truth(sha).gate === "ERROR" && !options.sonar?.hidePrIssues;
        const issues = failing ? [{ key: "NEW1", rule: "javascript:S125", severity: "MAJOR", message: "Remove this commented out code.", component: "sample:src/clamp.js", line: 5, status: "OPEN" }] : [];
        return [200, { total: issues.length, paging: { pageIndex: 1, pageSize: 100, total: issues.length }, issues }];
      }
      const open = (options.issues ?? ["AX1"]).filter((k) => git(bare, "show", `main:${ISSUES[k].file}`).includes("unused"));
      return [200, { total: open.length, paging: { pageIndex: 1, pageSize: 100, total: open.length }, issues: open.map((key) => ({ key, rule: "javascript:S1481", severity: "MINOR", type: "CODE_SMELL",
        message: "Remove the declaration of the unused 'unused' variable.", component: `sample:${ISSUES[key].file}`, line: ISSUES[key].line, status: "OPEN" })) }];
    }
    if (path === "/api/measures/component_tree") {
      const covered = git(bare, "ls-tree", "-r", "--name-only", "main").includes("test/shipping.test.js");
      const components = (options.untested ?? []).filter(() => !covered).map((p) => ({ key: `sample:${p}`, path: p, qualifier: "FIL", measures: [{ metric: "coverage", value: "0.0" }, { metric: "uncovered_lines", value: "3" }] }));
      return [200, { paging: { pageIndex: 1, pageSize: 100, total: components.length }, components }];
    }
    if (path === "/api/qualitygates/project_status") {
      if (gateErrors > 0) { gateErrors--; return [500, { errors: [{ msg: "stand-in outage" }] }]; }
      // Like the real API, this never says which commit it describes, and after a push it can be out of date.
      const sha = analysed.get(Number(q.get("pullRequest")));
      const status = sha ? truth(sha).gate : "NONE";
      return [200, { projectStatus: { status, conditions: status === "ERROR" ? [{ status: "ERROR", metricKey: "new_violations", comparator: "GT", errorThreshold: "0", actualValue: "1" }] : [] } }];
    }
    if ((m = /^\/repos\/[^/]+\/[^/]+\/commits\/([0-9a-f]{40})\/check-runs$/.exec(path))) {
      const sha = m[1], n = (polls.get(sha) ?? 0) + 1; polls.set(sha, n);
      const done = n > pendingPolls, t = truth(sha), pr = pulls.find((p) => refSha(p.head) === sha);
      if (done && pr) analysed.set(pr.number, sha);
      const run = (name, conclusion) => ({ name, head_sha: sha, status: done ? "completed" : "in_progress", conclusion: done ? conclusion : null });
      const runs = [run("SonarCloud Code Analysis", t.gate === "OK" ? "success" : "failure"), run("test", t.ci)];
      return [200, { total_count: runs.length, check_runs: runs }];
    }
    if (/^\/repos\/[^/]+\/[^/]+\/pulls$/.test(path)) {
      if (method === "GET") {
        const head = q.get("head")?.split(":").at(-1), state = q.get("state") ?? "open";
        return [200, pulls.filter((p) => (!head || p.head === head) && (state === "all" || (state === "closed") === p.merged)).map((p) => { const { merged, ...rest } = view(p); return rest; })]; // the real list has merged_at, not merged
      }
      if (pulls.some((p) => p.head === body.head && !p.merged)) return [422, { message: "A pull request already exists" }];
      if (!refSha(body.head)) return [422, { message: "head branch does not exist" }];
      const p = { number: pulls.length + 1, head: body.head, title: body.title, merged: false, labels: [] };
      pulls.push(p); log("pr-opened", { number: p.number, head: p.head });
      return [201, view(p)];
    }
    if ((m = /\/pulls\/(\d+)$/.exec(path))) { const p = pulls[m[1] - 1]; return p ? [200, view(p)] : [404, { message: "Not Found" }]; }
    if ((m = /\/issues\/(\d+)\/labels$/.exec(path))) { const p = pulls[m[1] - 1]; p.labels.push(...body.labels.filter((l) => !p.labels.includes(l))); log("labelled", { number: p.number, labels: body.labels }); return [200, []]; }
    if ((m = /\/issues\/(\d+)\/comments$/.exec(path))) { log("comment", { number: Number(m[1]), body: body.body }); return [201, { id: 1 }]; }
    if ((m = /\/pulls\/(\d+)\/merge$/.exec(path)) && method === "PUT") {
      const p = pulls[m[1] - 1], sha = refSha(p.head);
      if (p.merged) { log("merge-refused", { number: p.number, why: "already merged" }); return [405, { message: "Pull Request is not mergeable" }]; }
      if (body?.sha && body.sha !== sha) { log("merge-refused", { number: p.number, why: "sha" }); return [409, { message: "Head branch was modified" }]; }
      const t = truth(sha), sonarDone = (polls.get(sha) ?? 0) > pendingPolls;
      git(bare, "update-ref", "refs/heads/main", sha);
      Object.assign(p, { merged: true, mergedSha: sha, mergedAt: new Date().toISOString() });
      log("merged", { number: p.number, head: p.head, sha, sentSha: body?.sha ?? null, allowed: t.gate === "OK" && t.ci === "success" && sonarDone });
      return [200, { sha, merged: true }];
    }
    return [404, { message: `stand-in has no route for ${method} ${path}` }];
  }

  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let status, out;
      try { [status, out] = route(req.method, new URL(req.url, "http://x"), raw ? JSON.parse(raw) : undefined); }
      catch (error) { log("standin-error", { error: String(error) }); [status, out] = [500, { message: String(error) }]; }
      if (options.holdReply && !held && effects.at(-1)?.kind === options.holdReply) { held = true; return; }
      if (status === "MODEL") {
        const usage = { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 }, base = { id: "c1", model: "stand-in", created: 0 };
        if (JSON.parse(raw).stream) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          const chunk = (delta, finish_reason, extra = {}) => res.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }], ...extra })}\n\n`);
          chunk({ role: "assistant", content: out }, null); chunk({}, "stop", { usage }); res.end("data: [DONE]\n\n");
        } else { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: out }, finish_reason: "stop" }], usage })); }
        return;
      }
      res.writeHead(status, { "content-type": "application/json" }); res.end(out === null ? undefined : JSON.stringify(out));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}`;
  const lines = (name) => { const f = join(dir, name); return existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").filter(Boolean) : []; };

  return {
    dir, url, effects, pulls, truth,
    stateDir: join(dir, "runs"),
    env: {
      NIGHT_STATE_DIR: join(dir, "runs"), NIGHT_INSTALL_COMMAND: "", NIGHT_TEST_COMMAND: "node --test",
      NIGHT_GATE_POLL_MS: "20", NIGHT_GATE_TIMEOUT_MS: "4000", NIGHT_WAIT_MS: "30", NIGHT_STEP_DELAY_MS: "0",
      TARGET_REMOTE: bare, TARGET_REPO: "owner/sample", GITHUB_API_URL: url, GITHUB_TOKEN: "standin-github-secret",
      SONAR_API_URL: url, SONAR_PROJECT_KEY: "sample", SONAR_TOKEN: "standin-sonar-secret",
      SONAR_CHECK_NAME: "SonarCloud Code Analysis", CI_CHECK_NAME: "test", TIRION_BIN: tirion,
      OMEGA_MODEL_BASE_URL: `${url}/v1`, OMEGA_MODEL: "stand-in", OMEGA_MODEL_API_KEY: "standin-model-secret",
      DISCORD_WEBHOOK_URL: `${url}/discord`
    },
    of: (kind) => effects.filter((e) => e.kind === kind),
    tirionCalls: () => lines("tirion-calls.jsonl").map((l) => JSON.parse(l)),
    edits: () => lines("edits.log"),
    release: () => writeFileSync(join(dir, "release"), ""), // lets a Tirion held by holdFirst finish
    onMain: (file) => { try { return git(bare, "show", `main:${file}`); } catch { return null; } },
    close: async () => { writeFileSync(join(dir, "release"), ""); server.closeAllConnections(); await new Promise((r) => server.close(r)); await new Promise((r) => setTimeout(r, 60)); rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
  };
}

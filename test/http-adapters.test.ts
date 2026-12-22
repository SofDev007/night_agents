import { describe, expect, test } from "vitest";
import { HttpError, jsonClient, type Fetch } from "../src/adapters/http.ts";
import { createGitHub } from "../src/adapters/github.ts";
import { createSonar } from "../src/adapters/sonar.ts";

type Route = (method: string, url: URL, body: any) => [number, unknown];

function fakeFetch(route: Route) {
  const seen: { method: string; url: string; headers: Record<string, string>; body: any }[] = [];
  const fetch: Fetch = async (url, init) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    seen.push({ method: init?.method ?? "GET", url, headers: init?.headers as Record<string, string>, body });
    const [status, out] = route(init?.method ?? "GET", new URL(url), body);
    return new Response(out === undefined ? null : typeof out === "string" ? out : JSON.stringify(out), { status });
  };
  return { fetch, seen };
}

describe("jsonClient", () => {
  test("parses JSON, keeps plain text, and errors without headers", async () => {
    const { fetch } = fakeFetch((_m, url) => (url.pathname === "/text" ? [200, "plain"] : url.pathname === "/empty" ? [204, undefined] : [404, { message: "gone" }]));
    const client = jsonClient({ baseUrl: "http://x", headers: { authorization: "Bearer secret" }, fetch });
    expect(await client.request("GET", "/text")).toBe("plain");
    expect(await client.request("GET", "/empty")).toBeUndefined();
    const error: HttpError = await client.request("GET", "/missing?token=1").catch((e: HttpError) => e) as HttpError;
    expect(error).toBeInstanceOf(HttpError);
    expect(error.message).toBe("GET /missing answered 404: gone");
    expect(error.message).not.toContain("secret");
  });
});

const pull = (n: number, extra: object = {}) => ({ number: n, html_url: `u/${n}`, state: "open", merged_at: null, head: { ref: "night/a", sha: "s" }, labels: [{ name: "x" }], ...extra });

describe("github", () => {
  test("finds, opens, reads and merges a PR", async () => {
    const { fetch, seen } = fakeFetch((method, url) => {
      if (url.pathname.endsWith("/pulls") && method === "GET") return [200, [pull(1, { state: "closed", merged_at: "t" }), pull(2), { ...pull(3), head: { ref: "other", sha: "z" } }]];
      if (url.pathname.endsWith("/pulls") && method === "POST") return [201, pull(4)];
      if (method === "PUT") return [200, { merged: true }];
      if (url.pathname.endsWith("/pulls/2")) return [200, pull(2, { merged: true })];
      return [200, {}];
    });
    const gh = createGitHub({ apiUrl: "http://gh", token: "tok", owner: "o", repo: "r", fetch });
    expect(await gh.findPr("night/a")).toMatchObject({ number: 2, merged: false, labels: ["x"] });
    expect((await gh.openPr("night/a", "t", "b")).number).toBe(4);
    expect((await gh.getPr(2)).merged).toBe(true);
    await gh.merge(2, "abc", "title");
    await gh.addLabels(2, ["needs-human"]);
    await gh.comment(2, "hi");
    expect(seen.find((s) => s.method === "PUT")?.body).toMatchObject({ sha: "abc" });
    expect(seen[0]!.headers.authorization).toBe("Bearer tok");
  });
  test("a successful HTTP response must confirm the merge", async () => {
    const { fetch } = fakeFetch(() => [200, { merged: false }]);
    const gh = createGitHub({ apiUrl: "http://gh", token: "t", owner: "o", repo: "r", fetch });
    await expect(gh.merge(2, "abc", "title")).rejects.toThrow(/did not confirm/);
  });
  test("openPr finds the open PR after a 422, and otherwise throws", async () => {
    let list: unknown[] = [pull(5)];
    const { fetch } = fakeFetch((method) => (method === "POST" ? [422, { message: "exists" }] : [200, list]));
    const gh = createGitHub({ apiUrl: "http://gh", token: "t", owner: "o", repo: "r", fetch });
    expect((await gh.openPr("night/a", "t", "b")).number).toBe(5);
    list = [];
    await expect(gh.openPr("night/a", "t", "b")).rejects.toThrow(/422/);
    expect(await gh.findPr("night/a")).toBeNull();
  });
  test("check runs: newest by name and sha, null when absent", async () => {
    const { fetch } = fakeFetch(() => [200, { check_runs: [
      { id: 1, name: "Sonar", head_sha: "s", status: "completed", conclusion: "failure" },
      { id: 2, name: "Sonar", head_sha: "s", status: "completed", conclusion: "success" },
      { id: 3, name: "test", head_sha: "other", status: "completed", conclusion: "success" },
    ] }]);
    const gh = createGitHub({ apiUrl: "http://gh", token: "t", owner: "o", repo: "r", fetch });
    expect(await gh.checkRuns("s", ["Sonar", "test"])).toEqual({ Sonar: { sha: "s", status: "completed", conclusion: "success" }, test: null });
  });
});

describe("sonar", () => {
  test("reads every page of issues", async () => {
    const { fetch, seen } = fakeFetch((_m, url) => {
      const page = Number(url.searchParams.get("p"));
      const issues = page === 1 ? [{ key: "A", rule: "r", component: "k:src/a.js", line: 2 }] : page === 2 ? [{ key: "B", rule: "r", component: "x:src/b.js" }] : [];
      return [200, { issues, paging: { pageIndex: page, pageSize: 1, total: 2 } }];
    });
    const sonar = createSonar({ apiUrl: "http://s", token: "t", projectKey: "k", fetch });
    const issues = await sonar.openIssues();
    expect(issues.map((i) => [i.key, i.file, i.line])).toEqual([["A", "src/a.js", 2], ["B", "src/b.js", null]]);
    expect(seen).toHaveLength(2);
    await sonar.prIssues(3);
    expect(seen.at(-1)!.url).toContain("pullRequest=3");
  });
  test("quality gate and its failed conditions", async () => {
    const { fetch } = fakeFetch(() => [200, { projectStatus: { status: "ERROR", conditions: [
      { status: "ERROR", metricKey: "new_violations", comparator: "GT", errorThreshold: "0", actualValue: "1" }, { status: "OK", metricKey: "x" }] } }]);
    const sonar = createSonar({ apiUrl: "http://s", token: "t", projectKey: "k", fetch });
    expect(await sonar.gate(1)).toEqual({ status: "ERROR", failedConditions: ["new_violations is 1 (must not be GT 0)"] });
    const empty = createSonar({ apiUrl: "http://s", token: "t", projectKey: "k", fetch: fakeFetch(() => [200, {}]).fetch });
    expect((await empty.gate(1)).status).toBe("NONE");
  });
  test("sorts across coverage pages, excludes missing measures and uses a strict threshold", async () => {
    const file = (path: string, value: string) => ({ path, measures: [{ metric: "coverage", value }] });
    const { fetch } = fakeFetch((_method, url) => [200, { paging: { total: 501 }, components: url.searchParams.get("p") === "1"
      ? [file("medium", "49.9"), file("boundary", "50"), file("full", "100"), { path: "unknown" }, file("empty", " ")]
      : [file("low", "9"), file("zero", "0"), file("bad", "N/A"), file("negative", "-1")] }]);
    const sonar = createSonar({ apiUrl: "http://s", token: "t", projectKey: "k", fetch });
    expect(await sonar.uncoveredFiles()).toEqual(["zero"]);
    expect(await sonar.uncoveredFiles(0)).toEqual([]);
    expect(await sonar.uncoveredFiles(50)).toEqual(["zero", "low", "medium"]);
    expect(await sonar.uncoveredFiles(100)).toEqual(["zero", "low", "medium", "boundary"]);
  });
  test("uncovered files", async () => {
    const { fetch } = fakeFetch(() => [200, { paging: { total: 2 }, components: [
      { path: "src/a.js", measures: [{ metric: "coverage", value: "0.0" }] }, { path: "src/b.js", measures: [{ metric: "coverage", value: "50" }] }] }]);
    expect(await createSonar({ apiUrl: "http://s", token: "t", projectKey: "k", fetch }).uncoveredFiles()).toEqual(["src/a.js"]);
  });
});

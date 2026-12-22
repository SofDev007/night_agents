import { jsonClient, type Fetch, HttpError } from "./http.ts";

export interface PullRequest {
  number: number;
  url: string;
  state: "open" | "closed";
  merged: boolean;
  headSha: string | null;
  headRef: string;
  labels: string[];
}

export interface Check {
  sha: string;
  status: string;
  conclusion: string | null;
}

export interface GitHub {
  /** The newest PR whose head is `branch`, open or closed, or null. */
  findPr(branch: string): Promise<PullRequest | null>;
  openPr(branch: string, title: string, body: string): Promise<PullRequest>;
  /** The single-PR endpoint, the only one that has `merged`. */
  getPr(number: number): Promise<PullRequest>;
  /** For each name, the newest check run with that name on `sha`, or null. One request. */
  checkRuns(sha: string, names: readonly string[]): Promise<Record<string, Check | null>>;
  /** Merges only if the head is still `sha`. */
  merge(number: number, sha: string, title: string): Promise<void>;
  addLabels(number: number, labels: string[]): Promise<void>;
  comment(number: number, body: string): Promise<void>;
}

interface RawPull {
  number: number;
  html_url: string;
  state: "open" | "closed";
  merged?: boolean;
  merged_at?: string | null;
  head: { ref: string; sha: string | null };
  labels?: { name: string }[];
}

function toPull(raw: RawPull): PullRequest {
  return {
    number: raw.number,
    url: raw.html_url,
    state: raw.state,
    merged: raw.merged ?? Boolean(raw.merged_at),
    headSha: raw.head?.sha ?? null,
    headRef: raw.head?.ref,
    labels: (raw.labels ?? []).map((l) => l.name),
  };
}

export function createGitHub(options: { apiUrl: string; token: string; owner: string; repo: string; fetch?: Fetch }): GitHub {
  const client = jsonClient({
    baseUrl: options.apiUrl,
    fetch: options.fetch,
    headers: { authorization: `Bearer ${options.token}`, "x-github-api-version": "2022-11-28", "user-agent": "night-crew" },
  });
  const base = `/repos/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.repo)}`;
  return {
    async findPr(branch) {
      const head = encodeURIComponent(`${options.owner}:${branch}`);
      const list = await client.request<RawPull[]>("GET", `${base}/pulls?head=${head}&state=all&per_page=100`);
      const mine = (list ?? []).filter((p) => p.head?.ref === branch).sort((a, b) => b.number - a.number);
      return mine.length ? toPull(mine[0]!) : null;
    },
    async openPr(branch, title, body) {
      try {
        return toPull(await client.request<RawPull>("POST", `${base}/pulls`, { title, head: branch, base: "main", body }));
      } catch (error) {
        // Another attempt may have opened it already: look it up instead of failing.
        if (error instanceof HttpError && error.status === 422) {
          const found = await this.findPr(branch);
          if (found && found.state === "open") return found;
        }
        throw error;
      }
    },
    async getPr(number) {
      return toPull(await client.request<RawPull>("GET", `${base}/pulls/${number}`));
    },
    async checkRuns(sha, names) {
      const out = await client.request<{ check_runs?: { name: string; head_sha: string; status: string; conclusion: string | null; id?: number }[] }>(
        "GET", `${base}/commits/${sha}/check-runs?per_page=100`);
      const result: Record<string, Check | null> = {};
      for (const name of names) {
        const runs = (out?.check_runs ?? []).filter((r) => r.name === name && r.head_sha === sha);
        const newest = runs.reduce<typeof runs[number] | null>((latest, run) => {
          if (!latest || (run.id ?? 0) > (latest.id ?? 0)) return run;
          return latest;
        }, null);
        result[name] = newest ? { sha: newest.head_sha, status: newest.status, conclusion: newest.conclusion } : null;
      }
      return result;
    },
    async merge(number, sha, title) {
      const result = await client.request<{ merged: boolean }>("PUT", `${base}/pulls/${number}/merge`, { sha, merge_method: "squash", commit_title: title });
      if (result?.merged !== true) throw new Error("GitHub did not confirm the merge");
    },
    async addLabels(number, labels) {
      await client.request("POST", `${base}/issues/${number}/labels`, { labels });
    },
    async comment(number, body) {
      await client.request("POST", `${base}/issues/${number}/comments`, { body });
    },
  };
}

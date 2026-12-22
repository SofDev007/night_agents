import { jsonClient, type Fetch } from "./http.ts";

export interface SonarIssue {
  key: string;
  rule: string;
  severity: string;
  type: string;
  message: string;
  file: string;
  line: number | null;
}

export interface GateStatus {
  status: string;
  failedConditions: string[];
}

export interface Sonar {
  /** Every open issue of the project's main branch, across all pages. */
  openIssues(): Promise<SonarIssue[]>;
  /** The quality gate of a pull request. */
  gate(pr: number): Promise<GateStatus>;
  /** Open issues found on a pull request. */
  prIssues(pr: number): Promise<SonarIssue[]>;
  /** Lowest coverage first. Without a threshold, select only files at 0%. */
  uncoveredFiles(below?: number): Promise<string[]>;
}

interface RawIssue {
  key: string;
  rule: string;
  severity?: string;
  type?: string;
  message?: string;
  component?: string;
  line?: number;
}

interface IssuePage {
  issues?: RawIssue[];
  paging?: { pageIndex: number; pageSize: number; total: number };
  total?: number;
}

function toIssue(raw: RawIssue, projectKey: string): SonarIssue {
  const component = raw.component ?? "";
  const prefix = `${projectKey}:`;
  return {
    key: raw.key,
    rule: raw.rule,
    severity: raw.severity ?? "",
    type: raw.type ?? "",
    message: raw.message ?? "",
    file: component.startsWith(prefix) ? component.slice(prefix.length) : component.split(":").slice(1).join(":") || component,
    line: raw.line ?? null,
  };
}

export function createSonar(options: { apiUrl: string; token: string; projectKey: string; fetch?: Fetch }): Sonar {
  const client = jsonClient({ baseUrl: options.apiUrl, fetch: options.fetch, headers: { authorization: `Bearer ${options.token}` } });
  const key = encodeURIComponent(options.projectKey);

  async function search(extra: string): Promise<SonarIssue[]> {
    const all: SonarIssue[] = [];
    for (let page = 1; page <= 100; page++) {
      const out = await client.request<IssuePage>("GET", `/api/issues/search?componentKeys=${key}&resolved=false&ps=100&p=${page}${extra}`);
      const issues = out?.issues ?? [];
      all.push(...issues.map((i) => toIssue(i, options.projectKey)));
      const total = out?.paging?.total ?? out?.total ?? all.length;
      if (issues.length === 0 || all.length >= total) break;
    }
    return all;
  }

  return {
    openIssues: () => search(""),
    async uncoveredFiles(below) {
      const files: { path: string; coverage: number }[] = [];
      for (let page = 1; page <= 100; page++) {
        const out = await client.request<{ components?: { path?: string; measures?: { metric: string; value?: string }[] }[]; paging?: { total: number } }>(
          "GET", `/api/measures/component_tree?component=${key}&qualifiers=FIL&metricKeys=coverage,uncovered_lines&ps=500&p=${page}`);
        const components = out?.components ?? [];
        for (const c of components) {
          const value = c.measures?.find((m) => m.metric === "coverage")?.value;
          if (!c.path || value == null || !String(value).trim()) continue;
          const coverage = Number(value);
          if (coverage >= 0 && (below === undefined ? coverage === 0 : coverage < below)) {
            files.push({ path: c.path, coverage });
          }
        }
        if (components.length === 0 || page * 500 >= (out?.paging?.total ?? 0)) break;
      }
      return files.sort((a, b) => a.coverage - b.coverage).map((file) => file.path);
    },
    prIssues: (pr) => search(`&pullRequest=${pr}`),
    async gate(pr) {
      const out = await client.request<{ projectStatus?: { status?: string; conditions?: { status: string; metricKey: string; actualValue?: string; errorThreshold?: string; comparator?: string }[] } }>(
        "GET", `/api/qualitygates/project_status?projectKey=${key}&pullRequest=${pr}`);
      const status = out?.projectStatus?.status ?? "NONE";
      const failedConditions = (out?.projectStatus?.conditions ?? [])
        .filter((c) => c.status === "ERROR")
        .map((c) => `${c.metricKey} is ${c.actualValue ?? "?"} (must not be ${c.comparator ?? ""} ${c.errorThreshold ?? "?"})`.replace(/\s+/g, " "));
      return { status, failedConditions };
    },
  };
}

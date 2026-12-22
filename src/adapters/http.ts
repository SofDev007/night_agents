// A small JSON-over-HTTP helper shared by the GitHub, SonarQube and Discord adapters.

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export class HttpError extends Error {
  readonly status: number;
  readonly body: unknown;
  constructor(method: string, path: string, status: number, body: unknown) {
    const detail = body && typeof body === "object" && "message" in body ? `: ${String((body as { message: unknown }).message)}` : "";
    super(`${method} ${path} answered ${status}${detail}`);
    this.name = "HttpError";
    this.status = status;
    this.body = body;
  }
}

export interface JsonClientOptions {
  baseUrl: string;
  headers: Record<string, string>;
  fetch?: Fetch;
}

export interface JsonClient {
  request<T = unknown>(method: string, path: string, body?: unknown): Promise<T>;
}

/** Errors carry the method, path and status only, never the headers, so tokens cannot reach a log. */
export function jsonClient(options: JsonClientOptions): JsonClient {
  const doFetch: Fetch = options.fetch ?? ((url, init) => fetch(url, init));
  return {
    async request<T>(method: string, path: string, body?: unknown): Promise<T> {
      const headers: Record<string, string> = { accept: "application/json", ...options.headers };
      if (body !== undefined) headers["content-type"] = "application/json";
      const response = await doFetch(options.baseUrl + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      const raw = await response.text();
      let parsed: unknown = undefined;
      if (raw) {
        try { parsed = JSON.parse(raw); } catch { parsed = raw; }
      }
      if (!response.ok) throw new HttpError(method, path.split("?")[0]!, response.status, parsed);
      return parsed as T;
    },
  };
}

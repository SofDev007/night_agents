import type { Fetch } from "./http.ts";

/** Keep the webhook URL out of exceptions and prevent target text from pinging users. */
export async function postDiscord(url: string, report: string, send: Fetch = fetch) {
  const suffix = "\n… Full details in morning-report.md";
  const content = report.length <= 2000 ? report : report.slice(0, 2000 - suffix.length) + suffix;
  const response = await send(url, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
    signal: AbortSignal.timeout(15_000),
  });
  return response.ok;
}

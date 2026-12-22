import { chatCompletionsModel } from "@future-agi/omega-core/framework";
import type { ModelProvider, ModelRequest, ModelResponse } from "@future-agi/omega-core";
import type { Config } from "../config.ts";
import type { Clock, Logger } from "../log.ts";

const MAX_WAIT = 30 * 60_000;
const MAX_REQUEST = 20_000;
type Role = "Planner" | "Inspector" | "Reporter";

function route(name: string, config: Config) {
  // The crew runs one step at a time. Measure the actual wire payload, including
  // JSON escaping, instructions and provider options, before any network I/O.
  let oversized = false;
  let remaining: string | null = null;
  const provider = chatCompletionsModel({
    id: "night-model", model: name, baseUrl: config.modelBaseUrl,
    ...(config.modelApiKey ? { apiKey: config.modelApiKey } : {}),
    retry: false, reasoningEffort: "low", defaultMaxOutputTokens: 1000,
    fetch: async (url, init) => {
      if (String(init?.body).length >= MAX_REQUEST) {
        oversized = true;
        throw new Error("too-large");
      }
      const response = await fetch(url, init);
      remaining = response.headers.get("x-ratelimit-remaining-requests") ?? response.headers.get("ratelimit-remaining");
      return response;
    },
  });
  return {
    name, until: 0,
    async call(request: ModelRequest, report: (message: string) => void) {
      oversized = false;
      remaining = null;
      let result: ModelResponse | undefined;
      let status: number | undefined;
      try {
        result = await provider.generate(request);
        return result;
      } catch (error) {
        if (oversized) return { content: JSON.stringify({ safe: false, approve: false, reason: "too-large: model request does not fit" }) };
        status = (error as { status?: number }).status;
        throw error;
      } finally {
        if (!oversized) {
          const usage = result?.usage;
          const fields = [`model=${name}`, `status=${result ? 200 : status ?? "unavailable"}`];
          if (usage?.totalTokens !== undefined) fields.push(`tokens=${usage.totalTokens}`);
          if (usage?.inputTokens !== undefined) fields.push(`input=${usage.inputTokens}`);
          if (usage?.outputTokens !== undefined) fields.push(`output=${usage.outputTokens}`);
          if (remaining !== null && /^\d+$/.test(remaining)) fields.push(`remaining requests=${remaining}`);
          report(fields.join(" "));
        }
      }
    },
  };
}

/** One cooldown table for the entire crew, including calls from different roles. */
export function createModels(config: Config, clock: Clock, log: Logger) {
  const routes = [...new Set([config.model, ...config.modelFallbacks])].map((name) => route(name, config));
  const now = () => clock.now().getTime();
  return (role: Role, job?: string): ModelProvider => {
    const order = role === "Planner" ? [...routes].reverse() : routes;
    const report = (message: string) => log(role, job, message);
    return {
      id: "night-model", supports: ["text"],
      async generate(request) {
        for (;;) {
          for (const model of order) {
            if (model.until > now()) continue;
            try {
              return await model.call(request, report);
            } catch (error) {
              // Do not log vendor bodies: they can echo credentials. Without a
              // retry hint, back off rather than polling an unavailable endpoint.
              const { retryAfterMs } = error as { retryAfterMs?: number };
              model.until = now() + Math.max(1, retryAfterMs ?? config.waitMs);
            }
          }
          // Omega requires nonempty content. This is not an approved sentence,
          // so the report selects its own ledger-derived default.
          if (role === "Reporter") return { content: "Use ledger wording." };
          const delay = Math.min(...order.map((model) => model.until)) - now();
          report("waiting: usage limit (model)");
          if (delay > 0) await clock.sleep(Math.min(MAX_WAIT, delay));
        }
      },
    };
  };
}

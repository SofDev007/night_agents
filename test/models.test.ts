import { expect, test } from "vitest";
import { runAgent } from "@future-agi/omega-core/framework";
import { createModels } from "../src/adapters/models.ts";
import { loadConfig } from "../src/config.ts";
import { modelServer } from "./model-server.ts";

function setup(url: string) {
  const config = loadConfig({ TARGET_REMOTE: "r", TARGET_REPO: "o/r", GITHUB_TOKEN: "t", SONAR_TOKEN: "t", SONAR_PROJECT_KEY: "k",
    SONAR_CHECK_NAME: "S", CI_CHECK_NAME: "C", OMEGA_MODEL_BASE_URL: url, OMEGA_MODEL: "primary", OMEGA_MODEL_API_KEY: "fake-key",
    OMEGA_MODEL_FALLBACKS: " backup, , last, backup " });
  const logs: string[] = [];
  const sleeps: number[] = [];
  let now = 0;
  const models = createModels(config, {
    now: () => new Date(now), sleep: async (ms) => { sleeps.push(ms); now += ms; },
  }, (_, __, message) => logs.push(message));
  async function ask(role: Parameters<typeof models>[0]) {
    const model = models(role);
    const reply = await runAgent({ id: role.toLowerCase(), name: role, instructions: `You are the ${role}`, model: model.id, tools: [] },
      "answer", { providers: [model], maxTurns: 1 });
    return reply.content;
  }
  return { ask, sleeps, logs };
}

test("Planner starts with primary; Inspector and Reporter share cooldowns, never the key in logs", async () => {
  const { calls, url } = await modelServer({ retry: 10 }, "plan", { retry: 5 }, "review", "wording");
  const { ask, sleeps, logs } = setup(url);
  expect(await ask("Planner")).toBe("plan");
  expect(await ask("Inspector")).toBe("review");
  expect(await ask("Reporter")).toBe("wording");
  expect(calls.map((c) => c.model)).toEqual(["primary", "backup", "backup", "last", "last"]);
  for (const { body, auth } of calls) {
    expect(auth).toBe("Bearer fake-key");
    expect(body.length).toBeLessThan(20_000);
    expect(JSON.parse(body)).toMatchObject({ reasoning_effort: "low", max_tokens: 1000 });
    expect(JSON.parse(body).tools).toBeUndefined();
  }
  expect(sleeps).toEqual([]);
  expect(logs).toHaveLength(5);
  expect(logs.join(" ")).not.toContain("fake-key");
  expect(logs[0]).toContain("model=primary status=429");
  expect(logs[1]).toContain("tokens=13");
  expect(logs[1]).toContain("remaining requests=12");
});

test("network and server failures fall through once; Reporter never sleeps", async () => {
  const { calls, url } = await modelServer(0, 502, 503);
  const { ask, sleeps } = setup(url);
  expect(await ask("Reporter")).toBe("Use ledger wording.");
  expect(calls.map((c) => c.model)).toEqual(["primary", "backup", "last"]);
  expect(sleeps).toEqual([]);
});

test("waits for the first retry deadline in at most 30 minute intervals", async () => {
  const { calls, url } = await modelServer({ retry: 3900 }, { retry: 1805 }, { retry: 3600 }, "ready");
  const { ask, sleeps } = setup(url);
  expect(await ask("Inspector")).toBe("ready");
  expect(sleeps).toEqual([1_800_000, 5000]);
  expect(calls.map((c) => c.model)).toEqual(["primary", "backup", "last", "backup"]);
});

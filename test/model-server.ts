import { createServer } from "node:http";
import { once } from "node:events";
import { onTestFinished } from "vitest";

export async function modelServer(...answers: (string | number | { retry: number })[]) {
  const calls: { model: string; body: string; auth?: string }[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    calls.push({ model: JSON.parse(body).model, body, auth: req.headers.authorization });
    const answer = answers.shift() ?? "unexpected call";
    if (answer === 0) return req.socket.destroy();
    res.setHeader("content-type", "application/json");
    res.setHeader("x-ratelimit-remaining-requests", "12");
    if (typeof answer !== "string") {
      res.statusCode = typeof answer === "number" ? answer : 429;
      if (typeof answer === "object") res.setHeader("retry-after", answer.retry);
      res.end(JSON.stringify({ error: { message: "do not log fake-key" } }));
      return;
    }
    res.end(JSON.stringify({
      id: "reply", object: "chat.completion", created: 1, model: calls.at(-1)?.model,
      choices: [{ index: 0, message: { role: "assistant", content: answer }, finish_reason: "stop" }],
      usage: { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 },
    }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no server address");
  return { calls, url: `http://127.0.0.1:${address.port}/v1` };
}

import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createBridge, failure, transcript } from "./tradingagents-claude.mjs";

const claude = fileURLToPath(new URL("./fake-claude.mjs", import.meta.url));
const tools = [{ type: "function", function: { name: "look", parameters: { type: "object" } } }];
const start = [{ role: "system", content: "Be brief." }, { role: "user", content: "Go" }];
let bridge;
let url;

beforeEach(async () => {
  process.env.TAURIC_API_KEY = "T";
  process.env.ANTHROPIC_API_KEY = "A";
  bridge = createBridge({ claude });
  url = await bridge.listen();
});
afterEach(() => {
  delete process.env.FAKE_FAIL;
  delete process.env.FAKE_STRAY;
  bridge.close();
});

const post = (body, options = {}) =>
  fetch(`${url}/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${bridge.key}` },
    body: JSON.stringify({ model: "sonnet", tools, ...body }),
    ...options,
  });

async function ask(messages, extra) {
  const message = { role: "assistant", content: "", tool_calls: [] };
  let finish;
  let usage;
  for (const line of (await (await post({ messages, ...extra })).text()).split("\n")) {
    if (!line.startsWith("data: {")) continue;
    const chunk = JSON.parse(line.slice(6));
    usage = chunk.usage ?? usage;
    const choice = chunk.choices[0];
    finish = choice?.finish_reason ?? finish;
    message.content += choice?.delta.content ?? "";
    for (const { index, id, function: f } of choice?.delta.tool_calls ?? []) {
      message.tool_calls[index] ??= { id, type: "function", function: { name: f.name, arguments: "" } };
      message.tool_calls[index].function.arguments += f.arguments;
    }
  }
  return { message, finish, usage };
}
const answers = (message, of = (n) => `r${n}`) =>
  message.tool_calls.map((call, n) => ({ role: "tool", tool_call_id: call.id, content: of(n) }));

test("tool calls go out, and their results go back to the same process", async () => {
  const first = await ask(start);
  assert.equal(first.finish, "tool_calls");
  assert.deepEqual(first.message.tool_calls.map((c) => [c.function.name, c.function.arguments]), [
    ["look", '{"x":"a"}'],
    ["look", '{"x":"b"}'],
  ]);
  assert.deepEqual(first.usage.prompt_tokens, 10);
  // Results in another order still reach the call they answer; no key reaches Claude's process.
  const second = await ask([...start, first.message, ...answers(first.message).reverse()]);
  assert.equal(second.message.content, "GOT r0+r1 KEYS --");
  assert.equal(second.finish, "stop");
  assert.equal(bridge.totals.spawns, 1);
  assert.equal(bridge.sessions.size, 0);
});

test("a changed or extended conversation starts again from a transcript", async () => {
  for (const change of [
    (m) => [start[0], { role: "user", content: "Changed" }, m, ...answers(m)],
    (m) => [...start, m, ...answers(m), { role: "user", content: "Wrap up" }],
  ]) {
    const { message } = await ask(start);
    const { message: next } = await ask(change(message));
    assert.match(next.content, /resumed from its record/);
    assert.match(next.content, /Result of look \(toolu_.*\)\nr0/);
    assert.equal(bridge.sessions.size, 0);
  }
});

test("a call the CLI answered by itself still gets TradingAgents' result", async () => {
  process.env.FAKE_STRAY = "1";
  const { message } = await ask(start);
  const { message: next } = await ask([...start, message, ...answers(message)]);
  assert.match(next.content, /Result of look \(toolu_.*\)\nr0/);
  assert.doesNotMatch(next.content, /still running/);
});

test("a final step offers no tools", async () => {
  const { message } = await ask(start, { tool_choice: "none" });
  assert.equal(message.content, "PROMPT<Go>");
});

test("concurrent conversations stay apart", async () => {
  const firsts = await Promise.all([1, 2, 3].map((n) => ask([start[0], { role: "user", content: `Q${n}` }])));
  const ends = await Promise.all(
    firsts.map(({ message }, i) =>
      ask([start[0], { role: "user", content: `Q${i + 1}` }, message, ...answers(message, (n) => `${i}${n}`)]),
    ),
  );
  assert.deepEqual(ends.map((end) => end.message.content.split(" ")[1]), ["00+01", "10+11", "20+21"]);
});

test("failures carry a status TradingAgents reads", async () => {
  process.env.FAKE_FAIL = "You've hit your usage limit · resets 3pm";
  const response = await post({ messages: start });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error.message, /plan's usage limit/);
  assert.equal(failure("Not logged in · Please run /login").status, 401);
  assert.equal(failure("API Error: 529 overloaded").status, 503);
});

test("a missing CLI is reported, not hung on", async () => {
  bridge.close();
  bridge = createBridge({ claude: "/nonexistent/claude" });
  url = await bridge.listen();
  assert.equal((await post({ messages: start })).status, 503);
});

test("requests without the run's key are refused", async () => {
  const headers = { authorization: "Bearer wrong" };
  assert.equal((await post({ messages: start }, { headers })).status, 401);
});

test("one user message is sent as it is", () => {
  assert.equal(transcript([{ role: "user", content: "Hi" }]), "Hi");
});

#!/usr/bin/env node
// Stands in for the Claude CLI in the tests: asks for two tools, then answers with what they returned.
import { readFileSync } from "node:fs";
const args = process.argv.slice(2);
const after = (flag) => args[args.indexOf(flag) + 1];
const prompt = readFileSync(0, "utf8");
const say = (event) => console.log(JSON.stringify(event));
const emit = (event) => say({ type: "stream_event", event });
if (process.env.FAKE_FAIL) {
  say({ type: "result", is_error: true, result: process.env.FAKE_FAIL });
  process.exit(1);
}
const step = (blocks, stop_reason) => {
  emit({ type: "message_start", message: { usage: { input_tokens: 1, cache_read_input_tokens: 9 } } });
  blocks.forEach(([content_block, delta], index) => {
    emit({ type: "content_block_start", index, content_block });
    emit({ type: "content_block_delta", index, delta });
    emit({ type: "content_block_stop", index });
  });
  emit({ type: "message_delta", delta: { stop_reason }, usage: { output_tokens: 5 } });
  emit({ type: "message_stop" });
};
const text = (value) => [{ type: "text" }, { type: "text_delta", text: value }];
const { ta } = JSON.parse(readFileSync(after("--mcp-config"), "utf8")).mcpServers;
if (!ta || prompt.includes("resumed from its record")) {
  step([text(`PROMPT<${prompt}>`)], "end_turn");
  process.exit(0);
}
const calls = ["a", "b"].map((x) => ({ id: `toolu_${process.pid}_${x}`, x }));
step(
  calls.map(({ id, x }) => [
    { type: "tool_use", id, name: "mcp__ta__look" },
    { type: "input_json_delta", partial_json: JSON.stringify({ x }) },
  ]),
  "tool_use",
);
// As the real CLI does with a call it stops waiting for.
if (process.env.FAKE_STRAY) {
  const content = [{ type: "tool_result", tool_use_id: calls[0].id, content: "moved to the background" }];
  say({ type: "user", message: { role: "user", content } });
  step([text("They are still running.")], "end_turn");
}
const results = await Promise.all(
  calls.map(async ({ id, x }, n) => {
    const params = { name: "look", arguments: { x }, _meta: { "claudecode/toolUseId": id, progressToken: n } };
    const response = await fetch(ta.url, {
      method: "POST",
      headers: ta.headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: n, method: "tools/call", params }),
    });
    return JSON.parse((await response.text()).trim().split("data: ").at(-1)).result.content[0].text;
  }),
);
step([text(`GOT ${results.join("+")} KEYS ${process.env.TAURIC_API_KEY ?? "-"}${process.env.ANTHROPIC_API_KEY ?? "-"}`)], "end_turn");

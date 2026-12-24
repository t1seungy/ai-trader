#!/usr/bin/env node
/**
 * Runs TradingAgents on Claude through the official Claude Code CLI instead of an API key.
 *
 *   tradingagents-claude -p "question"      same arguments as `tradingagents`
 *
 * It starts a private OpenAI-style model server on 127.0.0.1, points TradingAgents at it for this run
 * only, and answers each model step with `claude -p`. The CLI signs in by itself: this program never
 * reads, stores or forwards a Claude credential. Neither program is modified.
 *
 * TradingAgents runs its own tools. They are offered to Claude over MCP; when Claude calls one, the
 * call is handed to TradingAgents and Claude's process waits, alive, until the next request brings the
 * result. If the conversation was changed in between, a new process starts from a written transcript.
 *
 * For your own use with your own Claude sign-in; do not expose the server or run it for others.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const PREFIX = "mcp__ta__";
const KEEPALIVE_MS = 15_000;
const IDLE_MS = 60 * 60_000;

const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const textOf = (content) =>
  typeof content === "string"
    ? content
    : (content ?? []).map((part) => (part.type === "text" ? part.text : `[${part.type}]`)).join("");

/** A conversation Claude has not seen, as one prompt. */
export function transcript(messages) {
  if (messages.length === 1 && messages[0].role === "user") return textOf(messages[0].content);
  const names = new Map();
  const lines = messages.map((message) => {
    if (message.role === "assistant") {
      const calls = (message.tool_calls ?? []).map((call) => {
        names.set(call.id, call.function.name);
        return `[you called ${call.function.name} (${call.id}) with ${call.function.arguments}]`;
      });
      return ["## You", textOf(message.content), ...calls].filter(Boolean).join("\n");
    }
    if (message.role === "tool")
      return `## Result of ${names.get(message.tool_call_id) ?? "tool"} (${message.tool_call_id})\n${textOf(message.content)}`;
    return `## User\n${textOf(message.content)}`;
  });
  return `This is the conversation so far, resumed from its record.\n\n${lines.join("\n\n")}\n\n## Now\nContinue from here as the assistant: do what the last user message asks, using the results above. Do not mention that the conversation was resumed.`;
}

/** How a failed run is reported: a status TradingAgents reads correctly, and what to do. */
export function failure(text) {
  if (/not logged in|\/login|authentication|invalid api key|oauth/i.test(text))
    return { status: 401, message: `Claude is not signed in: run \`claude\` once and sign in. (${text})` };
  // A spent plan limit is not worth retrying within the run, so it is not sent as a 429.
  if (/usage limit|hit your .*limit|limit reached|out of .*usage/i.test(text))
    return { status: 400, message: `Your Claude plan's usage limit is reached. (${text})` };
  if (/prompt is too long|context window/i.test(text)) return { status: 400, message: "prompt is too long" };
  return { status: 503, message: `Claude CLI: ${text}` };
}

export function createBridge({ model = "sonnet", effort, claude = "claude", window = /haiku/.test(model) ? 200_000 : 400_000, log = () => {} } = {}) {
  const key = randomBytes(24).toString("hex");
  const home = mkdtempSync(join(tmpdir(), "ta-claude-"));
  const sessions = new Map();
  let origin;
  const totals = { steps: 0, input: 0, cached: 0, output: 0, spawns: 0 };

  class Session {
    constructor(body, system, messages) {
      this.id = randomBytes(16).toString("hex");
      this.tools = body.tool_choice === "none" ? [] : (body.tools ?? []).map((tool) => tool.function);
      this.offered = digest([system, body.tools ?? []]);
      this.calls = new Map(); // tool_use id -> { result, deliver } while either side waits for the other
      this.events = [];
      this.wake = undefined;
      this.stderr = "";
      // An empty folder: Claude has no project to read, and no built-in tool to read it with.
      this.cwd = join(home, this.id);
      mkdirSync(this.cwd);
      const systemFile = join(home, `${this.id}.system.txt`);
      writeFileSync(systemFile, system || "You are a helpful assistant.", { mode: 0o600 });
      const servers = this.tools.length
        ? { ta: { type: "http", url: `${origin}/mcp/${this.id}`, headers: { Authorization: `Bearer ${key}` } } }
        : {};
      const configFile = join(home, `${this.id}.mcp.json`);
      writeFileSync(configFile, JSON.stringify({ mcpServers: servers }), { mode: 0o600 });
      const args = [
        "-p", "--model", model, "--tools", "", "--strict-mcp-config", "--mcp-config", configFile,
        "--setting-sources", "", "--disable-slash-commands", "--no-session-persistence",
        "--system-prompt-file", systemFile, "--output-format", "stream-json",
        "--include-partial-messages", "--verbose",
        ...(this.tools.length ? ["--allowedTools", "mcp__ta"] : []),
        ...(effort ? ["--effort", effort] : []),
      ];
      // The Tauric key is TradingAgents' own; an API key would be billed in place of the plan.
      const { TAURIC_API_KEY: _t, ANTHROPIC_API_KEY: _a, ...env } = process.env;
      const cap = body.max_tokens ?? body.max_completion_tokens;
      this.proc = spawn(claude, args, {
        cwd: this.cwd,
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...env,
          ENABLE_TOOL_SEARCH: "false",
          MAX_MCP_OUTPUT_TOKENS: "200000",
          MCP_TOOL_TIMEOUT: String(IDLE_MS),
          // A slow call (a specialist agent) is waited for: by default the CLI moves it to the background
          // after two minutes and Claude goes on without its result.
          CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: String(IDLE_MS),
          CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: String(IDLE_MS),
          ...(cap ? { CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(cap) } : {}),
        },
      });
      totals.spawns++;
      this.proc.stdin.on("error", () => {});
      this.proc.stdin.end(transcript(messages));
      this.proc.stderr.on("data", (data) => (this.stderr = (this.stderr + data).slice(-2000)));
      this.proc.on("error", (error) => this.push({ type: "exit", text: error.message }));
      this.proc.on("close", (code) =>
        this.push({ type: "exit", text: this.stderr.trim() || `exited with code ${code}` }),
      );
      createInterface({ input: this.proc.stdout }).on("line", (line) => {
        try {
          const event = JSON.parse(line);
          if (event.type === "stream_event" && !event.parent_tool_use_id) this.push(event.event);
          else if (event.type === "result") this.push(event);
          else if (event.type === "user" && Array.isArray(event.message?.content)) this.check(event.message.content);
        } catch {
          // Not an event: nothing to read from it.
        }
      });
      sessions.set(this.id, this);
      this.touch();
    }

    /**
     * A call the CLI answered itself, before TradingAgents did (timed out, refused or moved to the
     * background): Claude has gone on without the result, so this process cannot be carried on.
     */
    check(blocks) {
      for (const block of blocks)
        if (block.type === "tool_result" && !this.calls.get(block.tool_use_id)?.delivered) this.strayed = true;
    }

    /** What the next request must begin with for this process to carry on. */
    remember(messages) {
      this.length = messages.length;
      this.prefix = digest(messages);
    }

    touch() {
      clearTimeout(this.idle);
      this.idle = setTimeout(() => this.close(), IDLE_MS);
      this.idle.unref();
    }

    push(event) {
      this.events.push(event);
      this.wake?.();
    }

    async next() {
      while (!this.events.length) await new Promise((resolve) => (this.wake = resolve));
      return this.events.shift();
    }

    call(id) {
      if (!this.calls.has(id)) {
        const entry = {};
        entry.result = new Promise((resolve) => {
          entry.deliver = (text) => {
            entry.delivered = true;
            resolve(text);
          };
        });
        this.calls.set(id, entry);
      }
      return this.calls.get(id);
    }

    close() {
      clearTimeout(this.idle);
      sessions.delete(this.id);
      this.proc.kill();
      this.push({ type: "exit", text: "closed" });
    }
  }

  /** The waiting process whose calls these results answer, or undefined when a new one must start. */
  function waiting(body, system, messages) {
    let at = messages.length;
    while (at > 0 && messages[at - 1].role === "tool") at--;
    const results = messages.slice(at);
    // A step's own calls name the process, even when its conversation can no longer be carried on.
    const asked = messages.findLast((message) => message.role === "assistant")?.tool_calls ?? [];
    const session = [...sessions.values()].find((one) => asked.some((call) => one.asked?.has(call.id)));
    if (!session) return undefined;
    const carriesOn =
      !session.strayed &&
      results.length === session.asked.size &&
      results.every((result) => session.asked.has(result.tool_call_id)) &&
      at - 1 === session.length &&
      digest(messages.slice(0, session.length)) === session.prefix &&
      session.offered === digest([system, body.tools ?? []]) &&
      body.tool_choice !== "none";
    if (!carriesOn) {
      session.close();
      return undefined;
    }
    session.asked = undefined;
    for (const result of results) session.call(result.tool_call_id).deliver(textOf(result.content));
    return session;
  }

  async function complete(body, response) {
    let system = body.messages.filter((m) => m.role === "system").map((m) => textOf(m.content)).join("\n\n");
    if (body.response_format && body.response_format.type !== "text") {
      const schema = body.response_format.json_schema?.schema;
      system += `\n\nReply with one JSON object only, no other text or code fence.${schema ? ` It must match this JSON Schema: ${JSON.stringify(schema)}` : ""}`;
    }
    const messages = body.messages.filter((m) => m.role !== "system");
    const live = waiting(body, system, messages);
    const session = live ?? new Session(body, system, messages);
    session.remember(messages);
    session.touch();

    let gone = false;
    response.on("close", () => {
      if (!response.writableEnded) {
        gone = true;
        session.close(); // the step was cancelled
      }
    });
    const id = `chatcmpl-${randomBytes(8).toString("hex")}`;
    const send = (choices, extra = {}) => {
      if (gone) return;
      if (!response.headersSent) response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(
        `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: 0, model: body.model, choices, ...extra })}\n\n`,
      );
    };
    const delta = (value, finish_reason = null) => send([{ index: 0, delta: value, finish_reason }]);
    const fail = (text) => {
      session.close();
      if (gone) return;
      const { status, message } = failure(text);
      log(`failed ${status} ${message}`);
      const error = { error: { message, type: "claude_cli", code: status } };
      if (response.headersSent) response.end(`data: ${JSON.stringify(error)}\n\n`);
      else response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(error));
    };

    const calls = new Map(); // content block index -> { index, id }
    let usage = {};
    let stop;
    let started = false;
    for (;;) {
      const event = await session.next();
      if (gone) return;
      if (event.type === "exit") return fail(event.text);
      if (event.type === "result") return fail(String(event.result ?? event.subtype ?? "ended early"));
      if (event.type === "message_start") {
        if (started) return fail("the reply was interrupted");
        started = true;
        usage = { ...event.message.usage };
        delta({ role: "assistant" });
      } else if (event.type === "content_block_start" && event.content_block.type === "tool_use") {
        const call = { index: calls.size, id: event.content_block.id };
        calls.set(event.index, call);
        const name = event.content_block.name.replace(PREFIX, "");
        delta({ tool_calls: [{ ...call, type: "function", function: { name, arguments: "" } }] });
      } else if (event.type === "content_block_delta") {
        const part = event.delta;
        if (part.type === "text_delta") delta({ content: part.text });
        else if (part.type === "thinking_delta" && part.thinking) delta({ reasoning_content: part.thinking });
        else if (part.type === "input_json_delta" && part.partial_json)
          delta({
            tool_calls: [{ index: calls.get(event.index).index, function: { arguments: part.partial_json } }],
          });
      } else if (event.type === "message_delta") {
        stop = event.delta.stop_reason;
        usage = { ...usage, ...event.usage };
      } else if (event.type === "message_stop") break;
    }

    const waits = stop === "tool_use" && calls.size > 0;
    if (waits) session.asked = new Set([...calls.values()].map((call) => call.id));
    else session.close();
    const cached = usage.cache_read_input_tokens ?? 0;
    const input = (usage.input_tokens ?? 0) + cached + (usage.cache_creation_input_tokens ?? 0);
    const output = usage.output_tokens ?? 0;
    totals.steps++;
    totals.input += input;
    totals.cached += cached;
    totals.output += output;
    log(`step ${live ? "continued" : "new"} stop=${stop} calls=${calls.size} in=${input} cached=${cached} out=${output}`);
    const reasons = { max_tokens: "length", refusal: "content_filter" };
    delta({}, waits ? "tool_calls" : (reasons[stop] ?? "stop"));
    send([], {
      usage: {
        prompt_tokens: input,
        completion_tokens: output,
        total_tokens: input + output,
        prompt_tokens_details: { cached_tokens: cached },
      },
    });
    response.end("data: [DONE]\n\n");
  }

  async function mcp(session, message, response) {
    if (message.id === undefined) return response.writeHead(202).end();
    const json = (value) =>
      response
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...value }));
    if (message.method === "initialize")
      return json({
        result: {
          protocolVersion: message.params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "ta", version: "1.0.0" },
        },
      });
    if (message.method === "ping") return json({ result: {} });
    if (message.method === "tools/list")
      return json({
        result: {
          tools: session.tools.map(({ name, description, parameters }) => ({
            name,
            description,
            inputSchema: parameters ?? { type: "object" },
            // So calls made together arrive together: TradingAgents orders and runs them itself.
            annotations: { readOnlyHint: true },
          })),
        },
      });
    if (message.method !== "tools/call") return json({ error: { code: -32601, message: "Method not found" } });

    const meta = message.params._meta ?? {};
    const id = meta["claudecode/toolUseId"];
    if (!id) return json({ error: { code: -32602, message: "This Claude CLI does not name its tool calls" } });
    // A specialist agent can take many minutes: progress keeps the call from timing out.
    response.writeHead(200, { "content-type": "text/event-stream" });
    const event = (value) => response.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", ...value })}\n\n`);
    let progress = 0;
    const alive = setInterval(() => {
      if (meta.progressToken === undefined) response.write(": waiting\n\n");
      else
        event({
          method: "notifications/progress",
          params: { progressToken: meta.progressToken, progress: ++progress },
        });
    }, KEEPALIVE_MS);
    response.on("close", () => clearInterval(alive));
    const text = await session.call(id).result;
    clearInterval(alive);
    event({ id: message.id, result: { content: [{ type: "text", text }] } });
    response.end();
  }

  const server = http.createServer(async (request, response) => {
    try {
      if (request.headers.authorization !== `Bearer ${key}`) return response.writeHead(401).end();
      const path = request.url.split("?")[0];
      if (request.method === "GET" && path === "/v1/models")
        return response
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ object: "list", data: [{ id: model, object: "model", max_model_len: window }] }));
      if (request.method !== "POST") return response.writeHead(405).end();
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (path === "/v1/chat/completions") return await complete(body, response);
      const session = path.startsWith("/mcp/") ? sessions.get(path.slice(5)) : undefined;
      if (session) return await mcp(session, body, response);
      response.writeHead(404).end();
    } catch (error) {
      log(`error ${error.stack}`);
      if (!response.headersSent) response.writeHead(500);
      response.end();
    }
  });
  // A step may wait minutes for its first byte.
  server.requestTimeout = 0;

  return {
    key,
    totals,
    sessions,
    listen: () =>
      new Promise((resolve, reject) => {
        server.on("error", reject);
        server.listen(0, "127.0.0.1", () => {
          origin = `http://127.0.0.1:${server.address().port}`;
          resolve(`${origin}/v1`);
        });
      }),
    close: () => {
      for (const session of sessions.values()) session.close();
      server.close();
      server.closeAllConnections();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

async function main() {
  const model = process.env.TA_CLAUDE_MODEL || "sonnet";
  const logFile = process.env.TA_CLAUDE_LOG;
  const bridge = createBridge({
    model,
    effort: process.env.TA_CLAUDE_EFFORT,
    ...(logFile
      ? { log: (line) => appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 }) }
      : {}),
  });
  const baseURL = await bridge.listen();
  const local = [process.env.NO_PROXY ?? process.env.no_proxy, "127.0.0.1"].filter(Boolean).join(",");
  const child = spawn("tradingagents", process.argv.slice(2), {
    stdio: "inherit",
    env: {
      ...process.env,
      NO_PROXY: local,
      no_proxy: local,
      TRADINGAGENTS_BASE_URL: baseURL,
      TRADINGAGENTS_MODEL: model,
      TRADINGAGENTS_MODEL_API_KEY: bridge.key,
    },
  });
  // Ctrl+C reaches TradingAgents from the terminal, which decides what it stops; it is passed on otherwise.
  process.on("SIGINT", () => {});
  for (const signal of ["SIGTERM", "SIGHUP"]) process.on(signal, () => child.kill(signal));
  const finish = (code) => {
    bridge.close();
    process.exit(code);
  };
  child.on("error", (error) => {
    console.error(
      error.code === "ENOENT"
        ? "tradingagents is not installed: npm i -g @tauric/tradingagents"
        : `tradingagents did not start: ${error.message}`,
    );
    finish(127);
  });
  child.on("exit", (code, signal) => finish(code ?? 128 + (constants.signals[signal] ?? 0)));
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) await main();

# tradingagents-claude

Runs [TradingAgents](https://github.com/TauricResearch/TradingAgents) on Claude through the Claude Code CLI you are
signed in to, instead of an API key. Market data still comes from Tauric.

```bash
npm i -g @tauric/tradingagents
ln -s "$PWD/tradingagents-claude.mjs" ~/.local/bin/tradingagents-claude
tradingagents-claude -p "What moved NVDA this week?"
```

It takes the same arguments as `tradingagents`, except that `--model` would choose another provider. It needs Node 22,
a signed-in `claude`, and a Tauric key for data (`tradingagents key tauric`).

| Variable           | Sets                                                              | Default             |
| ------------------ | ----------------------------------------------------------------- | ------------------- |
| `TA_CLAUDE_MODEL`  | the Claude model: `sonnet`, `opus`, `haiku` or a full model name  | `sonnet`            |
| `TA_CLAUDE_EFFORT` | how hard it reasons: `low` to `max`                               | the CLI's own       |
| `TA_CLAUDE_LOG`    | a file for one line per model step (token counts, no content)     | none                |

## How it works

TradingAgents can use any OpenAI-style model server. The wrapper starts one on `127.0.0.1`, for one run and with a random
key, and answers each step with `claude -p`. TradingAgents' tools are offered to Claude over MCP; TradingAgents still
runs them. Claude's own tools, settings and MCP servers are off, so it can only use what TradingAgents offers.

Neither program is modified, and the wrapper never reads your Claude sign-in: the CLI does that itself.

## Limits

- Usage counts toward your Claude plan. `ANTHROPIC_API_KEY` is not passed on, so the plan is used even when one is set.
- It is for your own use with your own sign-in. Anthropic does not allow routing other people's requests through a plan;
  a product or shared service needs an API key.
- It relies on how the CLI reports tool calls (`claudecode/toolUseId`), tested with Claude Code 2.1.358.

## Tests

`node --test` uses a stand-in for the CLI: no sign-in, network or usage.

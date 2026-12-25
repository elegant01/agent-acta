# AgentActa

English | [中文](./README.md)

**[Website](https://elegant01.github.io/agent-acta/) · [Install & usage guide](https://elegant01.github.io/agent-acta/docs.html) · [GitHub](https://github.com/elegant01/agent-acta) · [npm](https://www.npmjs.com/package/@yxzpro/agent-acta)**

A local request-log dashboard for AI agents. Bring scattered session logs into one live view and inspect per-turn latency, tokens, cache, context usage and tool calls.

- **32 agents, one view**: automatically discover local logs and browse by request or session.
- **See beyond the numbers**: full-text search, usage analytics, slow-turn and tool-failure analysis; export filtered results or a single-turn reproduction bundle.
- **Runs locally; logs stay local**: read-only parsing of existing logs, with no cloud account required and no takeover of agent configuration.
- **Several ways to use it**: browser dashboard, floating desktop widget, MCP server and an optional DSH plugin.

## Install and start

Requires Node.js **22.5 or later**. Windows is the primary verified platform.

```bash
npm i -g @yxzpro/agent-acta
agentacta --open
```

The service serves the dashboard locally at `127.0.0.1:14570`. Supported agents are discovered automatically, so extra configuration is usually unnecessary.

The package name must include the `@yxzpro/` scope; the installed command is still `agentacta`. If a registry mirror has not synced the package, use the official registry:

```bash
npm i -g @yxzpro/agent-acta --registry=https://registry.npmjs.org/
```

## What you can do

- Expand a turn to inspect the user prompt, AI output, model calls, execution chain and tool calls.
- Filter by agent, project, time and status; browse complete sessions and follow parent/child agents when the source provides that relationship.
- Type to filter the loaded list, or press Enter to search full-text across all local history—not just loaded cards.
- Aggregate usage by day or model, and analyze P50/P95 latency, slow turns, cache hit rates and tool failures.
- Export JSON, CSV or Excel, create a single-turn reproduction bundle, and control history archiving per agent.

Available fields vary by agent. See [LOGFORMATS.md](LOGFORMATS.md) for parsing boundaries around tokens, timestamps, cache and tool failures.

## Two distinctive capabilities

- **Trae database decryption**: AgentActa can read Trae's local session database protected by SQLCipher and parse session content and usage that would otherwise be inaccessible. The database key is machine-specific and must be obtained and configured locally by following [REFERENCE.md](REFERENCE.md); it is not uploaded.
- **Cursor Token capture**: Cursor transcripts do not contain per-turn token usage. From the Cursor row in the dashboard, users can explicitly install a `stop` hook that captures per-turn input, output and cache usage locally, then attaches it to request cards. Installing it changes Cursor's hook configuration and creates a backup; it can be uninstalled from the same entry and does not overwrite existing hooks.

Neither capability is silently enabled by default: Trae requires a local machine key, and Cursor requires the user to install its hook.

## Integrations

- **MCP server**: `agentacta-mcp` exposes seven read-only query tools to MCP clients such as Claude, Cursor and Qoder. See the [setup guide](https://elegant01.github.io/agent-acta/docs.html#mcp).
- **DSH plugin**: use the same panel inside DeepSeek Harness; see the [installation guide](https://elegant01.github.io/agent-acta/docs.html#dsh).
- **Floating desktop widget**: run `agentacta --client` to view today's and all-time tokens plus the latest requests.

## Data and privacy

AgentActa reads logs already written by each agent. It stores its own configuration, indexes and optional archives locally (under `~/.agent-acta/` by default). The running dashboard does not upload log contents. Review exported reproduction bundles or bug reports for sensitive text before sharing them.

The default port is `14570`; override it with `AGENT_LOG_PORT`. See [REFERENCE.md](REFERENCE.md) for the full configuration and data-location details.

## Supported agents and platforms

32 agents are currently integrated: AtomCode, CodeBuddy, WorkBuddy, Claude Code, Codex, Cursor, Trae, Qoder, OpenCode, Gemini, GitHub Copilot, Windsurf / Devin, CodeArts, Kimi, DSH, ZCode, Doubao, Hermes, MiniMax, MimoCode, Kilo, OpenClaw, Comate, Cline, Pi, Qwen, Crush, Droid, Goose, OpenHands and Command Code. Windsurf and Devin are counted once as the same product before and after its rename.

Windows is the primary verified platform. Code paths and regression tests for macOS, Linux and HarmonyOS PC are in place, but those platforms have not yet been verified end-to-end on real machines. Read the [cross-platform notes in REFERENCE.md](REFERENCE.md) before switching platforms.

## Quick troubleshooting

- Page will not open: check `http://127.0.0.1:14570/api/ping`; if there is no response, run `agentacta --ensure`.
- New endpoints return 404 or the page looks out of date after an upgrade: run `agentacta --ensure` to switch the running process to the installed version.
- An agent has no entries: confirm it has created local sessions, then check **Environment diagnosis** in the dashboard.
- Not sure where to start: run `agentacta --doctor`. It performs read-only checks and prints a paste-ready diagnostic report.

For installation, everyday usage and FAQs, see the [usage guide](https://elegant01.github.io/agent-acta/docs.html). For the HTTP API, configuration and full troubleshooting reference, see [REFERENCE.md](REFERENCE.md). Report issues on [GitHub Issues](https://github.com/elegant01/agent-acta/issues).

## Development

```bash
node test/selftest.mjs
npm pack --pack-destination ../dist
node test/pack-smoke.mjs
```

Regression scripts and groups live in `test/`. Product information and release links are on the [website](https://elegant01.github.io/agent-acta/).

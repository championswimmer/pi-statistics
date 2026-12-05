# pi-statistics

[![npm version](https://img.shields.io/npm/v/pi-statistics?style=flat-square)](https://www.npmjs.com/package/pi-statistics)
[![npm downloads](https://img.shields.io/npm/dm/pi-statistics?style=flat-square)](https://www.npmjs.com/package/pi-statistics)
[![CI](https://github.com/championswimmer/pi-statistics/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/championswimmer/pi-statistics/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square)](./LICENSE)

A [pi](https://pi.dev) extension that opens a floating TUI usage statistics dashboard via `/stats` — tracking models, tools, sessions, and timeframes from your local Pi session history without cluttering the status bar.

## Install

```bash
pi install npm:pi-statistics
```

Try it once without installing:

```bash
pi -e npm:pi-statistics
```

## Usage

```text
/stats                      open the floating dashboard
/stats settings             open the settings dialog
/stats 24h | 7d | 30d | 90d | all
/stats overview | models | tools | sessions
/stats rescan               rebuild the session index cache
```

You can combine a timeframe and tab, e.g. `/stats models 7d`.

## What's inside

- **Overview** — compares current session, selected timeframe, and all-time usage (calls, input/output/reasoning, cache read/write, cache hit rate, tool calls, cost) plus streaks and an activity heatmap.
- **Models** — ranks models (including Pi decision/classifier models) by tokens, recorded cost, or calls with cache-hit rates and share bars.
- **Tools** — ranks tool calls with error counts, error rates, and live extension/package source attribution.
- **Sessions** — shows session counts (including subagents), active duration, averages, streaks, and recent sessions.

## Shortcuts

| Key | Action |
| --- | --- |
| `Tab` / `Shift+Tab` / `1`–`4` | Switch tabs |
| `←` `→` / `t` / `r` / `[` `]` | Cycle timeframe (`24h`, `7d`, `30d`, `90d`, `all`) |
| `↑` `↓` / `j` `k` / `PgUp` `PgDn` | Scroll lists |
| `e` | Toggle compact (`1.4M`) vs exact (`1,420,105`) numbers |
| `o` | Cycle model sort (`tokens` → `cost` → `calls`) |
| `m` | Toggle grouping by model name vs provider/model |
| `u` | Force full rescan & rebuild index cache |
| `s` | Open `/stats settings` |
| `Esc` / `q` | Close dialog |

## Settings

Run `/stats settings` (or press `s` inside `/stats`) to configure:

- **Display**: default timeframe, default tab, number format (`compact` / `exact`), model sort order, group by model name, show cost, show activity heatmap.
- **Data & Scanning**: include subagent sessions, include extension sidecars, active-duration idle gap cap, extra session directories.

Settings are saved via [`pi-extension-settings-tui`](https://github.com/championswimmer/pi-extension-settings-tui) to `~/.pi/agent/pi-statistics.json` (Global) or `<cwd>/.pi/pi-statistics.json` (Project).

## Privacy & cache

Everything runs locally from your Pi session files and optional `<agentDir>/<extension>/usage.jsonl` sidecars — no network requests are made. A disposable metadata-only index (never storing prompts, responses, or tool payloads) is cached with mode `0600` at `~/.pi/agent/pi-statistics/cache.json`.

### Decision-model tracking

Pi decision-model (`ModelRegistry.classify()`) calls are included across three integration points:

- **`codemode` scripts**: Completed `models.classify` calls inside `toolResult.details.calls` are attributed to their resolved `provider/model` with `kind: "decision"`.
- **Session `usage` entries & extension sidecars**: Extensions reporting `type: "usage"` (`pi.appendUsage(...)`) or `<agentDir>/<extension>/usage.jsonl` sidecars are parsed and deduplicated (including zero-usage decision records that specify a `model`).
- **Live `ctx.modelRegistry.classify()` observer**: Calls made directly by extensions outside `codemode` are observed in memory and persisted metadata-only (timestamps, provider, model, token usage, IDs — never prompts, state, questions, images, or answers) to `~/.pi/agent/pi-statistics/usage.jsonl` (`0600`), deduplicated 1-to-1 against external session `usage` entries and extension sidecars.

**Limitations**:
- When a single `codemode` execution invokes multiple distinct models (or mixes `models.classify` with `models.generateImages`), Pi records aggregate token counts on the parent tool result rather than per-call token breakdowns; per-call costs are attributed to each decision model and any unattributed token/cost remainder is placed in `"Tools / summaries"` without inflating call counts.
- Historical or out-of-band direct `classify()` calls made before `pi-statistics` was active (or via non-Pi HTTP clients) are only reflected if the calling extension wrote session `usage` entries or an extension sidecar.

## License

[MIT](./LICENSE)

## Check out my other Pi extensions

- [![pi-auto-theme](https://img.shields.io/badge/🎨_pi--auto--theme-blue?style=flat-square)](https://github.com/championswimmer/pi-auto-theme) — Auto-syncs Pi theme with OS dark/light mode.
- [![pi-background-monitor](https://img.shields.io/badge/🖥️_pi--background--monitor-lightgrey?style=flat-square)](https://github.com/championswimmer/pi-background-monitor) — Dedicated tmux background job monitoring.
- [![pi-cache-graph](https://img.shields.io/badge/📊_pi--cache--graph-orange?style=flat-square)](https://github.com/championswimmer/pi-cache-graph) — Real-time prompt cache hit rates and token metrics.
- [![pi-checklist](https://img.shields.io/badge/✅_pi--checklist-teal?style=flat-square)](https://github.com/championswimmer/pi-checklist) — Session task checklist with dependencies and a TUI renderer.
- [![pi-context-decisions](https://img.shields.io/badge/🧠_pi--context--decisions-indigo?style=flat-square)](https://github.com/championswimmer/pi-context-decisions) — Selects relevant skills and optionally filters tools for each task.
- [![pi-context-prune](https://img.shields.io/badge/✂️_pi--context--prune-green?style=flat-square)](https://github.com/championswimmer/pi-context-prune) — Prunes verbose tool outputs from context while preserving history.
- [![pi-context-usage](https://img.shields.io/badge/🪟_pi--context--usage-purple?style=flat-square)](https://github.com/championswimmer/pi-context-usage) — Dot-grid visualization of context window token usage.
- [![pi-extension-settings-tui](https://img.shields.io/badge/⚙️_pi--extension--settings--tui-slate?style=flat-square)](https://github.com/championswimmer/pi-extension-settings-tui) — Declarative TUI settings dialog & layered JSON persistence library.
- [![pi-faster](https://img.shields.io/badge/🚀_pi--faster-red?style=flat-square)](https://github.com/championswimmer/pi-faster) — Toggle provider fast mode (priority tier) with `/fast`.
- [![pi-gauge](https://img.shields.io/badge/⚡_pi--gauge-yellow?style=flat-square)](https://github.com/championswimmer/pi-gauge) — Live tokens/sec and TTFT in the status bar.
- [![pi-gh-footer](https://img.shields.io/badge/🐙_pi--gh--footer-black?style=flat-square)](https://github.com/championswimmer/pi-gh-footer) — Compact GitHub PR status widgets for Pi.
- [![pi-subagent-manager](https://img.shields.io/badge/🤖_pi--subagent--manager-blue?style=flat-square)](https://github.com/championswimmer/pi-subagent-manager) — Delegate work to parallel subagents and monitor their progress.
- [![pi-subscription-meter](https://img.shields.io/badge/💳_pi--subscription--meter-red?style=flat-square)](https://github.com/championswimmer/pi-subscription-meter) — Tracks subscription quotas and rate limits across AI providers.

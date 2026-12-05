# AGENTS.md

Technical reference for AI coding agents working on `pi-statistics`.

## Overview

`pi-statistics` is a Pi extension (`pi.extensions -> ./dist/index.js`) providing `/stats` (floating TUI overlay dashboard) and `/stats settings` (declarative settings dialog via `pi-extension-settings-tui`). It intentionally writes nothing to Pi's status bar or persistent widgets.

## Codebase map

- `src/types.ts`: Pure domain types and timeframe/tab constants (`TimeFrame`, `StatsTab`, `TokenUsage`, `ModelCallRecord`, `ToolCallRecord`, `SessionRecord`, `SidecarCallRecord`, `AggregatedStats`). No Pi imports.
- `src/settings.ts`: Declarative `statisticsSettingsSchema` and layered store (`createStatisticsSettingsStore`, `loadStatisticsSettings`, `parseExtraSessionDirs`) backed by `pi-extension-settings-tui/schema` and `pi-extension-settings-tui/store`. Persists to `<agentDir>/pi-statistics.json` (Global) and `<cwd>/.pi/pi-statistics.json` (Project).
- `src/scanner.ts`: Pure Node session & sidecar parser (`discoverSessionRoots`, `collectSessionFiles`, `parseSessionContent`, `parseSessionEntries`, `parseInMemoryEntries`, `scanSidecars`, `extractCodemodeDecisionCalls`, `splitProviderModel`, `computeActiveDurationMs`, `normalizeToolName`).
- `src/decision-tracker.ts`: Pure Node live `ModelRegistry.classify()` observer (`DecisionCallTracker`, `resolveDecisionSidecarPath`) persisting metadata-only sidecars to `<agentDir>/pi-statistics/usage.jsonl`.
- `src/cache.ts`: Disposable file-stat-keyed index cache at `<agentDir>/pi-statistics/cache.json` (`loadCache`, `saveCache`, `scanAllSessions`).
- `src/tool-sources.ts`: Maps live `pi.getAllTools()` entries (`ToolInfo`) to human-readable source labels (`built-in`, `mcp:<name>`, npm/git package name, or top-level file/dir).
- `src/aggregator.ts`: Pure deterministic aggregator (`aggregateStats`, `computeTotalTokens`, `computeCacheHitRate`, `toLocalDateKey`). Merges disk sessions, live in-memory current session entries, and sidecars with global deduplication and timeframe filtering.
- `src/format.ts`: Number, cost, percent, duration, project, bar, 7-row activity heatmap, and rounded box (`frameDialog`) formatters.
- `src/dialog.ts`: `StatsDialog` implementing `Component` for `ctx.ui.custom(..., { overlay: true })`, plus `formatPlainTextSummary` for non-TUI/print/RPC fallback.
- `src/index.ts`: Pi extension entry point (`piStatisticsExtension`), `/stats` command + argument completions (`parseStatsArgs`), and non-nested overlay loop between `StatsDialog` and `openSettingsDialog`.
- `tests/*.test.ts`: Unit tests runnable via `node --test tests/*.test.ts` (`scanner`, `cache`, `aggregator`, `settings`, `dialog`).

## TypeScript & module resolution rules

- ESM package (`"type": "module"`, `"module": "NodeNext"`, `"moduleResolution": "NodeNext"`).
- `tsconfig.json` enables `"allowImportingTsExtensions": true` and `"rewriteRelativeImportExtensions": true`.
- Keep relative imports inside `src/*.ts` and `tests/*.test.ts` using `.ts` extensions so `node --test tests/*.test.ts` runs directly under Node native type-stripping without a build step, while `npm run build` (`tsc -p tsconfig.build.json`) rewrites `.ts` -> `.js` in `dist/`.
- Keep `src/types.ts`, `src/scanner.ts`, `src/cache.ts`, `src/aggregator.ts`, and `src/decision-tracker.ts` free of `@earendil-works/pi-coding-agent` runtime imports so core logic stays fast and mock-free in unit tests.

## Session parsing & aggregation invariants

1. **Recorded entries counted**:
   - `type: "message"` with `role: "assistant"`: reads `message.usage`. Zero-usage `<synthetic>` / missing-model placeholder turns are ignored; billed `<synthetic>` turns (tokens > 0 or cost > 0) are retained.
   - `type: "message"` with `role: "toolResult"`: counts tool calls by normalized `toolName` (strips `functions.` prefix) and `isError`. Completed `codemode` `models.classify` entries in `details.calls` are extracted as `kind: "decision"` calls (with single-model nested token attribution, or per-call cost + `"Tools / summaries"` remainder with `callCount: 0` when multi-model / mixed with `models.generateImages`). Other nested `usage` or `details.usage` (when non-zero) is attributed to its model or `"Tools / summaries"`.
   - `type: "compaction"` and `type: "branch_summary"`: usage-bearing entries are attributed to their model or `"Tools / summaries"`.
   - `type: "usage"`: records `provider`, `model`, `kind`, `usage`, and `usageRefId = "${sessionId}:${entry.id}"` (retaining zero-usage decision/classifier entries with a non-synthetic `model`).
   - Extension sidecars: `<agentDir>/<extension>/usage.jsonl` (and rotated `usage.jsonl.1`) deduplicated by `id` and skipped if `seenUsageRefIds` already contains that `id`; `pi-statistics` observer sidecars also deduplicate 1-to-1 against matching external `usage`/decision/sidecar records.
2. **Fork deduplication**:
   - Model calls compute a SHA-1 `fingerprint` over timestamp, provider, model, kind, token counts, cost, and a content digest (lengths/toolCallIds only — never raw text). Copied fork history is counted once.
   - Tool calls deduplicate globally by `toolCallId`.
3. **Reasoning tokens**:
   - Reasoning tokens are already included in `output`; `computeTotalTokens` sums `input + output + cacheRead + cacheWrite` and never adds `reasoning` twice.
4. **Cache hit rate**:
   - `cacheRead / (input + cacheRead + cacheWrite)`.
5. **Active session duration**:
   - `eventTimestamps` stores second-bucketed timestamps per session. `computeActiveDurationMs` sums consecutive gaps capped at `idleThresholdMinutes * 60_000`, so changing the threshold in settings immediately updates durations without rescanning disk.
6. **Subagent detection**:
   - Detected via `session` header `parentSession` or path matching `/[/\\]run-[^/\\]+[/\\]session\.jsonl$/i`.

## Cache & privacy invariants

- Never store prompts, assistant text, thinking text, tool arguments, or tool outputs in `cache.json`.
- Always write `cache.json` atomically (`<cachePath>.<pid>.<ts>.tmp` with mode `0o600` then `rename`), inside a `0o700` directory.
- Bump `CACHE_SCHEMA_VERSION` in `src/cache.ts` whenever `SessionRecord` shape or parsing semantics change so old caches invalidate automatically.

## Floating TUI dialog invariants

- `StatsDialog` renders inside `ctx.ui.custom(..., { overlay: true, overlayOptions: { width: "86%", minWidth: 68, maxHeight: "82%", anchor: "center" } })`.
- Every line returned by `StatsDialog.render(width)` MUST have `visibleWidth(line) === width` (enforced by `frameDialog` using `truncateToWidth(..., pad = true)`).
- `pi-tui` hard-slices overlays exceeding `maxHeight`, so `StatsDialog` budgets body rows against `dialogMaxRows(tui.terminal.rows)` and windows scrollable lists itself.
- Never nest `pi-extension-settings-tui` inside an active `StatsDialog` overlay: pressing `s` resolves `StatsDialog` with `"settings"`, `src/index.ts` awaits `openSettingsDialog`, reloads settings, and reopens `StatsDialog` preserving the user's tab/timeframe state.

## Commands

```bash
npm run check               # tsc --noEmit
npm test                    # node --test tests/*.test.ts
npm run build               # emits dist/ (rewriting .ts -> .js)
npm pack --dry-run          # verify published tarball contents
npm run build && pi -e ./dist/index.js
```

## Releasing

Follow [`.agents/skills/release/SKILL.md`](.agents/skills/release/SKILL.md). Releases are strictly tag-driven via `.github/workflows/release.yml` (npm OIDC trusted publishing) and `gh` releases — **never run `npm publish` locally**.

Commits follow Conventional Commits (`feat:`, `fix:`, `docs:`, `test:`, `chore:`). Summary:
1. Validate cleanly on `main` (`npm run check && npm test && npm run build && npm pack --dry-run`).
2. Bump with `npm version <major|minor|patch> -m "chore: release v%s"` (or tag `v0.1.0` directly for the initial tagged release since `package.json` is already `0.1.0`) and `git push --atomic origin main "$TAG"`.
3. Watch `.github/workflows/release.yml` with `gh run watch`, verify npm (`npm view`) and the GitHub Release (`gh release view` / `gh release edit`), and `git pull --ff-only origin main` to pick up the automated `CHANGELOG.md` commit.

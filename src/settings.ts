/**
 * Declarative settings schema and layered JSON persistence for `pi-statistics`,
 * backed by `pi-extension-settings-tui`.
 *
 * Persists to `<agentDir>/pi-statistics.json` (Global) and
 * `<cwd>/.pi/pi-statistics.json` (Project, when trusted).
 */
import * as path from "node:path";
import { defineSettings, field } from "pi-extension-settings-tui/schema";
import {
  createSettingsStore,
  type SettingsStore,
  type SettingsStoreOptions,
} from "pi-extension-settings-tui/store";

export const STATISTICS_SETTINGS_FILE = "pi-statistics.json";

export const statisticsSettingsSchema = defineSettings({
  id: "pi-statistics",
  title: "Pi Statistics Settings",
  description: "Configure default views, formatting, and session scanning.",
  version: 1,
  settingsFile: STATISTICS_SETTINGS_FILE,
  scopes: ["global", "project"],
  defaultScope: "global",
  saveMode: "immediate",
  tabs: [
    { id: "display", label: "Display" },
    { id: "data", label: "Data & Scanning" },
  ],
  fields: {
    defaultTimeFrame: field.enum({
      tab: "display",
      label: "Default time frame",
      description: "Initial time range when opening /stats.",
      default: "30d",
      options: [
        { value: "24h", label: "Last 24 hours" },
        { value: "7d", label: "Last 7 days" },
        { value: "30d", label: "Last 30 days" },
        { value: "90d", label: "Last 90 days" },
        { value: "all", label: "All time" },
      ],
    }),
    defaultTab: field.enum({
      tab: "display",
      label: "Default tab",
      description: "Initial view when opening /stats without tab arguments.",
      default: "overview",
      options: [
        { value: "overview", label: "Overview" },
        { value: "models", label: "Models" },
        { value: "tools", label: "Tools" },
        { value: "sessions", label: "Sessions" },
      ],
    }),
    numberFormat: field.enum({
      tab: "display",
      label: "Number format",
      description: "Display compact values (1.4M) or exact grouped digits (1,420,105).",
      default: "compact",
      options: [
        { value: "compact", label: "Compact (1.4M)" },
        { value: "exact", label: "Exact (1,420,105)" },
      ],
    }),
    modelSortBy: field.enum({
      tab: "display",
      label: "Sort models by",
      description: "Default ranking column on the Models tab.",
      default: "tokens",
      options: [
        { value: "tokens", label: "Total tokens" },
        { value: "cost", label: "Recorded cost" },
        { value: "calls", label: "Model calls" },
      ],
    }),
    groupByModelName: field.boolean({
      tab: "display",
      label: "Group by model name",
      description: "Combine stats across providers for the same model ID (e.g. gpt-5).",
      default: false,
    }),
    showCost: field.boolean({
      tab: "display",
      label: "Show recorded costs",
      description: "Display cost columns and totals recorded in session transcripts.",
      default: true,
    }),
    showHeatmap: field.boolean({
      tab: "display",
      label: "Show activity heatmap",
      description: "Render the daily usage heatmap on the Overview tab.",
      default: true,
    }),
    includeSubagents: field.boolean({
      tab: "data",
      label: "Include subagent sessions",
      description: "Count persisted subagent child sessions alongside main sessions.",
      default: true,
    }),
    includeSidecars: field.boolean({
      tab: "data",
      label: "Include extension sidecars",
      description: "Read <agentDir>/<extension>/usage.jsonl for out-of-loop model calls.",
      default: true,
    }),
    idleThresholdMinutes: field.integer({
      tab: "data",
      label: "Idle gap cap (minutes)",
      description: "Maximum gap between events counted toward active session duration.",
      default: 15,
      min: 1,
      max: 120,
      step: 1,
    }),
    extraSessionDirs: field.string({
      tab: "data",
      label: "Extra session directories",
      description: `Additional session roots separated by '${path.delimiter}'.`,
      default: "",
      placeholder: `/path/one${path.delimiter}/path/two`,
    }),
  },
});

export type StatisticsSettings = typeof statisticsSettingsSchema.Type;
export type StatisticsSettingsStore = SettingsStore<typeof statisticsSettingsSchema.fields>;

export function createStatisticsSettingsStore(
  options: SettingsStoreOptions = {},
): StatisticsSettingsStore {
  return createSettingsStore(statisticsSettingsSchema, options);
}

export async function loadStatisticsSettings(
  options: SettingsStoreOptions = {},
): Promise<StatisticsSettings> {
  const store = createStatisticsSettingsStore(options);
  const loaded = await store.load();
  return loaded.effective;
}

/** Parse delimiter-separated extra session directory paths from settings or env. */
export function parseExtraSessionDirs(raw: string | undefined): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const dirs: string[] = [];
  for (const part of raw.split(path.delimiter)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const resolved = path.resolve(trimmed);
    if (!seen.has(resolved)) {
      seen.add(resolved);
      dirs.push(resolved);
    }
  }
  return dirs;
}

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { parseStatsArgs } from "../src/index.ts";
import {
  createStatisticsSettingsStore,
  loadStatisticsSettings,
  parseExtraSessionDirs,
} from "../src/settings.ts";

test("statistics settings store loads defaults and persists updates", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "pi-stats-settings-"));
  try {
    const agentDir = path.join(tmpDir, "agent");
    const cwd = path.join(tmpDir, "project");

    const defaults = await loadStatisticsSettings({ agentDir, cwd });
    assert.equal(defaults.defaultTimeFrame, "30d");
    assert.equal(defaults.defaultTab, "overview");
    assert.equal(defaults.numberFormat, "compact");
    assert.equal(defaults.groupByModelName, false);
    assert.equal(defaults.includeSubagents, true);
    assert.equal(defaults.idleThresholdMinutes, 15);

    const store = createStatisticsSettingsStore({ agentDir, cwd });
    await store.load();
    await store.save(
      {
        ...defaults,
        defaultTimeFrame: "7d",
        numberFormat: "exact",
        groupByModelName: true,
        idleThresholdMinutes: 30,
      },
      { scope: "global" },
    );

    const reloaded = await loadStatisticsSettings({ agentDir, cwd });
    assert.equal(reloaded.defaultTimeFrame, "7d");
    assert.equal(reloaded.numberFormat, "exact");
    assert.equal(reloaded.groupByModelName, true);
    assert.equal(reloaded.idleThresholdMinutes, 30);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("parseExtraSessionDirs splits by platform delimiter and deduplicates", () => {
  const dirs = parseExtraSessionDirs(
    `/tmp/a${path.delimiter} /tmp/b ${path.delimiter}${path.delimiter}/tmp/a`,
  );
  assert.deepEqual(dirs, [path.resolve("/tmp/a"), path.resolve("/tmp/b")]);
  assert.deepEqual(parseExtraSessionDirs(""), []);
});

test("parseStatsArgs parses tabs, time frames, rescan, settings, and help", () => {
  assert.deepEqual(parseStatsArgs(""), { action: "open" });
  assert.deepEqual(parseStatsArgs("settings"), { action: "settings" });
  assert.deepEqual(parseStatsArgs("config"), { action: "settings" });
  assert.deepEqual(parseStatsArgs("models 7d"), {
    action: "open",
    tab: "models",
    timeFrame: "7d",
    forceRescan: false,
  });
  assert.deepEqual(parseStatsArgs("24h tools rescan"), {
    action: "open",
    tab: "tools",
    timeFrame: "24h",
    forceRescan: true,
  });
  assert.deepEqual(parseStatsArgs("unknown-arg"), { action: "help" });
  assert.deepEqual(parseStatsArgs("settings 7d"), { action: "help" });
});

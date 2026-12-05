import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import {
  computeActiveDurationMs,
  discoverSessionRoots,
  normalizeToolName,
  parseInMemoryEntries,
  parseSessionContent,
  scanSidecars,
} from "../src/scanner.ts";

test("parseSessionContent parses assistant, toolResult, compaction, branch_summary, and usage entries", () => {
  const lines = [
    JSON.stringify({
      type: "session",
      version: 3,
      id: "sess-1",
      timestamp: "2026-12-01T10:00:00.000Z",
      cwd: "/tmp/proj",
    }),
    JSON.stringify({
      type: "message",
      id: "u1",
      timestamp: "2026-12-01T10:00:05.000Z",
      message: { role: "user", content: [{ type: "text", text: "hi" }] },
    }),
    JSON.stringify({
      type: "message",
      id: "a1",
      timestamp: "2026-12-01T10:00:10.000Z",
      message: {
        role: "assistant",
        provider: "anthropic",
        model: "claude-opus-5",
        content: [{ type: "toolCall", id: "tc-1", name: "functions.bash" }],
        usage: {
          input: 1000,
          output: 200,
          cacheRead: 4000,
          cacheWrite: 500,
          reasoning: 50,
          cost: { input: 0.01, output: 0.02, cacheRead: 0.001, cacheWrite: 0.002, total: 0.033 },
        },
      },
    }),
    // Zero-usage synthetic turn should be skipped
    JSON.stringify({
      type: "message",
      id: "a-synth-0",
      timestamp: "2026-12-01T10:00:11.000Z",
      message: {
        role: "assistant",
        provider: "pi",
        model: "<synthetic>",
        content: [],
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
      },
    }),
    // Billed synthetic turn should be retained
    JSON.stringify({
      type: "message",
      id: "a-synth-billed",
      timestamp: "2026-12-01T10:00:12.000Z",
      message: {
        role: "assistant",
        provider: "pi",
        model: "<synthetic>",
        content: [{ type: "text", text: "billed" }],
        usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0.001 },
      },
    }),
    JSON.stringify({
      type: "message",
      id: "tr1",
      timestamp: "2026-12-01T10:00:15.000Z",
      message: {
        role: "toolResult",
        toolCallId: "tc-1",
        toolName: "functions.bash",
        isError: true,
        content: [{ type: "text", text: "failed" }],
      },
    }),
    JSON.stringify({
      type: "compaction",
      id: "cmp1",
      timestamp: "2026-12-01T10:01:00.000Z",
      usage: { input: 300, output: 50, cacheRead: 0, cacheWrite: 0, cost: 0.004 },
    }),
    JSON.stringify({
      type: "branch_summary",
      id: "bs1",
      timestamp: "2026-12-01T10:02:00.000Z",
      usage: { input: 120, output: 30, cacheRead: 0, cacheWrite: 0, cost: 0.002 },
    }),
    JSON.stringify({
      type: "usage",
      id: "usg1",
      timestamp: "2026-12-01T10:03:00.000Z",
      kind: "subagent-manager",
      provider: "openrouter",
      model: "openai/gpt-oss-120b",
      usage: { input: 200, output: 40, cacheRead: 0, cacheWrite: 0, reasoning: 15, cost: 0.0005 },
    }),
    "{not valid json",
  ].join("\n");

  const rec = parseSessionContent(lines, {
    filePath: "/tmp/sessions/sess-1.jsonl",
    mtimeMs: 123456,
    size: lines.length,
  });

  assert.ok(rec);
  assert.equal(rec.sessionId, "sess-1");
  assert.equal(rec.cwd, "/tmp/proj");
  assert.equal(rec.isSubagent, false);
  assert.equal(rec.userTurns, 1);
  assert.equal(rec.modelCalls.length, 5);
  assert.equal(rec.modelCalls[0].model, "claude-opus-5");
  assert.equal(rec.modelCalls[0].usage.cost, 0.033);
  assert.equal(rec.modelCalls[1].model, "<synthetic>");
  assert.equal(rec.modelCalls[2].model, "Tools / summaries");
  assert.equal(rec.modelCalls[3].kind, "branch_summary");
  assert.equal(rec.modelCalls[4].usageRefId, "sess-1:usg1");

  assert.equal(rec.toolCalls.length, 1);
  assert.equal(rec.toolCalls[0].toolName, "bash");
  assert.equal(rec.toolCalls[0].isError, true);
});

test("parseSessionContent detects subagent sessions and normalizes tool names", () => {
  const content = JSON.stringify({
    type: "session",
    id: "sub-1",
    parentSession: "parent-1",
    timestamp: "2026-12-01T11:00:00.000Z",
  });

  const rec = parseSessionContent(content, {
    filePath: "/tmp/subagent-manager/run-abc/session.jsonl",
    mtimeMs: 1000,
    size: content.length,
  });
  assert.ok(rec);
  assert.equal(rec.isSubagent, true);
  assert.equal(normalizeToolName("functions.read"), "read");
  assert.equal(normalizeToolName("  bash "), "bash");
});

test("computeActiveDurationMs caps idle gaps at threshold", () => {
  const t0 = 1_700_000_000_000;
  // 10s gap, then 2 hour idle gap (capped to 15m), then 20s gap
  const timestamps = [t0, t0 + 10_000, t0 + 7_210_000, t0 + 7_230_000];
  const dur = computeActiveDurationMs(timestamps, 15 * 60 * 1000);
  assert.equal(dur, 10_000 + 15 * 60 * 1000 + 20_000);
});

test("parseInMemoryEntries handles empty and populated entries", () => {
  const empty = parseInMemoryEntries([], { sessionId: "live-1", cwd: "/tmp/work" });
  assert.equal(empty.sessionId, "live-1");
  assert.equal(empty.modelCalls.length, 0);

  const populated = parseInMemoryEntries(
    [
      {
        type: "message",
        timestamp: "2026-12-01T12:00:00.000Z",
        message: {
          role: "assistant",
          provider: "openai",
          model: "gpt-5",
          content: [{ type: "text", text: "ok" }],
          usage: { input: 50, output: 10, cacheRead: 0, cacheWrite: 0, cost: 0.002 },
        },
      },
    ],
    { sessionId: "live-1", cwd: "/tmp/work" },
  );
  assert.equal(populated.modelCalls.length, 1);
  assert.equal(populated.modelCalls[0].model, "gpt-5");
});

test("scanSidecars reads usage.jsonl and usage.jsonl.1 and dedupes by id", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "pi-stats-sidecar-"));
  try {
    const extDir = path.join(tmpDir, "auto-permissions");
    await mkdir(extDir, { recursive: true });
    await writeFile(
      path.join(extDir, "usage.jsonl"),
      [
        JSON.stringify({
          v: 1,
          id: "sc-1",
          ts: "2026-12-01T10:00:00.000Z",
          source: "auto-permissions",
          label: "guardian",
          provider: "anthropic",
          model: "claude-fable-5",
          usage: { input: 100, output: 20, cacheRead: 500, cacheWrite: 0, cost: 0.01 },
        }),
        JSON.stringify({
          v: 1,
          id: "sc-2",
          ts: "2026-12-01T10:05:00.000Z",
          source: "auto-permissions",
          label: "guardian",
          provider: "anthropic",
          model: "claude-fable-5",
          usage: { input: 200, output: 30, cacheRead: 0, cacheWrite: 0, cost: 0.02 },
        }),
      ].join("\n"),
    );
    await writeFile(
      path.join(extDir, "usage.jsonl.1"),
      JSON.stringify({
        v: 1,
        id: "sc-1", // duplicate across rotation
        ts: "2026-12-01T10:00:00.000Z",
        source: "auto-permissions",
        label: "guardian",
        provider: "anthropic",
        model: "claude-fable-5",
        usage: { input: 100, output: 20, cacheRead: 500, cacheWrite: 0, cost: 0.01 },
      }),
    );

    const sidecars = await scanSidecars(tmpDir);
    assert.equal(sidecars.length, 2);
    assert.deepEqual(
      sidecars.map((s) => s.id),
      ["sc-1", "sc-2"],
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("discoverSessionRoots combines agentDir, env vars, currentSessionDir, and extraDirs uniquely", () => {
  const roots = discoverSessionRoots({
    agentDir: "/tmp/agent-dir",
    currentSessionDir: "/tmp/custom-sess",
    extraDirs: ["/tmp/extra-one", "/tmp/agent-dir/sessions"],
    env: {
      PI_CODING_AGENT_SESSION_DIR: "/tmp/env-sess",
      PI_STATISTICS_SESSION_DIRS: `/tmp/extra-two${path.delimiter}/tmp/custom-sess`,
    },
  });

  assert.deepEqual(roots, [
    path.resolve("/tmp/agent-dir/sessions"),
    path.resolve("/tmp/env-sess"),
    path.resolve("/tmp/custom-sess"),
    path.resolve("/tmp/extra-one"),
    path.resolve("/tmp/extra-two"),
  ]);
});

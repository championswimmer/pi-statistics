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
  splitProviderModel,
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

test("splitProviderModel splits on first slash only", () => {
  assert.deepEqual(splitProviderModel("openrouter/typesafe/jev-1.14"), {
    provider: "openrouter",
    model: "typesafe/jev-1.14",
  });
  assert.deepEqual(splitProviderModel("cloudflare-workers-ai/@cf/cloudflare/clef"), {
    provider: "cloudflare-workers-ai",
    model: "@cf/cloudflare/clef",
  });
  assert.deepEqual(splitProviderModel("jev-1.14"), {
    provider: "unknown",
    model: "jev-1.14",
  });
  assert.equal(splitProviderModel("   "), null);
  assert.equal(splitProviderModel(undefined), null);
});

test("parseSessionContent attributes single-model codemode models.classify calls (1 and multiple)", () => {
  const lines = [
    JSON.stringify({ type: "session", id: "sess-cm-1", timestamp: "2026-12-05T10:00:00.000Z" }),
    JSON.stringify({
      type: "message",
      id: "tr-single",
      timestamp: "2026-12-05T10:00:05.000Z",
      message: {
        role: "toolResult",
        toolCallId: "tc-cm-1",
        toolName: "codemode",
        usage: { input: 120, output: 15, cacheRead: 0, cacheWrite: 0, cost: 0.005 },
        details: {
          calls: [
            {
              id: "c1",
              name: "models.classify",
              args: "openrouter/typesafe/jev-1.14",
              status: "ok",
              cost: 0.002,
            },
          ],
        },
      },
    }),
    JSON.stringify({
      type: "message",
      id: "tr-multi-same",
      timestamp: "2026-12-05T10:00:10.000Z",
      message: {
        role: "toolResult",
        toolCallId: "tc-cm-2",
        toolName: "codemode",
        details: {
          usage: { input: 200, output: 30, cacheRead: 50, cacheWrite: 0, cost: 0.006 },
          calls: [
            {
              id: "c2a",
              name: "models.classify",
              args: "openrouter/typesafe/jev-1.14",
              status: "ok",
              cost: 0.002,
            },
            {
              id: "c2b",
              name: "models.classify",
              args: "openrouter/typesafe/jev-1.14",
              status: "ok",
              cost: 0.002,
            },
            {
              id: "c2-running",
              name: "models.classify",
              args: "openrouter/typesafe/jev-1.14",
              status: "running",
            },
          ],
        },
      },
    }),
    // Zero-usage codemode classify call
    JSON.stringify({
      type: "message",
      id: "tr-zero",
      timestamp: "2026-12-05T10:00:15.000Z",
      message: {
        role: "toolResult",
        toolCallId: "tc-cm-3",
        toolName: "codemode",
        details: {
          calls: [
            {
              id: "c3",
              name: "models.classify",
              args: "typesafe/jev-latest",
              status: "ok",
            },
          ],
        },
      },
    }),
  ].join("\n");

  const rec = parseSessionContent(lines, {
    filePath: "/tmp/sess-cm-1.jsonl",
    mtimeMs: 1000,
    size: lines.length,
  });

  assert.ok(rec);
  assert.equal(rec.modelCalls.length, 4);
  assert.equal(
    rec.modelCalls.some((c) => c.model === "Tools / summaries"),
    false,
  );

  // Single call receives nested tokens and full targetTotalCost (0.005)
  assert.equal(rec.modelCalls[0].provider, "openrouter");
  assert.equal(rec.modelCalls[0].model, "typesafe/jev-1.14");
  assert.equal(rec.modelCalls[0].kind, "decision");
  assert.equal(rec.modelCalls[0].usage.input, 120);
  assert.equal(rec.modelCalls[0].usage.cost, 0.005);

  // Two calls to same model: primary gets nested tokens and remainder cost (0.006 - 0.002)
  assert.equal(rec.modelCalls[1].usage.input, 200);
  assert.ok(Math.abs(rec.modelCalls[1].usage.cost - 0.004) < 1e-12);
  assert.equal(rec.modelCalls[2].usage.input, 0);
  assert.equal(rec.modelCalls[2].usage.cost, 0.002);

  // Zero-usage decision call is retained
  assert.equal(rec.modelCalls[3].provider, "typesafe");
  assert.equal(rec.modelCalls[3].model, "jev-latest");
  assert.equal(rec.modelCalls[3].kind, "decision");
  assert.equal(rec.modelCalls[3].usage.cost, 0);
});

test("parseSessionContent handles multi-model codemode and mixed classify + generateImages", () => {
  const lines = [
    JSON.stringify({ type: "session", id: "sess-cm-2", timestamp: "2026-12-05T10:00:00.000Z" }),
    // Multi-model codemode
    JSON.stringify({
      type: "message",
      id: "tr-multi-diff",
      timestamp: "2026-12-05T10:00:05.000Z",
      message: {
        role: "toolResult",
        toolCallId: "tc-multi",
        toolName: "codemode",
        usage: { input: 300, output: 40, cacheRead: 0, cacheWrite: 0, cost: 0.01 },
        details: {
          calls: [
            {
              id: "m1",
              name: "models.classify",
              args: "typesafe/jev-1.14",
              status: "ok",
              cost: 0.002,
            },
            {
              id: "m2",
              name: "models.classify",
              args: "openrouter/typesafe/jev-1.14",
              status: "ok",
              cost: 0.003,
            },
          ],
        },
      },
    }),
    // Mixed models.classify + models.generateImages
    JSON.stringify({
      type: "message",
      id: "tr-mixed",
      timestamp: "2026-12-05T10:00:10.000Z",
      message: {
        role: "toolResult",
        toolCallId: "tc-mixed",
        toolName: "codemode",
        usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, cost: 0.05 },
        details: {
          calls: [
            {
              id: "mc1",
              name: "models.classify",
              args: "typesafe/jev-1.14",
              status: "ok",
              cost: 0.002,
            },
            {
              id: "gi1",
              name: "models.generateImages",
              args: "google/imagen-4",
              status: "ok",
              cost: 0.048,
            },
          ],
        },
      },
    }),
    // Zero-usage type: "usage" decision entry with model and no usage field
    JSON.stringify({
      type: "usage",
      id: "u-zero",
      timestamp: "2026-12-05T10:00:15.000Z",
      kind: "decision",
      provider: "typesafe",
      model: "jev-1.14",
    }),
  ].join("\n");

  const rec = parseSessionContent(lines, {
    filePath: "/tmp/sess-cm-2.jsonl",
    mtimeMs: 1000,
    size: lines.length,
  });

  assert.ok(rec);
  // Multi-model: 2 decision calls + 1 remainder (callCount: 0)
  // Mixed: 1 decision call + 1 remainder (callCount: 1)
  // Zero-usage entry: 1 decision call
  assert.equal(rec.modelCalls.length, 6);

  assert.equal(rec.modelCalls[0].kind, "decision");
  assert.equal(rec.modelCalls[0].usage.input, 0);
  assert.equal(rec.modelCalls[0].usage.cost, 0.002);

  assert.equal(rec.modelCalls[1].kind, "decision");
  assert.equal(rec.modelCalls[1].usage.cost, 0.003);

  const multiRemainder = rec.modelCalls[2];
  assert.equal(multiRemainder.model, "Tools / summaries");
  assert.equal(multiRemainder.kind, "toolResult");
  assert.equal(multiRemainder.callCount, 0);
  assert.equal(multiRemainder.usage.input, 300);
  assert.ok(Math.abs(multiRemainder.usage.cost - 0.005) < 1e-12);

  assert.equal(rec.modelCalls[3].kind, "decision");
  assert.equal(rec.modelCalls[3].usage.cost, 0.002);

  const mixedRemainder = rec.modelCalls[4];
  assert.equal(mixedRemainder.model, "Tools / summaries");
  assert.equal(mixedRemainder.callCount, 1);
  assert.ok(Math.abs(mixedRemainder.usage.cost - 0.048) < 1e-12);

  assert.equal(rec.modelCalls[5].kind, "decision");
  assert.equal(rec.modelCalls[5].model, "jev-1.14");
  assert.equal(rec.modelCalls[5].usage.input, 0);
  assert.equal(rec.modelCalls[5].usage.cost, 0);
});

test("scanSidecars reads decision sidecars without usage and preserves sessionId", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "pi-stats-decision-sc-"));
  try {
    const extDir = path.join(tmpDir, "pi-statistics");
    await mkdir(extDir, { recursive: true });
    await writeFile(
      path.join(extDir, "usage.jsonl"),
      JSON.stringify({
        v: 1,
        id: "pi-decision:s1:1:1",
        ts: 1_700_000_000_000,
        source: "pi-statistics",
        label: "decision",
        provider: "typesafe",
        model: "jev-1.14",
        sessionId: "s1",
      }),
    );

    const sidecars = await scanSidecars(tmpDir);
    assert.equal(sidecars.length, 1);
    assert.equal(sidecars[0].sessionId, "s1");
    assert.equal(sidecars[0].usage.input, 0);
    assert.equal(sidecars[0].usage.cost, 0);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

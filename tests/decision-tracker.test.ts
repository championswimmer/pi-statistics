import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import {
  DECISION_SIDECAR_LABEL,
  DECISION_SIDECAR_SOURCE,
  DecisionCallTracker,
} from "../src/decision-tracker.ts";

test("DecisionCallTracker attaches idempotently, captures calls, skips codemode, persists metadata-only 0o600 JSONL, and detaches cleanly", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "pi-stats-tracker-"));
  try {
    const sidecarPath = path.join(tmpDir, "pi-statistics", "usage.jsonl");
    const tracker = new DecisionCallTracker({ sidecarPath });

    let rawCallCount = 0;
    const originalClassify = async (model: any, _context: any) => {
      rawCallCount++;
      if (rawCallCount === 1) {
        return {
          provider: model.provider,
          model: model.id,
          stopReason: "stop",
          responseId: "resp-123",
          timestamp: 1_700_000_001_000,
          answers: { allow: { type: "bool", probability: 0.99 } },
          usage: { input: 80, output: 12, cacheRead: 0, cacheWrite: 0, cost: { total: 0.002 } },
        };
      }
      if (rawCallCount === 2) {
        // Zero-usage stopResult (no usage object)
        return {
          provider: model.provider,
          model: model.id,
          stopReason: "stop",
          timestamp: 1_700_000_002_000,
          answers: { route: { type: "choice", choice: "fast", probabilities: {}, confidence: 1 } },
        };
      }
      if (rawCallCount === 3) {
        // Error with no usage -> ignored
        return {
          provider: model.provider,
          model: model.id,
          stopReason: "error",
          errorMessage: "rate limit",
          timestamp: 1_700_000_003_000,
          answers: {},
        };
      }
      // Inside codemode -> ignored
      return {
        provider: model.provider,
        model: model.id,
        stopReason: "stop",
        timestamp: 1_700_000_004_000,
        usage: { input: 50, output: 10, cacheRead: 0, cacheWrite: 0, cost: 0.001 },
        answers: {},
      };
    };

    const registry = { classify: originalClassify };

    let currentSessionId = "sess-a";
    const detach1 = tracker.attach(registry, () => currentSessionId);
    const wrappedFn = registry.classify;
    assert.notEqual(wrappedFn, originalClassify);

    // Re-attaching updates getSessionId without double-wrapping
    const detach2 = tracker.attach(registry, () => "sess-b");
    assert.equal(registry.classify, wrappedFn);

    const secretContext = {
      state: "SECRET_PROMPT_STATE",
      questions: [{ id: "q1", prompt: "SECRET_QUESTION" }],
      images: ["SECRET_IMAGE_DATA"],
    };

    // Call 1: usage + responseId
    const res1 = await registry.classify({ provider: "openrouter", id: "typesafe/jev-1.14" }, secretContext);
    assert.equal(res1.responseId, "resp-123");

    // Call 2: stopReason === "stop" without usage
    await registry.classify({ provider: "typesafe", id: "jev-latest" }, secretContext);

    // Call 3: error without usage -> skipped
    await registry.classify({ provider: "typesafe", id: "jev-latest" }, secretContext);

    // Call 4: while codemode tool execution is active -> skipped
    tracker.onToolExecutionStart("functions.codemode");
    await registry.classify({ provider: "typesafe", id: "jev-latest" }, secretContext);
    tracker.onToolExecutionEnd("codemode");

    await tracker.flush();

    const calls = tracker.getRecordedCalls();
    assert.equal(calls.length, 2);
    assert.equal(calls[0].id, "pi-decision:resp:resp-123");
    assert.equal(calls[0].source, DECISION_SIDECAR_SOURCE);
    assert.equal(calls[0].label, DECISION_SIDECAR_LABEL);
    assert.equal(calls[0].sessionId, "sess-b");
    assert.equal(calls[0].usage.input, 80);
    assert.equal(calls[0].usage.cost, 0.002);

    assert.equal(calls[1].model, "jev-latest");
    assert.equal(calls[1].usage.input, 0);
    assert.equal(calls[1].usage.cost, 0);

    // Verify 0o600 permissions and metadata-only contents on disk
    const st = await stat(sidecarPath);
    assert.equal(st.mode & 0o777, 0o600);
    const raw = await readFile(sidecarPath, "utf8");
    assert.equal(raw.includes("SECRET_PROMPT_STATE"), false);
    assert.equal(raw.includes("SECRET_QUESTION"), false);
    assert.equal(raw.includes("SECRET_IMAGE_DATA"), false);
    assert.equal(raw.includes("answers"), false);
    assert.equal(raw.includes("probability"), false);

    // Detach restores original classify method
    detach2();
    assert.equal(registry.classify, originalClassify);
    detach1();
    assert.equal(registry.classify, originalClassify);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

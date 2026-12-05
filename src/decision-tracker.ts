/**
 * Live `ModelRegistry.classify()` observer for `pi-statistics`.
 *
 * Records metadata-only decision-model calls made directly through Pi's
 * `ctx.modelRegistry.classify()` outside `codemode` tool executions and
 * persists them to `<agentDir>/pi-statistics/usage.jsonl` with mode `0o600`.
 * Never stores prompts, state, questions, images, or decision answers.
 */
import { appendFile, mkdir } from "node:fs/promises";
import * as path from "node:path";
import {
  extractTokenUsage,
  hasNonZeroUsage,
  normalizeToolName,
  parseTimestampMs,
  resolveAgentDir,
  zeroUsage,
} from "./scanner.ts";
import type { SidecarCallRecord } from "./types.ts";

export const DECISION_SIDECAR_SOURCE = "pi-statistics";
export const DECISION_SIDECAR_LABEL = "decision";

export interface ClassifiableRegistry {
  classify(model: any, context: any, options?: any): Promise<any>;
}

export interface DecisionTrackerOptions {
  sidecarPath?: string;
  agentDir?: string;
  env?: NodeJS.ProcessEnv;
  persist?: boolean;
}

interface AttachedRegistryEntry {
  original: ClassifiableRegistry["classify"];
  wrapper: ClassifiableRegistry["classify"];
  getSessionId: () => string | undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

export function resolveDecisionSidecarPath(
  agentDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return path.join(resolveAgentDir(agentDir, env), DECISION_SIDECAR_SOURCE, "usage.jsonl");
}

/**
 * Observes `ModelRegistry.classify()` calls made outside `codemode` tool runs,
 * retaining metadata-only `SidecarCallRecord` entries in memory and optionally
 * appending them to `<agentDir>/pi-statistics/usage.jsonl`.
 */
export class DecisionCallTracker {
  private readonly sidecarPath: string;
  private readonly persist: boolean;
  private readonly recordsById = new Map<string, SidecarCallRecord>();
  private readonly attached = new WeakMap<ClassifiableRegistry, AttachedRegistryEntry>();
  private activeCodemodeCount = 0;
  private seq = 0;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(opts: DecisionTrackerOptions = {}) {
    this.sidecarPath = opts.sidecarPath ?? resolveDecisionSidecarPath(opts.agentDir, opts.env);
    this.persist = opts.persist !== false;
  }

  onToolExecutionStart(toolName: string): void {
    if (normalizeToolName(toolName) === "codemode") {
      this.activeCodemodeCount++;
    }
  }

  onToolExecutionEnd(toolName: string): void {
    if (normalizeToolName(toolName) === "codemode") {
      this.activeCodemodeCount = Math.max(0, this.activeCodemodeCount - 1);
    }
  }

  attach(
    registry: ClassifiableRegistry | undefined | null,
    getSessionId: () => string | undefined,
  ): () => void {
    if (!registry || typeof registry.classify !== "function") {
      return () => {};
    }

    const existing = this.attached.get(registry);
    if (existing && registry.classify === existing.wrapper) {
      existing.getSessionId = getSessionId;
      return () => this.detach(registry, existing.wrapper);
    }

    const original = registry.classify;
    const entry: AttachedRegistryEntry = {
      original,
      wrapper: original,
      getSessionId,
    };

    const tracker = this;
    const wrapper: ClassifiableRegistry["classify"] = async function (
      this: unknown,
      model: unknown,
      context: unknown,
      options?: unknown,
    ) {
      const result = await entry.original.call(
        this === undefined ? registry : this,
        model,
        context,
        options,
      );
      try {
        tracker.recordClassifyResult(model, result, entry.getSessionId());
      } catch {
        // Never allow telemetry tracking errors to affect callers
      }
      return result;
    };

    entry.wrapper = wrapper;
    this.attached.set(registry, entry);
    registry.classify = wrapper;

    return () => this.detach(registry, wrapper);
  }

  getRecordedCalls(): SidecarCallRecord[] {
    return Array.from(this.recordsById.values());
  }

  async flush(): Promise<void> {
    await this.writeQueue;
  }

  private detach(
    registry: ClassifiableRegistry,
    wrapper: ClassifiableRegistry["classify"],
  ): void {
    const current = this.attached.get(registry);
    if (!current || current.wrapper !== wrapper) {
      return;
    }
    if (registry.classify === wrapper) {
      registry.classify = current.original;
    }
    this.attached.delete(registry);
  }

  private recordClassifyResult(
    modelArg: unknown,
    result: unknown,
    rawSessionId: string | undefined,
  ): void {
    if (this.activeCodemodeCount > 0 || !result || typeof result !== "object") {
      return;
    }

    const res = result as Record<string, unknown>;
    const parsedUsage = extractTokenUsage(res.usage);
    const hasUsage = parsedUsage !== null && hasNonZeroUsage(parsedUsage);
    if (res.stopReason !== "stop" && !hasUsage) {
      return;
    }

    const ts = parseTimestampMs(res.timestamp) ?? Date.now();
    const sessionId = nonEmptyString(rawSessionId);
    const responseId = nonEmptyString(res.responseId);
    const id = responseId
      ? `pi-decision:resp:${responseId}`
      : `pi-decision:${sessionId ?? "global"}:${ts}:${++this.seq}`;

    if (this.recordsById.has(id)) {
      return;
    }

    const modelObj =
      modelArg && typeof modelArg === "object"
        ? (modelArg as Record<string, unknown>)
        : undefined;
    const provider =
      nonEmptyString(res.provider) ?? nonEmptyString(modelObj?.provider) ?? "unknown";
    const model =
      nonEmptyString(res.model) ?? nonEmptyString(modelObj?.id) ?? "unknown";

    const record: SidecarCallRecord = {
      id,
      ts,
      source: DECISION_SIDECAR_SOURCE,
      label: DECISION_SIDECAR_LABEL,
      provider,
      model,
      usage: parsedUsage ?? zeroUsage(),
      ...(sessionId ? { sessionId } : {}),
    };

    this.recordsById.set(id, record);

    if (this.persist) {
      const line = `${JSON.stringify({ v: 1, ...record })}\n`;
      this.writeQueue = this.writeQueue
        .then(async () => {
          await mkdir(path.dirname(this.sidecarPath), { recursive: true, mode: 0o700 });
          await appendFile(this.sidecarPath, line, { encoding: "utf8", mode: 0o600 });
        })
        .catch(() => {});
    }
  }
}

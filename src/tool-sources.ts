/**
 * Live tool source/package attribution for `pi-statistics`.
 *
 * Maps tool names from Pi's live `pi.getAllTools()` registry to human-readable
 * package or extension labels without touching disk.
 */
import * as path from "node:path";
import type { ToolInfo } from "@earendil-works/pi-coding-agent";
import { normalizeToolName } from "./scanner.ts";
import type { ToolSourceMap } from "./types.ts";

export type ToolSourceCandidate = Pick<ToolInfo, "name" | "sourceInfo" | "namespace">;

function cleanPackageSource(rawSource: string): string {
  let clean = rawSource.trim();
  for (const prefix of ["npm:", "git:", "local:", "file:"]) {
    if (clean.startsWith(prefix)) {
      clean = clean.slice(prefix.length);
      break;
    }
  }

  // Strip @version suffix while preserving scoped @scope/package
  if (clean.startsWith("@")) {
    const slashIdx = clean.indexOf("/");
    if (slashIdx > 0) {
      const atIdx = clean.indexOf("@", slashIdx + 1);
      if (atIdx > 0) clean = clean.slice(0, atIdx);
    }
  } else {
    const atIdx = clean.indexOf("@");
    if (atIdx > 0) clean = clean.slice(0, atIdx);
  }

  // Tidy git URLs such as github.com/owner/repo.git -> owner/repo
  clean = clean.replace(/\.git$/i, "");
  clean = clean.replace(/^https?:\/\/(www\.)?/i, "");
  return clean || rawSource;
}

function cleanTopLevelPath(filePath: string): string {
  const normalized = filePath.trim();
  if (!normalized) return "local";
  const base = path.basename(normalized, path.extname(normalized));
  if (base === "index" || base === "mod" || base === "main") {
    const parent = path.basename(path.dirname(normalized));
    if (parent && parent !== "." && parent !== "/") {
      return parent;
    }
  }
  return base || normalized;
}

/** Format a live `ToolInfo` source into a compact label for the Tools table. */
export function formatToolSource(tool: ToolSourceCandidate): string {
  const { sourceInfo, namespace } = tool;
  if (!sourceInfo) return "unknown";

  if (sourceInfo.source === "builtin" || sourceInfo.path.startsWith("builtin:")) {
    if (sourceInfo.path === "builtin:mcp" || namespace?.name) {
      const alias = namespace?.aliases?.[0]?.trim();
      const ns = alias || namespace?.name?.replace(/^mcp__/, "") || "mcp";
      return `mcp:${ns}`;
    }
    return "built-in";
  }

  if (sourceInfo.origin === "package") {
    return cleanPackageSource(sourceInfo.source);
  }

  if (sourceInfo.origin === "top-level") {
    return cleanTopLevelPath(sourceInfo.path);
  }

  return sourceInfo.source || "unknown";
}

/** Build a lookup map from normalized tool name to source label. */
export function buildToolSourceMap(
  tools: readonly ToolSourceCandidate[],
): ToolSourceMap {
  const map = new Map<string, string>();
  for (const tool of tools) {
    const normalized = normalizeToolName(tool.name);
    if (!normalized) continue;
    map.set(normalized, formatToolSource(tool));
  }
  return map;
}

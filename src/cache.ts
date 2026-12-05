/**
 * Disposable file-stat-keyed session index cache for `pi-statistics`.
 *
 * Stored at `<agentDir>/pi-statistics/cache.json` with mode `0o600` using
 * atomic temp-file writes. Never stores conversation text or tool payloads.
 */
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import * as path from "node:path";
import {
  collectSessionFiles,
  discoverSessionRoots,
  parseSessionContent,
  resolveAgentDir,
  scanSidecars,
} from "./scanner.ts";
import type { SessionRecord, SidecarCallRecord } from "./types.ts";

export const CACHE_SCHEMA_VERSION = 2;
const PARSE_CONCURRENCY = 16;

interface CachePayload {
  schemaVersion: number;
  entries: Record<string, SessionRecord>;
}

export function resolveCachePath(
  agentDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return path.join(resolveAgentDir(agentDir, env), "pi-statistics", "cache.json");
}

function isValidCachedRecord(record: unknown): record is SessionRecord {
  if (typeof record !== "object" || record === null) return false;
  const r = record as Partial<SessionRecord>;
  return (
    typeof r.filePath === "string" &&
    typeof r.mtimeMs === "number" &&
    typeof r.size === "number" &&
    typeof r.sessionId === "string" &&
    typeof r.startedAt === "number" &&
    typeof r.endedAt === "number" &&
    Array.isArray(r.eventTimestamps) &&
    Array.isArray(r.modelCalls) &&
    Array.isArray(r.toolCalls)
  );
}

export async function loadCache(
  cachePath: string,
): Promise<Record<string, SessionRecord>> {
  let raw: string;
  try {
    raw = await readFile(cachePath, "utf8");
  } catch {
    return {};
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }

  if (
    typeof parsed !== "object" ||
    parsed === null ||
    (parsed as Partial<CachePayload>).schemaVersion !== CACHE_SCHEMA_VERSION ||
    typeof (parsed as Partial<CachePayload>).entries !== "object" ||
    (parsed as Partial<CachePayload>).entries === null
  ) {
    return {};
  }

  const out: Record<string, SessionRecord> = {};
  for (const [key, value] of Object.entries((parsed as CachePayload).entries)) {
    if (isValidCachedRecord(value)) {
      out[key] = value;
    }
  }
  return out;
}

export async function saveCache(
  cachePath: string,
  entries: Record<string, SessionRecord>,
): Promise<void> {
  const dir = path.dirname(cachePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
  const payload: CachePayload = {
    schemaVersion: CACHE_SCHEMA_VERSION,
    entries,
  };

  try {
    await writeFile(tmpPath, JSON.stringify(payload), {
      encoding: "utf8",
      mode: 0o600,
    });
    await rename(tmpPath, cachePath);
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
}

export interface ScanSessionsOptions {
  agentDir?: string;
  cachePath?: string;
  currentSessionDir?: string;
  extraDirs?: readonly string[];
  includeSidecars?: boolean;
  forceRescan?: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface ScanSessionsResult {
  sessions: SessionRecord[];
  sidecars: SidecarCallRecord[];
  stats: {
    filesScanned: number;
    cacheHits: number;
    filesParsed: number;
    scanMs: number;
  };
}

/**
 * Scan all discovered Pi session files (using cached records for unchanged
 * files unless `forceRescan` is true) and optionally extension sidecars.
 */
export async function scanAllSessions(
  opts: ScanSessionsOptions = {},
): Promise<ScanSessionsResult> {
  const started = Date.now();
  const env = opts.env ?? process.env;
  const agentDir = resolveAgentDir(opts.agentDir, env);
  const cachePath = opts.cachePath ?? resolveCachePath(agentDir, env);

  const roots = discoverSessionRoots({
    agentDir,
    currentSessionDir: opts.currentSessionDir,
    extraDirs: opts.extraDirs,
    env,
  });

  const [files, previousCache, sidecars] = await Promise.all([
    collectSessionFiles(roots),
    opts.forceRescan ? Promise.resolve({} as Record<string, SessionRecord>) : loadCache(cachePath),
    opts.includeSidecars === false ? Promise.resolve([] as SidecarCallRecord[]) : scanSidecars(agentDir),
  ]);

  const nextCache: Record<string, SessionRecord> = {};
  const sessions: SessionRecord[] = [];
  const toParse: typeof files = [];
  let cacheHits = 0;

  for (const file of files) {
    const cached = previousCache[file.filePath];
    if (
      !opts.forceRescan &&
      cached &&
      cached.mtimeMs === file.mtimeMs &&
      cached.size === file.size
    ) {
      nextCache[file.filePath] = cached;
      sessions.push(cached);
      cacheHits++;
    } else {
      toParse.push(file);
    }
  }

  for (let i = 0; i < toParse.length; i += PARSE_CONCURRENCY) {
    const batch = toParse.slice(i, i + PARSE_CONCURRENCY);
    const parsedBatch = await Promise.all(
      batch.map(async (file) => {
        try {
          const content = await readFile(file.filePath, "utf8");
          return parseSessionContent(content, file);
        } catch {
          return null;
        }
      }),
    );
    for (const record of parsedBatch) {
      if (record) {
        nextCache[record.filePath] = record;
        sessions.push(record);
      }
    }
  }

  const prevKeys = Object.keys(previousCache);
  const nextKeys = Object.keys(nextCache);
  const cacheChanged =
    Boolean(opts.forceRescan) ||
    toParse.length > 0 ||
    prevKeys.length !== nextKeys.length;

  if (cacheChanged) {
    // Best-effort cache write; read-only filesystems should not break /stats
    await saveCache(cachePath, nextCache).catch(() => {});
  }

  return {
    sessions,
    sidecars,
    stats: {
      filesScanned: files.length,
      cacheHits,
      filesParsed: toParse.length,
      scanMs: Date.now() - started,
    },
  };
}

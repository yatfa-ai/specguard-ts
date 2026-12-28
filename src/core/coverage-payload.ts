import { realpathSync } from "node:fs";
import path from "node:path";

/**
 * Turns a CI-produced Istanbul `coverage-final.json` into the body of
 * `POST /api/v1/coverage` — a translation and nothing more. This package
 * never measures, merges or filters coverage; it re-expresses what CI wrote in
 * the one shape the platform's validator accepts.
 *
 * The input is the JSON the Istanbul family writes: nyc, c8 with
 * `--reporter=json`, and Vitest or Jest with `coverage.reporter: ["json"]`. It
 * is a map keyed by ABSOLUTE source path, each entry carrying `statementMap`
 * and `s` (statement locations and hit counts) and, when the tool tracked
 * them, `branchMap` and `b` (branch locations and one hit count per arm).
 *
 * What a verbatim pipe would get wrong, and what is done about each:
 *
 *   - The platform wants per-LINE counts, Istanbul counts per STATEMENT. A
 *     line's entry is `null` where no statement starts and otherwise the
 *     largest hit count among the statements starting there — the line was
 *     reached as often as its most-reached statement.
 *   - The platform stores derived counts, so each branch ARM becomes one
 *     `{coverage: n}` and nothing about where the branch sits. The key is left
 *     off when the entry has no branches: a missing key stores NULL columns,
 *     while an empty array would claim a measured zero.
 *   - The keys are absolute and the platform refuses absolute paths, so each is
 *     re-expressed relative to the path root. A file with no spelling under
 *     that root is skipped and counted, never sent absolute.
 *
 * What is refused outright ({@link UnusableCoverage}): input that is not an
 * Istanbul coverage map, including SimpleCov's JSON, which is a different
 * document and is named for what it is rather than half-translated.
 */

/** The file cannot be turned into a coverage report at all — always a statement about the INPUT, never about the platform. */
export class UnusableCoverage extends Error {}

export interface CoverageFile {
  lines: Array<number | null>;
  branches?: Array<{ coverage: number }>;
}

export interface CoverageBody {
  commit_sha: string;
  ci_run_id?: string;
  coverage: Record<string, CoverageFile>;
}

export interface CoveragePayload {
  body: CoverageBody;
  /** Files the input named that lie outside the path root and were left out of `body`. */
  skipped: number;
}

export interface CoveragePayloadOptions {
  commitSha: string;
  /** Omitted from the body when null. */
  ciRunId: string | null;
  /** What absolute keys are made relative to (`resolveRunRoots(...).pathRoot`). */
  pathRoot: string;
  /** Where the suite ran; a relative key is read against it. Defaults to the path root. */
  cwd?: string;
}

type Dict = Record<string, unknown>;

function isDict(value: unknown): value is Dict {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function typeName(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  if (typeof value === "object") return "an object";
  return `a ${typeof value}`;
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

export function buildCoveragePayload(text: string, options: CoveragePayloadOptions): CoveragePayload {
  const document = parse(text);
  const roots = rootSpellings(options.pathRoot);
  const cwd = options.cwd ?? options.pathRoot;
  const entries = Object.entries(document);

  const coverage: Record<string, CoverageFile> = {};
  const origin = new Map<string, string>();
  let skipped = 0;
  for (const [key, entry] of entries) {
    const relative = repoRelative(key, roots, cwd);
    if (relative === null) {
      skipped += 1;
      continue;
    }
    const first = origin.get(relative);
    if (first !== undefined) {
      throw new UnusableCoverage(
        `${key} and ${first} are the same file (${relative}) — send each file once`,
      );
    }
    origin.set(relative, key);
    coverage[relative] = translate(key, entry);
  }

  if (Object.keys(coverage).length === 0 && entries.length > 0) {
    throw new UnusableCoverage(
      `none of the ${entries.length} ${entries.length === 1 ? "file" : "files"} in the report lies under the path root ` +
        `${roots[0]} — nothing to send`,
    );
  }

  const body: CoverageBody =
    options.ciRunId === null
      ? { commit_sha: options.commitSha, coverage }
      : { commit_sha: options.commitSha, ci_run_id: options.ciRunId, coverage };
  return { body, skipped };
}

function parse(text: string): Dict {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    const first = (err instanceof Error ? err.message : String(err)).split("\n")[0] ?? "";
    throw new UnusableCoverage(`the file is not valid JSON (${first.trim()})`);
  }
  if (!isDict(parsed)) {
    throw new UnusableCoverage(
      `the file is ${typeName(parsed)} of JSON, and an Istanbul coverage-final.json is an object`,
    );
  }
  if (isDict(parsed.coverage) && Object.values(parsed.coverage).some(looksLikeSimpleCovFile)) {
    throw new UnusableCoverage(
      "this is SimpleCov's coverage.json, not an Istanbul coverage-final.json — " +
        "specguard-coverage in the Ruby client forwards that one",
    );
  }
  return parsed;
}

/** SimpleCov's per-file shape: `lines` (and maybe `branches`), with no Istanbul `statementMap`. */
function looksLikeSimpleCovFile(entry: unknown): boolean {
  return isDict(entry) && !("statementMap" in entry) && ("lines" in entry || "branches" in entry);
}

function translate(key: string, entry: unknown): CoverageFile {
  if (!isDict(entry)) {
    throw new UnusableCoverage(
      `${key}: the entry is ${typeName(entry)}, not an object with \`statementMap\` and \`s\` — ` +
        "this is not an Istanbul coverage-final.json",
    );
  }
  if (looksLikeSimpleCovFile(entry)) {
    throw new UnusableCoverage(
      `${key}: the entry has \`lines\` and no \`statementMap\` — this is SimpleCov's coverage.json, ` +
        "not an Istanbul coverage-final.json",
    );
  }
  if (!isDict(entry.statementMap) || !isDict(entry.s)) {
    throw new UnusableCoverage(
      `${key}: the entry has no \`statementMap\` and \`s\` objects — this is not an Istanbul coverage-final.json`,
    );
  }

  const file: CoverageFile = { lines: lineHits(key, entry.statementMap, entry.s) };
  const arms = branchArms(key, entry.branchMap, entry.b);
  if (arms !== null) file.branches = arms;
  return file;
}

function lineHits(key: string, statementMap: Dict, hits: Dict): Array<number | null> {
  const lines: Array<number | null> = [];
  for (const [id, location] of Object.entries(statementMap)) {
    const line = isDict(location) && isDict(location.start) ? location.start.line : undefined;
    if (typeof line !== "number" || !Number.isInteger(line) || line < 1) {
      throw new UnusableCoverage(`${key}: statementMap[${id}] has no start line`);
    }
    const count = hits[id];
    if (!isCount(count)) {
      throw new UnusableCoverage(`${key}: s[${id}] is not a hit count for statementMap[${id}]`);
    }
    // Index 0 is line 1; the array grows only to the highest statement line.
    while (lines.length < line) lines.push(null);
    const seen = lines[line - 1];
    lines[line - 1] = seen === null || seen === undefined ? count : Math.max(seen, count);
  }
  return lines;
}

/** One entry per arm, or `null` when the entry reported no branches at all. */
function branchArms(key: string, branchMap: unknown, b: unknown): Array<{ coverage: number }> | null {
  if (branchMap === undefined || branchMap === null) return null;
  if (!isDict(branchMap)) {
    throw new UnusableCoverage(`${key}: \`branchMap\` is ${typeName(branchMap)}, not an object`);
  }
  const ids = Object.keys(branchMap);
  if (ids.length === 0) return null;
  if (!isDict(b)) {
    throw new UnusableCoverage(`${key}: the entry has a \`branchMap\` and no \`b\` object`);
  }
  const arms: Array<{ coverage: number }> = [];
  for (const id of ids) {
    const counts = b[id];
    if (!Array.isArray(counts) || !counts.every(isCount)) {
      throw new UnusableCoverage(`${key}: b[${id}] is not an array of hit counts for branchMap[${id}]`);
    }
    for (const count of counts) arms.push({ coverage: count });
  }
  return arms;
}

/** The path root as spelled, then as its real path: a key may use either (a symlinked checkout is the usual cause). */
function rootSpellings(pathRoot: string): string[] {
  const roots = [pathRoot];
  try {
    const real = realpathSync(pathRoot);
    if (real !== pathRoot) roots.push(real);
  } catch {
    // An unreadable root just means one spelling.
  }
  return roots;
}

/** `null` when the key has no repo-relative spelling under any root. */
function repoRelative(key: string, roots: string[], cwd: string): string | null {
  if (key === "") return null;
  const absolute = path.resolve(cwd, key);
  for (const root of roots) {
    const rel = path.relative(root, absolute);
    if (rel === "" || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) continue;
    return rel.split(path.sep).join("/");
  }
  return null;
}

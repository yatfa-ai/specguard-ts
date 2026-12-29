import { readFile } from "node:fs/promises";
import path from "node:path";
import { buildCoveragePayload, UnusableCoverage } from "./coverage-payload.js";
import { readRunnerEnv } from "./env.js";
import { resolveRunRoots } from "./path-root.js";
import { ADVICE, deliverCoverage, describeHttpFailure, isRepositoryRequired, repositoryIdProblem, version } from "./transport.js";

/**
 * `specguard-coverage` — forward a CI-produced Istanbul `coverage-final.json`
 * to `POST /api/v1/coverage`, so the platform can fold line and branch
 * coverage into the run it already holds.
 *
 * Forwarding only. This package produces and instruments no coverage; the
 * reporters never call this; nothing is sent unless this command is run. Run
 * it AFTER the suite's ingest has landed: a coverage report attaches to a run
 * that already exists, and the platform answers 404 — never creating one —
 * when it finds none for the commit (and `ci_run_id`, when the CI provider
 * names one) read from the same environment the reporters use.
 *
 * Exit codes — `specguard-ingest`'s contract, over one delivery:
 *
 *   0  the platform accepted the report (202)
 *   1  the platform refused the report's content (400), reasons printed —
 *      except a 400 with `reason: "repository_required"`, a setup refusal
 *      (an agent key reaching several repositories, none named), which is 2
 *   2  this tool could not do its job: bad usage, no endpoint / key / commit
 *      configured, a file it could not read or that is not a
 *      coverage-final.json, or a delivery that never got a verdict about the
 *      content — a 401, 404, 429, 5xx or a connection that failed
 *
 * `run` RETURNS one of those and never throws.
 */

export const EXIT_OK = 0;
export const EXIT_REFUSED = 1;
export const EXIT_MISUSE = 2;

const BANNER = "Usage: specguard-coverage [options] [<coverage-final.json>]";
const DEFAULT_PATH = "coverage/coverage-final.json";

/** The status that carries a verdict about the report's content; every other failure is "not delivered". */
const CONTENT_REFUSAL_CODE = 400;

/** How long one platform sentence may be before it is cut, so a hostile body cannot flood a CI log. */
const MAX_MESSAGE_LENGTH = 300;

class UsageError extends Error {}

export interface CoverageStream {
  write(text: string): unknown;
}

export interface CoverageRunOptions {
  /** Overrides the process environment (tests). */
  env?: Record<string, string | undefined>;
  /** Transport injection (tests). */
  fetchImpl?: typeof fetch;
  /** Where the suite ran; relative paths and the path root start here. Defaults to `process.cwd()`. */
  cwd?: string;
}

function helpText(): string {
  return [
    BANNER,
    "",
    `Forwards a CI-produced Istanbul coverage-final.json (default ${DEFAULT_PATH}) to`,
    "SpecGuard, which attaches it to the run you already ingested for the same",
    "commit. Run it after the suite's own delivery, not before — a report with",
    "no ingested run to attach to is a 404. Nothing is produced here: the file is",
    "written by your coverage tool — nyc, c8 with --reporter=json, or Vitest or",
    'Jest with coverage.reporter: ["json"] — and only forwarded.',
    "",
    "Statements are sent as per-line hit counts and branch arms as branch hit",
    "counts. Files are re-expressed relative to the repository root; a file",
    "outside it is skipped and counted on stderr, never sent. SimpleCov's",
    "coverage.json, LCOV and Cobertura are not accepted.",
    "",
    "Needs SPECGUARD_ENDPOINT and SPECGUARD_API_KEY (and SPECGUARD_REPOSITORY_ID",
    "for an sga_ agent key), and the commit — from your CI provider or git, or",
    "SPECGUARD_COMMIT_SHA — exactly as the reporters do.",
    "",
    "Options:",
    "  -v, --version     Print the version (specguard-ts <version>) and exit",
    "  -h, --help        Print this help and exit",
    "",
    "Exit codes:",
    "  0  the report was accepted",
    "  1  the platform refused the report's content (HTTP 400, except",
    "     reason repository_required, which is a setup problem: exit 2)",
    "  2  this tool could not do its job — misuse, an unusable file, no",
    "     configuration, or a delivery that got no verdict on the content",
    "     (401, 404, 429, 5xx, no connection)",
    "",
  ].join("\n");
}

/** The one file to forward; help and version are answered before this is reached. */
function parseArgs(argv: string[]): { file: string } {
  const files: string[] = [];
  for (const arg of argv) {
    if (arg.startsWith("-") && arg !== "-") throw new UsageError(`invalid option: ${arg}`);
    files.push(arg);
  }
  if (files.length > 1) {
    throw new UsageError(`one file at a time, got ${files.length}: ${files.join(", ")}`);
  }
  return { file: files[0] ?? DEFAULT_PATH };
}

export async function run(
  argv: string[],
  stdout: CoverageStream,
  stderr: CoverageStream,
  opts: CoverageRunOptions = {},
): Promise<number> {
  try {
    const procEnv = opts.env ?? process.env;
    const cwd = opts.cwd ?? process.cwd();

    // Help and version are answered before anything else is looked at.
    if (argv.some((a) => a === "-h" || a === "--help")) {
      stdout.write(helpText());
      return EXIT_OK;
    }
    if (argv.some((a) => a === "-v" || a === "--version")) {
      stdout.write(`specguard-ts ${version()}\n`);
      return EXIT_OK;
    }
    const parsed = parseArgs(argv);

    const env = readRunnerEnv({ env: procEnv });
    if (env.endpoint === null) throw new UsageError("no endpoint is configured (set SPECGUARD_ENDPOINT)");
    if (env.apiKey === null) throw new UsageError("no API key is configured (set SPECGUARD_API_KEY)");
    const repositoryProblem = repositoryIdProblem(env);
    if (repositoryProblem !== null) throw new UsageError(repositoryProblem);
    if (env.commitSha === null) {
      throw new UsageError("no commit is known — set SPECGUARD_COMMIT_SHA, or run inside a git checkout");
    }

    const text = await readReport(parsed.file, cwd);
    const { body, skipped } = buildCoveragePayload(text, {
      commitSha: env.commitSha,
      ciRunId: env.ciRunId,
      pathRoot: resolveRunRoots(undefined, cwd).pathRoot,
      cwd,
    });
    if (skipped > 0) {
      stderr.write(
        `specguard-coverage: skipped ${skipped} ${skipped === 1 ? "file" : "files"} outside the repository root — not sent\n`,
      );
    }

    const result = await deliverCoverage(
      JSON.stringify(body),
      env,
      opts.fetchImpl === undefined ? {} : { fetchImpl: opts.fetchImpl },
    );

    if (result.outcome === "accepted") {
      stdout.write(acceptedLine(result.stored, Object.keys(body.coverage).length));
      return EXIT_OK;
    }

    if (result.outcome === "network-error") {
      stderr.write(`specguard-coverage: could not deliver the coverage report (${result.detail})\n`);
      return EXIT_MISUSE;
    }

    stderr.write(
      `specguard-coverage: ${failureLine(result.status, result.detail, result.reasons, env.repositoryId !== null, result.reason)}\n`,
    );
    // A 400 `repository_required` is a setup refusal, not a verdict on the
    // report: its one sentence is already on the line above, and it is exit 2.
    if (result.status === CONTENT_REFUSAL_CODE && !isRepositoryRequired(result.status, result.reason)) {
      for (const reason of result.reasons ?? []) stderr.write(`  - ${flatten(reason)}\n`);
      return EXIT_REFUSED;
    }
    return EXIT_MISUSE;
  } catch (err) {
    if (err instanceof UsageError || err instanceof UnusableCoverage) {
      stderr.write(`specguard-coverage: error: ${err.message}\n`);
      return EXIT_MISUSE;
    }
    const what = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    stderr.write(`specguard-coverage: internal error: ${what}\n`);
    return EXIT_MISUSE;
  }
}

async function readReport(given: string, cwd: string): Promise<string> {
  const file = path.resolve(cwd, given);
  try {
    const text = await readFile(file, "utf8");
    return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new UsageError(
        `no such file: ${given} — nyc, c8 (--reporter=json) and Vitest or Jest (coverage.reporter: ["json"]) write ${DEFAULT_PATH}`,
      );
    }
    if (code === "EISDIR") throw new UsageError(`${given} is a directory, not a coverage-final.json`);
    throw new UsageError(`could not read ${given}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/** What the platform said it stored, when it said it in the shape the 202 documents; else just what was sent. */
function acceptedLine(stored: Record<string, unknown> | null, sent: number): string {
  if (stored === null || typeof stored.files !== "number") {
    return `specguard-coverage: delivered coverage for ${plural(sent, "file")}\n`;
  }
  const parts = [
    plural(stored.files, "file"),
    `${stored.lines_covered}/${stored.lines_relevant} lines covered`,
  ];
  if (stored.branches_total !== null && stored.branches_total !== undefined) {
    parts.push(`${stored.branches_covered}/${stored.branches_total} branches covered`);
  }
  const run = stored.test_run_id === null || stored.test_run_id === undefined ? "" : ` for run ${String(stored.test_run_id)}`;
  const repository = typeof stored.repository === "string" ? flatten(stored.repository) : "";
  const to = repository === "" ? "" : ` to ${repository}`;
  return `specguard-coverage: delivered coverage${to}${run}: ${parts.join(", ")}\n`;
}

function flatten(text: string): string {
  const flat = text.replace(/[\s\u0000-\u001f]+/g, " ").trim();
  return flat.length > MAX_MESSAGE_LENGTH ? `${flat.slice(0, MAX_MESSAGE_LENGTH - 1)}…` : flat;
}

/**
 * The delivery-failure line. A 404 is the one status whose shared advice would
 * mislead here: "no ingest endpoint at that URL" is wrong for someone whose
 * endpoint is fine and whose run simply has not been ingested yet — the
 * platform's own message says so and is printed instead.
 */
function failureLine(
  status: number,
  detail: string,
  reasons: string[] | null,
  repositoryIdSent: boolean,
  reason: string | null,
): string {
  // The setup refusal keeps the platform's sentence (it lists the repository
  // names) on the one line; nothing is listed after it.
  if (isRepositoryRequired(status, reason)) return describeHttpFailure(status, detail, reasons, repositoryIdSent, reason);
  if (status === 404) {
    const message = reasons === null || reasons[0] === undefined ? "" : flatten(reasons[0]);
    if (message !== "") return `HTTP 404 — ${message}`;
    return (
      "HTTP 404 — no ingested run matches this coverage report (or no coverage endpoint at that URL) — " +
      `ingest the run first, then check ${repositoryIdSent ? "SPECGUARD_REPOSITORY_ID" : "SPECGUARD_ENDPOINT"}`
    );
  }
  // A refusal's reasons are listed one per line after this line, so they are
  // not repeated on it.
  if (status === CONTENT_REFUSAL_CODE && reasons !== null && reasons.length > 0) {
    return `HTTP ${status} — ${ADVICE[status]}`;
  }
  return describeHttpFailure(status, detail, reasons, repositoryIdSent);
}

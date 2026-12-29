import { mkdir, appendFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import type { Envelope } from "./types.js";
import type { RunnerEnv } from "./env.js";

/** Bodies over this size are gzipped — the Ruby client's threshold. */
export const GZIP_THRESHOLD_BYTES = 256 * 1024;

export interface TransportDeps {
  /** Injectable for tests. Defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /** Injectable for tests. Defaults to a single line on process.stderr. */
  warn?: (message: string) => void;
  /** Injectable for tests. Defaults to fs promises appendFile. */
  appendFileImpl?: (path: string, data: string) => Promise<void>;
}

export interface DeliveryResult {
  delivered: boolean;
  /**
   * "sent" | "fell-back" | "lost" | "skipped" | "no-commit"
   *
   * "lost" — the endpoint refused the run AND the replay queue could not be
   * written either: the run's telemetry is gone. It is distinct from
   * "fell-back", which now means exactly one thing — the queue write
   * succeeded.
   */
  outcome: "sent" | "fell-back" | "lost" | "skipped" | "no-commit";
}

function defaultWarn(message: string): void {
  process.stderr.write(`${message}\n`);
}

async function appendFileDefault(path: string, data: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, data);
}

function oneLine(text: string): string {
  const flattened = text.replace(/\s+/g, " ").trim();
  return flattened.length > 300 ? `${flattened.slice(0, 300)}…` : flattened;
}

/**
 * The refusal body's per-spec reasons, on exactly the Ruby Transport's
 * `refusal_reasons` predicates (`lib/specguard/client/transport.rb`):
 *
 *   - the body must be a JSON **object** — a scalar or an array says nothing
 *     this tool can name;
 *   - `details` must be a NON-EMPTY array of ALL strings — the platform sends
 *     one error per offending spec (`render_bad_request` puts every one of
 *     them on the wire), and a partial list would under-report;
 *   - otherwise a `message` string stands alone as the one fallback;
 *   - anything unreadable degrades silently to `null` — today's raw-text
 *     `detail` is served unchanged, never a new failure mode.
 *
 * The guard sits at the read rather than the call, for the reason the Ruby
 * method gives: a body that will not parse is not a delivery failure — the
 * delivery plainly succeeded and was refused — and relabelling a 400 as an
 * exception would tell the operator something untrue. It covers the empty
 * body, the HTML a proxy answers a 413 with, a JSON scalar, and anything else
 * a non-SpecGuard peer might put on the wire.
 *
 * Callers hand in the body string they ALREADY read for the `detail` line:
 * `res.text()` can only be consumed once, so the parse and the one-line
 * rendering must share one read.
 */
export function refusalReasons(bodyText: string): string[] | null {
  let body: unknown;
  try {
    body = JSON.parse(bodyText);
  } catch {
    return null;
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  const details = record.details;
  if (Array.isArray(details) && details.length > 0 && details.every((d) => typeof d === "string")) {
    return details as string[];
  }
  const message = record.message;
  return typeof message === "string" ? [message] : null;
}

/**
 * The refusal body's machine-readable `reason` code (`reason: "repository_required"`),
 * flattened to one line — or `null`. Same degrade-never-throw guard as
 * `refusalReasons`: the body must parse as a JSON **object** and `reason` must
 * be a non-empty string; an unparseable body, a scalar, an array, a missing or
 * non-string `reason` all answer `null`, which leaves the old behaviour in
 * force. Callers hand in the body string they already read (one `res.text()`).
 */
export function refusalReason(bodyText: string): string | null {
  let body: unknown;
  try {
    body = JSON.parse(bodyText);
  } catch {
    return null;
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) return null;
  const reason = (body as Record<string, unknown>).reason;
  if (typeof reason !== "string") return null;
  const flat = oneLine(reason);
  return flat === "" ? null : flat;
}

/**
 * The one `reason` code that turns a 400 from a verdict on the payload into a
 * setup refusal: an agent key covering several repositories, with none named.
 */
export const REPOSITORY_REQUIRED_REASON = "repository_required";

/** The 400 advice for `REPOSITORY_REQUIRED_REASON` — the payload was never judged. */
export const REPOSITORY_REQUIRED_ADVICE =
  "this agent key reaches several repositories — set SPECGUARD_REPOSITORY_ID to one of them";

/**
 * `true` when this failure is the platform's "name a repository" setup refusal
 * (HTTP 400 with `reason: "repository_required"`) rather than a verdict on the
 * payload. Shared by `describeHttpFailure` and both CLIs so the test cannot drift.
 */
export function isRepositoryRequired(status: number, reason: string | null | undefined): boolean {
  return status === 400 && reason === REPOSITORY_REQUIRED_REASON;
}

/**
 * What an HTTP status MEANS to the person reading the line — ported verbatim
 * from the Ruby transport's `ADVICE` (`lib/specguard/client/transport.rb`),
 * entries and values included. A status with no entry (500, and every other
 * code) carries no advice clause; inventing one is a separate decision.
 */
export const ADVICE: Readonly<Record<number, string>> = {
  400: "the endpoint rejected the payload",
  401: "the API key was not accepted",
  403: "this API key may not write to that repository",
  404: "no ingest endpoint at that URL — check SPECGUARD_ENDPOINT",
  413: "the payload was too large for the endpoint",
  429: "rate limited by the endpoint",
};

/**
 * The 404 advice when a repository id was sent (`SPECGUARD_REPOSITORY_ID`):
 * the path then names a repository, so "no endpoint at that URL" would point
 * the reader at the wrong setting. Same sentence as the Ruby client's.
 */
export const REPOSITORY_404_ADVICE =
  "no repository with that id is available to this API key — check SPECGUARD_REPOSITORY_ID";

/** A bare handle (numeric id or simple token): no dots, `/`, `?` or `#`. */
const REPOSITORY_ID_PATTERN = /^[0-9A-Za-z_-]+$/;

/** One `owner/name` segment: letters, digits, `-`, `_`, `.`. */
const REPOSITORY_NAME_SEGMENT_PATTERN = /^[0-9A-Za-z_.-]+$/;

/**
 * `true` when `id` is usable as the repository path segment: either a bare
 * handle (numeric id) or `owner/name` — exactly one `/`, each segment
 * non-empty, `.` and `..` refused as segments. `ingestUrl` / `coverageUrl`
 * send the `/` URL-encoded (`%2F`), so it stays one path segment.
 */
export function isValidRepositoryId(id: string): boolean {
  if (REPOSITORY_ID_PATTERN.test(id)) return true;
  const parts = id.split("/");
  if (parts.length !== 2) return false;
  return parts.every((part) => part !== "." && part !== ".." && REPOSITORY_NAME_SEGMENT_PATTERN.test(part));
}

/**
 * The one-line reason an unusable `SPECGUARD_REPOSITORY_ID` is refused, or
 * `null` when the env carries none (unset, or a usable id). Shared by
 * `deliver`, `deliverRawLine` and `specguard-ingest` so the sentence cannot
 * drift between them.
 */
export function repositoryIdProblem(env: Pick<RunnerEnv, "repositoryId">): string | null {
  const id = env.repositoryId ?? null;
  if (id === null || isValidRepositoryId(id)) return null;
  return `SPECGUARD_REPOSITORY_ID must be a numeric repository id or owner/name, using only letters, digits, "-", "_" and "." (got ${JSON.stringify(oneLine(id))})`;
}

/**
 * THE ingest URL — the single builder `deliver` and `deliverRawLine` both
 * use, so the two sites cannot drift. No repository id: `<endpoint>/api/v1/ingest`
 * (an `sgk_` key). With one: `<endpoint>/api/v1/repositories/<id>/ingest`
 * (the path that names a repository for an `sga_` agent key reaching several;
 * an `owner/name` id goes out URL-encoded). Returns `null` for an
 * invalid id — nothing may be built from it; callers check
 * `repositoryIdProblem` first to say why.
 */
export function ingestUrl(env: Pick<RunnerEnv, "endpoint" | "repositoryId">): string | null {
  const base = (env.endpoint ?? "").replace(/\/+$/, "");
  const id = env.repositoryId ?? null;
  if (id === null) return `${base}/api/v1/ingest`;
  if (!isValidRepositoryId(id)) return null;
  return `${base}/api/v1/repositories/${encodeURIComponent(id)}/ingest`;
}

/**
 * THE coverage URL — `ingestUrl`'s sibling for `specguard-coverage`. No
 * repository id: `<endpoint>/api/v1/coverage` (an `sgk_` key). With one:
 * `<endpoint>/api/v1/repositories/<id>/coverage` (the path that names a
 * repository for an `sga_` agent key; `owner/name` goes out URL-encoded). `null` for an invalid id, exactly as `ingestUrl`.
 */
export function coverageUrl(env: Pick<RunnerEnv, "endpoint" | "repositoryId">): string | null {
  const base = (env.endpoint ?? "").replace(/\/+$/, "");
  const id = env.repositoryId ?? null;
  if (id === null) return `${base}/api/v1/coverage`;
  if (!isValidRepositoryId(id)) return null;
  return `${base}/api/v1/repositories/${encodeURIComponent(id)}/coverage`;
}

/**
 * Compose the delivery-failure diagnostic: `HTTP <status>` · advice · detail,
 * absent clauses dropped (Ruby's `[...].compact.join(" — ")`).
 *
 * When the status has an ADVICE entry, the raw `detail` is kept ONLY if the
 * body parsed as a SpecGuard refusal (`reasons` non-null — the caller's
 * `refusalReasons(body)`). That is the Ruby reference's own behaviour: its
 * third clause is the JSON-only `rendered_reasons`, so a body it cannot
 * understand (a proxy's HTML 404, a bare string) is dropped rather than
 * printed. A status with no advice composes exactly as before, body and all.
 *
 * One-reason refusals render that reason itself rather than the JSON around it.
 *
 * `repositoryIdSent` (optional, default false) says the request carried a
 * `SPECGUARD_REPOSITORY_ID`; only the 404 advice changes with it.
 *
 * `reasons` is passed in rather than re-derived from `detail`: `detail` is
 * already flattened and capped at 300 chars, and a truncated JSON body no
 * longer parses.
 *
 * `reason` (optional, default null) is the body's machine-readable code
 * (`refusalReason`). A 400 carrying `repository_required` is a SETUP refusal,
 * not a verdict on the payload, so it takes the `SPECGUARD_REPOSITORY_ID`
 * advice instead of `ADVICE[400]`; the platform's own sentence (which lists
 * the repository names) stays as the detail clause. Every other reason, and
 * null, composes exactly as before.
 */
export function describeHttpFailure(
  status: number,
  detail: string,
  reasons: string[] | null,
  repositoryIdSent = false,
  reason: string | null = null,
): string {
  const advice = isRepositoryRequired(status, reason)
    ? REPOSITORY_REQUIRED_ADVICE
    : status === 404 && repositoryIdSent
      ? REPOSITORY_404_ADVICE
      : ADVICE[status];
  let detailClause = detail;
  if (advice !== undefined) {
    if (reasons === null) detailClause = "";
    // A refusal that names ONE reason is the platform's own sentence — the
    // Ruby reference renders that sentence, not the JSON envelope around it
    // (`HTTP 401 — the API key was not accepted — A valid Bearer API key is
    // required.`). A multi-spec refusal keeps the flattened, capped body: its
    // whole list rides the `--json` document's `reasons`, not this line.
    else if (reasons.length === 1) detailClause = oneLine(reasons[0] as string);
  }
  return [`HTTP ${status}`, advice, detailClause].filter((c) => c !== undefined && c !== "").join(" — ");
}

/**
 * Deliver one envelope to `ingestUrl(env)` — `<endpoint>/api/v1/ingest`, or
 * `<endpoint>/api/v1/repositories/<id>/ingest` when `SPECGUARD_REPOSITORY_ID` is set.
 *
 * NEVER THROWS. This is the roadmap's hardest constraint and it outranks
 * every other goal: telemetry may be lost, a test run may not be. Node's
 * `fetch` resolves a 401 or a 500 as an ordinary Response — nothing is
 * thrown — so `res.ok` is checked explicitly rather than left to a `catch`,
 * and a wrong API key would otherwise vanish in complete silence.
 *
 * No retries. The whole delivery is bounded by the timeout.
 */
export async function deliver(
  envelope: Envelope,
  env: RunnerEnv,
  deps: TransportDeps = {},
): Promise<DeliveryResult> {
  const warn = deps.warn ?? defaultWarn;
  const append = deps.appendFileImpl ?? appendFileDefault;

  const json = JSON.stringify(envelope);

  // The API key is the switch: with no key (or no endpoint) nothing is sent
  // anywhere and the run is written to the LOCAL SINK — the local development
  // record, not the replay queue. A keyless run (local dev, a fork PR with no
  // secret) is a laptop run, not a failed delivery, and writing it to the
  // replay queue would promise recoverability the queue cannot keep: nothing
  // on the line says which sink it was destined for, so once the two meanings
  // share a file they can never be separated again.
  if (env.apiKey === null || env.endpoint === null) {
    try {
      await append(env.localOutputPath, `${json}\n`);
    } catch (err) {
      warn(
        `SpecGuard: could not write telemetry to ${env.localOutputPath} (${errorMessage(err)}). The test run is unaffected.`,
      );
    }
    return { delivered: false, outcome: "skipped" };
  }

  // An unusable repository id is refused BEFORE anything reaches fetch — and
  // without throwing: the run falls back to the replay queue like any other
  // undeliverable run.
  const url = ingestUrl(env);
  if (url === null) {
    return fallBackToQueue(
      `SpecGuard: could not deliver test telemetry (${repositoryIdProblem(env)})`,
      append,
      warn,
      env,
      json,
    );
  }
  const fetchImpl = deps.fetchImpl ?? fetch;

  try {
    const res = await postJson(json, url, env, fetchImpl);

    // fetch does NOT throw on a 401 or a 500 — this explicit check is the
    // load-bearing line; without it a refused delivery disappears silently.
    if (!res.ok) {
      let detail = "";
      let reasons: string[] | null = null;
      let reason: string | null = null;
      try {
        const body = await res.text();
        detail = oneLine(body);
        reasons = refusalReasons(body);
        reason = refusalReason(body);
      } catch {
        detail = "";
      }
      return fallBackToQueue(
        `SpecGuard: could not deliver test telemetry (${describeHttpFailure(res.status, detail, reasons, env.repositoryId != null, reason)})`,
        append,
        warn,
        env,
        json,
      );
    }

    // Drain the body so the socket is released cleanly.
    try {
      await res.arrayBuffer();
    } catch {
      // A body that cannot be drained after a 2xx is not a delivery failure.
    }
    return { delivered: true, outcome: "sent" };
  } catch (err) {
    return fallBackToQueue(
      `SpecGuard: could not deliver test telemetry (${errorMessage(err)})`,
      append,
      warn,
      env,
      json,
    );
  }
}

/**
 * The sink half of a refused delivery, composed from the write's OWN answer —
 * report, not promise (the Ruby Transport's shape, SPGD-1413's
 * `#append`/`#fall_back`). Before SPGD-1418 the refusal line promised
 * `Falling back to <path>; the test run is unaffected.` BEFORE the write ran,
 * so a queue that could not be written either printed that false promise and
 * a second, equally false "unaffected" — and `deliver` returned
 * `outcome: "fell-back"` for a run that went nowhere.
 *
 * The delivery status clause (`HTTP 401`, the fetch error) is settled by the
 * caller and stays the first fact on the wire — the order of reasoning does
 * not move; only the sink clause now waits for the write it describes:
 *
 *   - the queue write succeeded → the historical one-line shape, byte for
 *     byte: `<status clause>. Falling back to <path>; the test run is
 *     unaffected.` — outcome `"fell-back"`.
 *   - the queue write failed too → the status clause alone (no promise), then
 *     a second line that names the queue path and states the loss:
 *     `SpecGuard: could not write telemetry to <path> (<error>), so this
 *     run's telemetry was lost.` — outcome `"lost"`.
 *
 * Still never throws: the write's rejection is the return value's input, not
 * an escape.
 */
async function fallBackToQueue(
  statusClause: string,
  append: (path: string, data: string) => Promise<void>,
  warn: (message: string) => void,
  env: RunnerEnv,
  json: string,
): Promise<DeliveryResult> {
  // `append` is public injectable API (TransportDeps.appendFileImpl) and its
  // rejection value is outside this package's control, so the failure is
  // carried as presence — a wrapper object or null — never as a sentinel
  // value. A `writeError: unknown = null` discriminator conflates "no error"
  // with "the error WAS null": `append` rejecting with `null` would leave the
  // sentinel standing, print the promise line for a write that never happened
  // and return "fell-back" — the exact lie this function exists to remove.
  // Do not simplify the wrapper away.
  let writeFailure: { error: unknown } | null = null;
  try {
    await append(env.outputPath, `${json}\n`);
  } catch (err) {
    writeFailure = { error: err };
  }
  if (writeFailure !== null) {
    warn(`${statusClause}.`);
    warn(
      `SpecGuard: could not write telemetry to ${env.outputPath} (${errorMessage(writeFailure.error)}), so this run's telemetry was lost.`,
    );
    return { delivered: false, outcome: "lost" };
  }
  warn(`${statusClause}. Falling back to ${env.outputPath}; the test run is unaffected.`);
  return { delivered: false, outcome: "fell-back" };
}

/**
 * The one request this package makes, built once: URL join, gzip threshold,
 * Authorization, Content-Type, User-Agent, and the bounded timeout. `deliver`
 * and the replay bin's raw seam both go through here so the two paths cannot
 * drift — a replay must reach the endpoint exactly as the reporter's own
 * delivery would have.
 */
async function postJson(
  json: string,
  url: string,
  env: RunnerEnv,
  fetchImpl: typeof fetch,
): Promise<Response> {
  const byteLength = Buffer.byteLength(json, "utf8");
  const gzip = byteLength > GZIP_THRESHOLD_BYTES;
  const body =
    gzip ? gzipSync(Buffer.from(json, "utf8")) : Buffer.from(json, "utf8");

  return fetchImpl(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.apiKey}`,
      "Content-Type": "application/json",
      ...(gzip ? { "Content-Encoding": "gzip" } : {}),
      "User-Agent": userAgent(),
    },
    body,
    signal: AbortSignal.timeout(env.timeoutMs),
  });
}

export interface RawDeliveryDeps {
  /** Injectable for tests. Defaults to global fetch. */
  fetchImpl?: typeof fetch;
}

export type RawDeliveryResult =
  /**
   * A 2xx. `testRunId` is the 202 body's run id when one was readable;
   * `repository` is the `owner/name` the run was stored on (the 202's
   * `repository`), flattened to one line, `null` when the body carried none.
   */
  | { outcome: "accepted"; status: number; testRunId: string | null; repository: string | null }
  /**
   * fetch resolved a non-2xx — the endpoint answered without storing.
   * `reasons` is the refusal body's per-spec `details` array (or the
   * `message` fallback), whole and uncapped — the structured half of what
   * the truncated `detail` line flattens; `null` when the body said nothing
   * readable. Beside `detail`, never instead of it. `reason` is the body's
   * machine-readable `reason` code (e.g. `"repository_required"`), `null` when
   * the body carried none.
   */
  | { outcome: "http-error"; status: number; detail: string; reasons: string[] | null; reason: string | null }
  /** The request never got an answer — refused connection, DNS, timeout. */
  | { outcome: "network-error"; detail: string };

/**
 * Deliver ONE saved line's exact bytes to `ingestUrl(env)` —
 * `<endpoint>/api/v1/ingest`, or `<endpoint>/api/v1/repositories/<id>/ingest`
 * when `SPECGUARD_REPOSITORY_ID` is set — the raw-body seam the
 * `specguard-ingest` replay bin rides.
 *
 * Unlike `deliver`, this never writes a fallback file: the line is already
 * on disk, and a replay that re-appended it on failure would duplicate it
 * in the queue. Callers own both the file and the reporting.
 *
 * `line` is the saved line's own text, and it is posted as-is — never
 * parsed-then-re-stringified. Node's `JSON.parse` accepts what the protocol
 * rejects (a lone `\ud800` escape parses, then silently repairs to U+FFFD on
 * re-encode), so nothing between the file and the wire may go through a
 * value round-trip that could rewrite it; a valid-UTF-8 line re-encodes to
 * its own bytes, which is what makes the string seam safe. `env` should
 * carry a non-null `endpoint` and `apiKey` — callers check before invoking.
 */
export async function deliverRawLine(
  line: string,
  env: RunnerEnv,
  deps: RawDeliveryDeps = {},
): Promise<RawDeliveryResult> {
  const raw = await postRaw(line, ingestUrl(env), env, deps);
  if (raw.outcome !== "accepted") return raw;
  return {
    outcome: "accepted",
    status: raw.status,
    testRunId: testRunIdOf(raw.bodyText),
    repository: repositoryOf(raw.bodyText),
  };
}

export type CoverageDeliveryResult =
  /** A 2xx. `stored` is the 202 body's parsed JSON object when it was one, else `null`. */
  | { outcome: "accepted"; status: number; stored: Record<string, unknown> | null }
  | Extract<RawDeliveryResult, { outcome: "http-error" | "network-error" }>;

/**
 * Deliver ONE coverage report body to `coverageUrl(env)` — the same request
 * `deliverRawLine` makes (headers, gzip threshold, timeout), at the coverage
 * route. Never throws, never writes a fallback file: the report is forwarded
 * from a file the caller still holds.
 */
export async function deliverCoverage(
  json: string,
  env: RunnerEnv,
  deps: RawDeliveryDeps = {},
): Promise<CoverageDeliveryResult> {
  const raw = await postRaw(json, coverageUrl(env), env, deps);
  if (raw.outcome !== "accepted") return raw;
  return { outcome: "accepted", status: raw.status, stored: parsedObject(raw.bodyText) };
}

type PostedRaw =
  | { outcome: "accepted"; status: number; bodyText: string }
  | Extract<RawDeliveryResult, { outcome: "http-error" | "network-error" }>;

/**
 * The one raw-body POST both `deliverRawLine` and `deliverCoverage` ride, so
 * the two routes cannot drift. `url` is the caller's builder answer: `null`
 * means the repository id was unusable.
 */
async function postRaw(
  text: string,
  url: string | null,
  env: RunnerEnv,
  deps: RawDeliveryDeps,
): Promise<PostedRaw> {
  if (env.endpoint === null || env.apiKey === null) {
    // Callers check before invoking; this guard keeps the never-throw
    // contract honest for a direct call rather than building a "Bearer null"
    // request against an "undefined" URL.
    return { outcome: "network-error", detail: "no endpoint or API key configured" };
  }
  if (url === null) {
    return { outcome: "network-error", detail: repositoryIdProblem(env) ?? "invalid repository id" };
  }

  try {
    const res = await postJson(text, url, env, deps.fetchImpl ?? fetch);

    if (res.ok) {
      return { outcome: "accepted", status: res.status, bodyText: await readBodyText(res) };
    }

    // ONE read of the body: `res.text()` can only be consumed once, so the
    // flattened `detail` line and the `reasons` parse share the same string.
    // A body that will not read or parse degrades — `detail` flattens to ""
    // and `reasons` stays null — never a throw; the never-fail contract
    // outranks the decoration.
    let detail = "";
    let reasons: string[] | null = null;
    let reason: string | null = null;
    try {
      const body = await res.text();
      detail = oneLine(body);
      reasons = refusalReasons(body);
      reason = refusalReason(body);
    } catch {
      detail = "";
    }
    return { outcome: "http-error", status: res.status, detail, reasons, reason };
  } catch (err) {
    return { outcome: "network-error", detail: errorMessage(err) };
  }
}

async function readBodyText(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return "";
  }
}

function parsedObject(bodyText: string): Record<string, unknown> | null {
  try {
    const body: unknown = JSON.parse(bodyText);
    if (body !== null && typeof body === "object" && !Array.isArray(body)) {
      return body as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

/** The 202 body's `test_run_id`, or null when the body said nothing usable. */
function testRunIdOf(bodyText: string): string | null {
  const id = parsedObject(bodyText)?.test_run_id;
  return typeof id === "string" && id !== "" ? id : null;
}

/** The 202 body's `repository` (`owner/name`), flattened to one line; null when absent, non-string or empty. */
function repositoryOf(bodyText: string): string | null {
  const repository = parsedObject(bodyText)?.repository;
  if (typeof repository !== "string") return null;
  const flat = oneLine(repository);
  return flat === "" ? null : flat;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return oneLine(err.message);
  return oneLine(String(err));
}

function userAgent(): string {
  return `specguard-ts/${version()}`;
}

let cachedVersion: string | null = null;
export function version(): string {
  if (cachedVersion !== null) return cachedVersion;
  cachedVersion = readPackageVersion();
  return cachedVersion;
}

/**
 * Walk UP from this module to the package root and read the first
 * package.json that names this package.
 *
 * The original read was a fixed `"../package.json"`, which resolves against
 * the module's OWN directory — `<pkg>/dist/core` in every layout that ships —
 * so `../package.json` named `<pkg>/dist/package.json`, which does not exist.
 * The lookup therefore answered the `"0.0.0"` fallback in every built layout
 * (the dist build, an npm install, and the test build alike): the User-Agent
 * test only pinned `/^specguard-ts\//`, so nothing ever caught it, and every
 * delivery advertised `specguard-ts/0.0.0`. Walking up (bounded, and
 * name-checked — an ancestor monorepo or vendoring application's
 * package.json must never be mistaken for this package's) finds the true
 * manifest in every layout; a tree without one still answers `"0.0.0"`.
 * Still exactly one read, still createRequire — this package is ESM — and
 * still cached by `version()` above.
 */
function readPackageVersion(): string {
  const require = createRequire(import.meta.url);
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 6; depth += 1) {
    try {
      const pkg = require(join(dir, "package.json")) as
        | { name?: unknown; version?: unknown }
        | undefined;
      if (pkg !== undefined && pkg.name === "@yatfa/specguard" && typeof pkg.version === "string") {
        return pkg.version;
      }
    } catch {
      // No manifest at this level — keep walking toward the root.
    }
    const parent = dirname(dir);
    if (parent === dir) break; // the filesystem root
    dir = parent;
  }
  return "0.0.0";
}

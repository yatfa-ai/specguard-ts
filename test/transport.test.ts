import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { coverageUrl, deliver, deliverCoverage, deliverRawLine, describeHttpFailure, GZIP_THRESHOLD_BYTES, ingestUrl, refusalReason, refusalReasons, repositoryIdProblem, version } from "../src/core/transport.js";
import type { RunnerEnv } from "../src/core/env.js";
import type { Envelope } from "../src/core/types.js";
import type { SpecRow } from "../src/core/types.js";

function envelope(): Envelope {
  const row: SpecRow = {
    file_path: "test/alpha.test.js",
    line_number: 3,
    status: "unannotated",
    intent: null,
    name: "works",
    duration: 0.08,
    id: "id-1",
    outcome: "passed",
  };
  return {
    commit_sha: "abc123",
    branch: "main",
    ci_run_id: "17",
    shard_id: "0",
    duration_seconds: 1.5,
    specs: [row],
  };
}

function env(overrides: Partial<RunnerEnv> = {}): RunnerEnv {
  return {
    commitSha: "abc123",
    branch: "main",
    ciRunId: "17",
    shardId: "0",
    endpoint: "http://127.0.0.1:1", // connection-refused port by default
    apiKey: "sgk_test",
    repositoryId: null,
    timeoutMs: 500,
    outputPath: "/tmp/specguard-ts-test-replay-queue.jsonl",
    localOutputPath: "/tmp/specguard-ts-test-local-sink.jsonl",
    ...overrides,
  };
}

interface Sink {
  writes: string[];
  warn: (msg: string) => void;
  warnings: string[];
  appendFile: (path: string, data: string) => Promise<void>;
}

function sink(): Sink {
  const s: Sink = {
    writes: [],
    warnings: [],
    warn: (msg) => s.warnings.push(msg),
    appendFile: async (path, data) => {
      s.writes.push(`${path}::${data}`);
    },
  };
  return s;
}

async function startServer(
  handler: http.RequestListener,
): Promise<{ server: http.Server; url: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return {
    server,
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve(undefined));
        server.closeAllConnections();
      }),
  };
}

test("never-fail: an unreachable host resolves, warns once, falls back — never throws", async () => {
  const s = sink();
  const result = await deliver(envelope(), env(), {
    warn: s.warn,
    appendFileImpl: s.appendFile,
  });
  assert.equal(result.delivered, false);
  assert.equal(result.outcome, "fell-back");
  assert.equal(s.warnings.length, 1);
  assert.match(s.warnings[0] ?? "", /SpecGuard: could not deliver test telemetry/);
  assert.equal(s.writes.length, 1);
  assert.match(s.writes[0] ?? "", /commit_sha/);
});

test("never-fail: a timeout resolves, warns once, falls back — never throws", async () => {
  const srv = await startServer(() => {
    // Accept the connection, never respond.
  });
  try {
    const s = sink();
    const result = await deliver(envelope(), env({ endpoint: srv.url, timeoutMs: 200 }), {
      warn: s.warn,
      appendFileImpl: s.appendFile,
    });
    assert.equal(result.delivered, false);
    assert.equal(result.outcome, "fell-back");
    assert.ok((s.warnings[0] ?? "").includes("timeout"), s.warnings[0]);
  } finally {
    await srv.close();
  }
});

test("never-fail: a 401 resolves (fetch does NOT throw), warns, falls back — never throws", async () => {
  const srv = await startServer((req, res) => {
    res.statusCode = 401;
    res.end("unauthorized");
  });
  try {
    const s = sink();
    const result = await deliver(envelope(), env({ endpoint: srv.url }), {
      warn: s.warn,
      appendFileImpl: s.appendFile,
    });
    assert.equal(result.delivered, false);
    assert.equal(result.outcome, "fell-back");
    assert.match(s.warnings[0] ?? "", /HTTP 401/);
  } finally {
    await srv.close();
  }
});

test("never-fail: a 500 resolves (fetch does NOT throw), warns, falls back — never throws", async () => {
  const srv = await startServer((req, res) => {
    res.statusCode = 500;
    res.end("internal server error");
  });
  try {
    const s = sink();
    const result = await deliver(envelope(), env({ endpoint: srv.url }), {
      warn: s.warn,
      appendFileImpl: s.appendFile,
    });
    assert.equal(result.delivered, false);
    assert.equal(result.outcome, "fell-back");
    assert.match(s.warnings[0] ?? "", /HTTP 500/);
  } finally {
    await srv.close();
  }
});

test("a 202 is delivered: no warning, no fallback write", async () => {
  let seen: { status: number; auth: string | undefined; body: string } | undefined;
  const srv = await startServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += String(chunk)));
    req.on("end", () => {
      seen = { status: req.statusCode ?? 0, auth: req.headers.authorization, body };
      res.statusCode = 202;
      res.end('{"test_run_id":"41f2c9b8"}');
    });
  });
  try {
    const s = sink();
    const result = await deliver(envelope(), env({ endpoint: srv.url }), {
      warn: s.warn,
      appendFileImpl: s.appendFile,
    });
    assert.deepEqual(result, { delivered: true, outcome: "sent" });
    assert.equal(s.warnings.length, 0);
    assert.equal(s.writes.length, 0);
    assert.ok(seen !== undefined);
    assert.equal(seen.auth, "Bearer sgk_test");
    assert.ok(seen.body.includes('"ci_run_id":"17"'));
  } finally {
    await srv.close();
  }
});


test("the request carries User-Agent specguard-ts/<version>", async () => {
  let ua: string | undefined;
  const srv = await startServer((req, res) => {
    ua = req.headers["user-agent"];
    res.statusCode = 202;
    res.end("{}");
  });
  try {
    await deliver(envelope(), env({ endpoint: srv.url }), { warn: () => {}, appendFileImpl: async () => {} });
    assert.equal(ua, `specguard-ts/${version()}`);
  } finally {
    await srv.close();
  }
});

test("a body over the 256 KiB threshold is sent gzipped", async () => {
  let encoding: string | undefined;
  let bytes = 0;
  const srv = await startServer((req, res) => {
    encoding = req.headers["content-encoding"];
    req.on("data", (chunk) => (bytes += chunk.length));
    req.on("end", () => {
      res.statusCode = 202;
      res.end("{}");
    });
  });
  try {
    const big = envelope();
    // ~300 KiB of names: comfortably past GZIP_THRESHOLD_BYTES.
    const filler = "x".repeat(300);
    big.specs = Array.from({ length: Math.ceil((GZIP_THRESHOLD_BYTES + 4096) / 340) }, (_, i) => ({
      ...big.specs[0]!,
      name: `test ${i} ${filler}`,
      id: `id-${i}`,
    }));
    const result = await deliver(big, env({ endpoint: srv.url }), {
      warn: () => {},
      appendFileImpl: async () => {},
    });
    assert.equal(result.delivered, true);
    assert.equal(encoding, "gzip");
    // Gzipped length must be far below the raw JSON length.
    assert.ok(bytes < GZIP_THRESHOLD_BYTES, `sent ${bytes} bytes uncompressed?`);
  } finally {
    await srv.close();
  }
});

test("no API key: nothing is sent anywhere, the run goes to the LOCAL sink, silently", async () => {
  const s = sink();
  const result = await deliver(envelope(), env({ apiKey: null }), {
    warn: s.warn,
    appendFileImpl: s.appendFile,
  });
  assert.deepEqual(result, { delivered: false, outcome: "skipped" });
  assert.equal(s.warnings.length, 0);
  assert.equal(s.writes.length, 1);
  // The keyless run is a laptop run, not a failed delivery: it lands in the
  // local development record, and the replay queue is NOT touched.
  assert.match(s.writes[0] ?? "", /^\/tmp\/specguard-ts-test-local-sink\.jsonl::/);
  assert.match(s.writes[0] ?? "", /commit_sha/);
});

// --- SPGD-1446: the keyless failure arm is documented ------------------------
//
// The keyless write has a failure arm: when the local record cannot be
// written, `deliver` prints ONE stderr line naming the configured path and the
// underlying error, and the run is unaffected — the outcome stays "skipped"
// and the replay queue is never touched. The README documented the success
// arm only. The seal below is extraction-based (the d045e53 template): it
// EXTRACTS the emitted line and asserts the README carries it verbatim, so it
// fails against any README that does not document this arm — no expectation
// assembled only from tokens the README already contained can pass vacuously.
// The driver is `new Error("closed stream")` deliberately: its message
// carries no path, so the path in the emitted line can only be the configured
// `localOutputPath`.

test("SPGD-1446: the keyless write-failure line is documented in the README", async () => {
  const s = sink();
  const result = await deliver(
    envelope(),
    env({ apiKey: null, localOutputPath: "log/test_results.local.jsonl" }),
    {
      warn: s.warn,
      appendFileImpl: async () => {
        throw new Error("closed stream");
      },
    },
  );
  // The failure arm changes nothing about the delivery result: the outcome is
  // still "skipped", and the replay queue is never touched.
  assert.deepEqual(result, { delivered: false, outcome: "skipped" });
  assert.equal(s.writes.length, 0);
  // Exactly one warning — the failure line itself, no more.
  assert.equal(s.warnings.length, 1);
  // THE SEAL: extract the emitted line and assert the README carries it
  // verbatim. Whitespace is collapsed on both sides because the README wraps
  // its sample blocks; everything else must match byte for byte.
  const emitted = s.warnings[0] ?? "";
  const readme = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "..", "..", "README.md"),
    "utf8",
  );
  const flat = (text: string): string => text.replace(/\s+/g, " ").trim();
  assert.ok(
    flat(readme).includes(flat(emitted)),
    `README.md must document the keyless failure line verbatim; emitted:\n${emitted}`,
  );
});

test("the two sinks are separate files: a refused delivery lands in the replay queue ONLY", async () => {
  // The pin behind the split: keyless runs and failed deliveries must never
  // share a file, because nothing on a written line says which sink it was
  // destined for and a mixed file can never be separated after the fact.
  const srv = await startServer((req, res) => {
    res.statusCode = 401;
    res.end("unauthorized");
  });
  try {
    const s = sink();
    const result = await deliver(envelope(), env({ endpoint: srv.url }), {
      warn: s.warn,
      appendFileImpl: s.appendFile,
    });
    assert.equal(result.outcome, "fell-back");
    assert.equal(s.writes.length, 1);
    assert.match(s.writes[0] ?? "", /^\/tmp\/specguard-ts-test-replay-queue\.jsonl::/,
      "a failed delivery is replay-queue material, never local-sink material");
  } finally {
    await srv.close();
  }
});

test("a fallback write that itself fails only warns — never throws", async () => {
  const s = sink();
  const result = await deliver(envelope(), env(), {
    warn: s.warn,
    appendFileImpl: async () => {
      throw new Error("disk full");
    },
  });
  assert.equal(result.delivered, false);
  assert.equal(s.warnings.length, 2); // delivery failure + write failure
  assert.match(s.warnings[1] ?? "", /could not write telemetry/);
});

// --- SPGD-1418: the double-failure arm must speak ----------------------------
//
// The test above drives this very arm and stayed green through the defect:
// every clause it pins (`SpecGuard:`, the warning count, `could not write
// telemetry`) is true on both the broken and the fixed code, because the
// defect was not a missing line — it was a LYING line ("The test run is
// unaffected.", printed twice) plus a false promise ("Falling back to <path>")
// and a false outcome ("fell-back") for a run that went nowhere. The pins
// below therefore assert on bytes that DIFFER: the absence of "unaffected"
// anywhere in the output, and the presence of the loss statement and the
// queue path. They exist on both transport arms because the fix restructured
// both call sites; reverting either one alone must fail its own pin.

test("SPGD-1418: a refused delivery whose replay write also fails names the loss — the output never claims the run is unaffected", async () => {
  const srv = await startServer((req, res) => {
    res.statusCode = 401;
    res.end("unauthorized");
  });
  try {
    const s = sink();
    const result = await deliver(envelope(), env({ endpoint: srv.url }), {
      warn: s.warn,
      appendFileImpl: async () => {
        throw new Error("EEXIST: file already exists, mkdir '/tmp/p2/blocker'");
      },
    });
    // The outcome must not report a fall-back that did not happen.
    assert.equal(result.delivered, false);
    assert.equal(result.outcome, "lost");
    // THE LOAD-BEARING ASSERTIONS — both false on the unfixed code:
    assert.ok(
      !s.warnings.join("\n").includes("unaffected"),
      `the double-failure output must not claim the run is unaffected:\n${s.warnings.join("\n")}`,
    );
    assert.match(s.warnings.join("\n"), /telemetry was lost/);
    // The queue path that was NOT written is named, and the actionable status
    // clause survives.
    assert.match(s.warnings.join("\n"), /specguard-ts-test-replay-queue\.jsonl/);
    assert.match(s.warnings.join("\n"), /HTTP 401/);
    // Shape (descriptive, not load-bearing — true before and after): the
    // status clause alone, then the loss line.
    assert.equal(s.warnings.length, 2);
    assert.match(s.warnings[0] ?? "", /HTTP 401/);
    assert.doesNotMatch(s.warnings[0] ?? "", /Falling back/);
    assert.match(s.warnings[1] ?? "", /telemetry was lost/);
    // And nothing was written anywhere.
    assert.equal(s.writes.length, 0);
  } finally {
    await srv.close();
  }
});

test("SPGD-1418: the same loss on the network arm — an unreachable endpoint and an unwritable queue never claim the run is unaffected", async () => {
  const s = sink();
  const result = await deliver(envelope(), env(), {
    warn: s.warn,
    appendFileImpl: async () => {
      throw new Error("EEXIST: file already exists, mkdir '/tmp/p2/blocker'");
    },
  });
  assert.equal(result.delivered, false);
  assert.equal(result.outcome, "lost");
  assert.ok(
    !s.warnings.join("\n").includes("unaffected"),
    `the double-failure output must not claim the run is unaffected:\n${s.warnings.join("\n")}`,
  );
  assert.match(s.warnings.join("\n"), /telemetry was lost/);
  assert.match(s.warnings.join("\n"), /specguard-ts-test-replay-queue\.jsonl/);
  assert.match(s.warnings.join("\n"), /could not deliver test telemetry/);
  assert.equal(s.writes.length, 0);
});

test("SPGD-1418: append rejecting with null itself still names the loss — the write-failure discriminator is presence, not a sentinel value", async () => {
  // TransportDeps.appendFileImpl is public injectable API and its rejection
  // value is outside this package's control. A `throw null` is the exact
  // input that impersonated "no error" under a `writeError: unknown = null`
  // sentinel: the loss line was skipped, the promise line printed, and the
  // outcome read "fell-back" for a write that never happened. Presence must
  // be carried separately from the value.
  const s = sink();
  const result = await deliver(envelope(), env(), {
    warn: s.warn,
    appendFileImpl: async () => {
      throw null;
    },
  });
  assert.equal(result.delivered, false);
  // A null rejection IS a failed write: the outcome must not claim a
  // fall-back that did not happen.
  assert.equal(result.outcome, "lost");
  assert.ok(
    !s.warnings.join("\n").includes("unaffected"),
    `a null rejection must not resurrect the promise line:\n${s.warnings.join("\n")}`,
  );
  assert.match(s.warnings.join("\n"), /telemetry was lost/);
  // The write's rejection renders as its own value, so the operator sees
  // WHAT rejected, not only that something did.
  assert.match(s.warnings.join("\n"), /could not write telemetry to .* \(null\), so this run's telemetry was lost\./);
  assert.match(s.warnings.join("\n"), /specguard-ts-test-replay-queue\.jsonl/);
  assert.equal(s.writes.length, 0);
});

test("SPGD-1418: the successful fall-back sentence is single-sourced — pinned byte for byte at that one site", async () => {
  // Before the fallBackToQueue extraction this sentence was composed at two
  // call sites; now fallBackToQueue is the single point of failure for its
  // exact bytes, so the composition carries its own guard. The successful
  // path's sentence — the one line whose bytes AC3 froze against
  // origin/main — must never drift silently.
  const srv = await startServer((req, res) => {
    res.statusCode = 401;
    res.end("unauthorized");
  });
  try {
    const base = env({ endpoint: srv.url });
    const s = sink();
    const result = await deliver(envelope(), base, {
      warn: s.warn,
      appendFileImpl: s.appendFile,
    });
    assert.equal(result.delivered, false);
    assert.equal(result.outcome, "fell-back");
    assert.equal(s.warnings.length, 1);
    assert.equal(
      s.warnings[0],
      `SpecGuard: could not deliver test telemetry (HTTP 401 — the API key was not accepted). Falling back to ${base.outputPath}; the test run is unaffected.`,
    );
    assert.equal(s.writes.length, 1);
  } finally {
    await srv.close();
  }
});

// --- SPGD-1188: version() must resolve the REAL package version --------------
//
// Until SPGD-1195 the UA test above pinned only /^specguard-ts\//, which is
// why a pre-existing defect survived: the old fixed "../package.json" read
// resolved against <pkg>/dist/core, named <pkg>/dist/package.json, never
// existed, and every built layout (dist, npm install, the test build) answered
// the "0.0.0" fallback — every delivery advertised specguard-ts/0.0.0. The UA
// test now pins the full `specguard-ts/${version()}` value (SPGD-1195), and
// this pin holds the identity line (and the User-Agent value) to the
// manifest's truth.

test("version() resolves the package manifest's own version in the compiled layout", () => {
  const pkg = JSON.parse(
    readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "package.json"), "utf8"),
  ) as { version: string };
  assert.match(version(), /^\d+\.\d+\.\d+$/);
  assert.equal(version(), pkg.version);
});

// --- SPGD-1226: the refusal parse --------------------------------------------
//
// The platform answers a 400 with ONE error per offending spec
// (`render_bad_request` puts every one of them in `details`). The raw-text
// `detail` flattens that to 300 characters — right for the one CI-warning
// line it is, useless for the command whose job is to fix and re-send the
// run. `refusalReasons` keeps the whole array, parsed off the SAME single
// body read, degrading to null on anything unreadable — never a new failure
// mode on the never-throw path. The predicates are the Ruby Transport's
// `refusal_reasons`, ported exactly.

/** A `render_bad_request`-shaped body; `null` omits the key entirely. */
function refusalBody(details: unknown, message: string | null = null): string {
  const body: Record<string, unknown> = { error: "bad_request" };
  if (message !== null) body.message = message;
  if (details !== null) body.details = details;
  return JSON.stringify(body);
}

test("SPGD-1226: a 400 carrying details of N strings yields reasons of length N — uncapped, in the platform's order (N ≫ 3)", async () => {
  const specs = Array.from({ length: 25 }, (_, i) =>
    `specs[${i}] test/a.test.js:${100 + i}: duration must be a non-negative number when present`,
  );
  const srv = await startServer((req, res) => {
    res.statusCode = 400;
    res.end(refusalBody(specs, specs[0]!));
  });
  try {
    const result = await deliverRawLine(JSON.stringify(envelope()), env({ endpoint: srv.url }));
    assert.equal(result.outcome, "http-error");
    assert.equal(result.status, 400);
    assert.deepEqual(result.reasons, specs);
    assert.ok(result.reasons !== null && result.reasons.length === 25,
      "the cap is a render-time concern of the human line; the parse keeps every reason");
    // The structured list and the flattened line are two halves of ONE read:
    // detail stays today's truncated one-liner, byte for byte.
    assert.ok(result.detail.endsWith("…"), result.detail);
    assert.ok(result.detail.length <= 301);
    assert.ok(!result.detail.includes("\n"));
  } finally {
    await srv.close();
  }
});

test("SPGD-1226: a message-only body is a single-entry fallback", async () => {
  const srv = await startServer((req, res) => {
    res.statusCode = 400;
    res.end(JSON.stringify({ error: "bad_request", message: "specs is required and must be an array" }));
  });
  try {
    const result = await deliverRawLine("{}", env({ endpoint: srv.url }));
    assert.equal(result.outcome, "http-error");
    assert.deepEqual(result.reasons, ["specs is required and must be an array"]);
    // `detail` is unchanged: the flattened FULL body, not the message.
    assert.equal(result.detail, '{"error":"bad_request","message":"specs is required and must be an array"}');
  } finally {
    await srv.close();
  }
});

test("SPGD-1226: details that are not a non-empty all-string array fall through to message, then to null", async () => {
  const cases: { body: string; want: string[] | null }[] = [
    { body: refusalBody(["ok", 42], "mixed types"), want: ["mixed types"] },
    { body: refusalBody([], "empty details"), want: ["empty details"] },
    { body: refusalBody("not an array", "details not an array"), want: ["details not an array"] },
    { body: refusalBody([["nested"], 1], "still mixed"), want: ["still mixed"] },
    { body: refusalBody(["ok", 42]), want: null }, // no message either
    { body: refusalBody([]), want: null },
    { body: refusalBody(null), want: null }, // no details, no message
  ];
  for (const { body, want } of cases) {
    const srv = await startServer((req, res) => {
      res.statusCode = 400;
      res.end(body);
    });
    try {
      const result = await deliverRawLine("{}", env({ endpoint: srv.url }));
      assert.equal(result.outcome, "http-error");
      assert.deepEqual(result.reasons, want, body);
    } finally {
      await srv.close();
    }
  }
});

test("SPGD-1226: a refusal body that is not JSON, is a JSON scalar, or is empty degrades to today's detail — no new failure mode", async () => {
  const cases: string[] = [
    "<html>413 Request Entity Too Large</html>",
    "boom",
    "42",
    '"just a string"',
    "null",
    "true",
    "[]",
    "",
  ];
  for (const body of cases) {
    const srv = await startServer((req, res) => {
      res.statusCode = 400;
      res.end(body);
    });
    try {
      const result = await deliverRawLine("{}", env({ endpoint: srv.url }));
      assert.equal(result.outcome, "http-error");
      assert.equal(result.reasons, null, JSON.stringify(body));
      // The detail is today's byte-exact rendering — whitespace flattened,
      // hard-truncated at 300 with an ellipsis — computed here independently
      // of the implementation so the pin cannot rot with it.
      const flattened = body.replace(/\s+/g, " ").trim();
      const want = flattened.length > 300 ? `${flattened.slice(0, 300)}…` : flattened;
      assert.equal(result.detail, want, JSON.stringify(body));
    } finally {
      await srv.close();
    }
  }
});

test("SPGD-1226: refusalReasons — the Ruby twin's predicate matrix, unit-pinned", () => {
  const details = Array.from({ length: 12 }, (_, i) => `specs[${i}] x.test.js:1`);
  assert.deepEqual(refusalReasons(JSON.stringify({ error: "bad_request", details })), details);
  assert.deepEqual(refusalReasons(JSON.stringify({ message: "only a message" })), ["only a message"]);
  assert.deepEqual(refusalReasons('{"message":"m","details":["a"]}'), ["a"]);
  assert.equal(refusalReasons("{}"), null); // no details, no message
  assert.equal(refusalReasons("not json"), null);
  assert.equal(refusalReasons(""), null);
  assert.equal(refusalReasons("null"), null);
  assert.equal(refusalReasons("[]"), null);
  assert.equal(refusalReasons("7"), null);
  assert.equal(refusalReasons('"s"'), null);
  assert.equal(refusalReasons('{"details":"a string"}'), null);
});

// ── SPGD-1237: the ADVICE map — what a status MEANS ─────────────────────────

async function warnFor(status: number, body: string): Promise<string> {
  const srv = await startServer((_req, res) => {
    res.statusCode = status;
    res.end(body);
  });
  try {
    const s = sink();
    await deliver(envelope(), env({ endpoint: srv.url }), { warn: s.warn, appendFileImpl: s.appendFile });
    return s.warnings[0] ?? "";
  } finally {
    await srv.close();
  }
}

test("SPGD-1237: a 401 with the platform's JSON body composes status · advice · the platform's own words", async () => {
  const line = await warnFor(
    401,
    JSON.stringify({ error: "unauthorized", message: "A valid Bearer API key is required." }),
  );
  assert.ok(
    line.includes("HTTP 401 — the API key was not accepted — A valid Bearer API key is required."),
    line,
  );
});

test("SPGD-1237: a 404 whose body is a Rails HTML page names the remedy and drops the page", async () => {
  const html =
    "<!DOCTYPE html><html><head><title>The page you were looking for does not exist (404)</title><style>body{background-color:#fff;color:#666;text-align:center}</style></head></html>";
  const line = await warnFor(404, html);
  assert.ok(
    line.includes("(HTTP 404 — no ingest endpoint at that URL — check SPECGUARD_ENDPOINT)"),
    line,
  );
  assert.ok(!line.includes("<!DOCTYPE") && !line.includes("background-color"), line);
});

test("SPGD-1237: empty-bodied 429 and 413 still say what the status means", async () => {
  assert.ok((await warnFor(429, "")).includes("(HTTP 429 — rate limited by the endpoint)"));
  assert.ok((await warnFor(413, "")).includes("(HTTP 413 — the payload was too large for the endpoint)"));
});

test("SPGD-1237: the drop rule is pinned from both sides — 401 over `boom` drops it, 500 over `boom` keeps it", async () => {
  assert.ok((await warnFor(401, "boom")).includes("(HTTP 401 — the API key was not accepted)"));
  assert.ok((await warnFor(500, "boom")).includes("(HTTP 500 — boom)"));
  assert.ok((await warnFor(500, "")).includes("(HTTP 500)"));
});

test("SPGD-1237: describeHttpFailure keeps the detail only when the body parsed as a refusal", () => {
  assert.equal(describeHttpFailure(400, "x", ["a", "b"]), "HTTP 400 — the endpoint rejected the payload — x");
  assert.equal(describeHttpFailure(400, "x", null), "HTTP 400 — the endpoint rejected the payload");
  assert.equal(describeHttpFailure(418, "teapot", null), "HTTP 418 — teapot");
  assert.equal(describeHttpFailure(403, "", null), "HTTP 403 — this API key may not write to that repository");
});

test("SPGD-1237: a body that cannot be read still composes advice-only — never throws", async () => {
  const res = { ok: false, status: 429, text: () => Promise.reject(new Error("reset")) } as unknown as Response;
  const s = sink();
  const out = await deliver(envelope(), env({ endpoint: "http://x.invalid" }), {
    warn: s.warn,
    appendFileImpl: s.appendFile,
    fetchImpl: (async () => res) as unknown as typeof fetch,
  });
  assert.equal(out.outcome, "fell-back");
  assert.ok((s.warnings[0] ?? "").includes("(HTTP 429 — rate limited by the endpoint)"), s.warnings[0]);
});

test("SPGD-1237: describeHttpFailure renders a single reason itself, a multi-reason refusal keeps the capped body", () => {
  assert.equal(
    describeHttpFailure(401, '{"message":"m"}', ["m"]),
    "HTTP 401 — the API key was not accepted — m",
  );
  assert.equal(
    describeHttpFailure(400, '{"details":["a","b"]}', ["a", "b"]),
    'HTTP 400 — the endpoint rejected the payload — {"details":["a","b"]}',
  );
  // No advice entry: composes exactly as before, body and all.
  assert.equal(describeHttpFailure(500, '{"message":"m"}', ["m"]), 'HTTP 500 — {"message":"m"}');
});

test("SPGD-1583: a single refusal reason is flattened to one line and capped at 300 chars + ellipsis", () => {
  const long = `first line\n   second\tline ${"x".repeat(400)}`;
  const flat = `first line second line ${"x".repeat(400)}`;
  assert.equal(
    describeHttpFailure(401, "ignored", [long]),
    `HTTP 401 — the API key was not accepted — ${flat.slice(0, 300)}…`,
  );
  assert.equal(describeHttpFailure(401, "ignored", ["a\n  b"]), "HTTP 401 — the API key was not accepted — a b");
});

// ---------------------------------------------------------------------------
// SPGD-1596: SPECGUARD_REPOSITORY_ID — the repository-scoped ingest route an
// `sga_` agent key is accepted on.

function recordingFetch(status = 202, body = "{}"): { urls: string[]; fetchImpl: typeof fetch } {
  const urls: string[] = [];
  const fetchImpl = (async (url: string) => {
    urls.push(String(url));
    return new Response(body, { status });
  }) as unknown as typeof fetch;
  return { urls, fetchImpl };
}

test("SPGD-1596: no repository id — deliver and deliverRawLine post to the bare /api/v1/ingest, byte-identical", async () => {
  const a = recordingFetch();
  const s = sink();
  await deliver(envelope(), env({ endpoint: "https://sg.example.com/", repositoryId: null }), {
    warn: s.warn, appendFileImpl: s.appendFile, fetchImpl: a.fetchImpl,
  });
  const b = recordingFetch();
  await deliverRawLine("{}", env({ endpoint: "https://sg.example.com/", repositoryId: null }), { fetchImpl: b.fetchImpl });
  assert.deepEqual(a.urls, ["https://sg.example.com/api/v1/ingest"]);
  assert.deepEqual(b.urls, ["https://sg.example.com/api/v1/ingest"]);
});

test("SPGD-1596: deliver requests the repository-scoped URL when a repository id is set", async () => {
  const r = recordingFetch();
  const s = sink();
  const out = await deliver(envelope(), env({ endpoint: "https://sg.example.com/", repositoryId: "42" }), {
    warn: s.warn, appendFileImpl: s.appendFile, fetchImpl: r.fetchImpl,
  });
  assert.equal(out.outcome, "sent");
  assert.deepEqual(r.urls, ["https://sg.example.com/api/v1/repositories/42/ingest"]);
});

test("SPGD-1596: deliverRawLine requests the repository-scoped URL when a repository id is set", async () => {
  const r = recordingFetch();
  const out = await deliverRawLine("{}", env({ endpoint: "https://sg.example.com", repositoryId: "42" }), {
    fetchImpl: r.fetchImpl,
  });
  assert.equal(out.outcome, "accepted");
  assert.deepEqual(r.urls, ["https://sg.example.com/api/v1/repositories/42/ingest"]);
});

test("SPGD-1596: an invalid repository id never reaches fetch and never throws", async () => {
  for (const bad of ["../x", "4/2/3", "acme/", "/name", "acme/..", "acme/.", "42?x", "4.2", "4#2", "a b", "acme//x", "acme%2Fx", "acme/a b", "acme/x?y"]) {
    const r = recordingFetch();
    const s = sink();
    const out = await deliver(envelope(), env({ repositoryId: bad }), {
      warn: s.warn, appendFileImpl: s.appendFile, fetchImpl: r.fetchImpl,
    });
    assert.equal(out.outcome, "fell-back", bad);
    assert.equal(out.delivered, false, bad);
    assert.equal(r.urls.length, 0, bad);
    assert.ok((s.warnings[0] ?? "").includes("SPECGUARD_REPOSITORY_ID"), s.warnings[0]);

    const raw = await deliverRawLine("{}", env({ repositoryId: bad }), { fetchImpl: r.fetchImpl });
    assert.equal(raw.outcome, "network-error", bad);
    assert.equal(r.urls.length, 0, bad);
  }
});

test("SPGD-1602: repository ids with letters, uppercase, digits, hyphen and underscore are accepted and reach the URL", async () => {
  for (const id of ["abc", "ABC", "123", "a-b", "a_b", "Ab-9_z"]) {
    const r = recordingFetch();
    const out = await deliverRawLine("{}", env({ endpoint: "https://sg.example.com", repositoryId: id }), {
      fetchImpl: r.fetchImpl,
    });
    assert.equal(out.outcome, "accepted", id);
    assert.deepEqual(r.urls, [`https://sg.example.com/api/v1/repositories/${id}/ingest`], id);
  }
});

test("SPGD-2182: an owner/name repository id reaches the URL with the slash encoded as %2F", async () => {
  for (const [id, segment] of [["acme/billing", "acme%2Fbilling"], ["acme/foo.js", "acme%2Ffoo.js"], ["a-b_c/d.e-f", "a-b_c%2Fd.e-f"]] as const) {
    const r = recordingFetch();
    const out = await deliverRawLine("{}", env({ endpoint: "https://sg.example.com", repositoryId: id }), {
      fetchImpl: r.fetchImpl,
    });
    assert.equal(out.outcome, "accepted", id);
    assert.deepEqual(r.urls, [`https://sg.example.com/api/v1/repositories/${segment}/ingest`], id);
    assert.equal(
      ingestUrl({ endpoint: "https://sg.example.com", repositoryId: id }),
      `https://sg.example.com/api/v1/repositories/${segment}/ingest`,
    );
    assert.equal(
      coverageUrl({ endpoint: "https://sg.example.com", repositoryId: id }),
      `https://sg.example.com/api/v1/repositories/${segment}/coverage`,
    );
  }
  assert.equal(ingestUrl({ endpoint: "https://sg.example.com", repositoryId: "42" }), "https://sg.example.com/api/v1/repositories/42/ingest");
  assert.equal(ingestUrl({ endpoint: "https://sg.example.com", repositoryId: "Ab-9_z" }), "https://sg.example.com/api/v1/repositories/Ab-9_z/ingest");
});

test("SPGD-2182: repositoryIdProblem names both accepted forms in one shared sentence", () => {
  assert.equal(repositoryIdProblem({ repositoryId: "acme/billing" }), null);
  assert.equal(repositoryIdProblem({ repositoryId: "42" }), null);
  assert.equal(
    repositoryIdProblem({ repositoryId: "../x" }),
    'SPECGUARD_REPOSITORY_ID must be a numeric repository id or owner/name, using only letters, digits, "-", "_" and "." (got "../x")',
  );
});

test("SPGD-1596: a 404 names the repository id only when one was sent", async () => {
  const withId = recordingFetch(404, '{"message":"nope"}');
  const s1 = sink();
  await deliver(envelope(), env({ endpoint: "https://sg.example.com", repositoryId: "42" }), {
    warn: s1.warn, appendFileImpl: s1.appendFile, fetchImpl: withId.fetchImpl,
  });
  assert.ok(
    (s1.warnings[0] ?? "").includes(
      "HTTP 404 — no repository with that id is available to this API key — check SPECGUARD_REPOSITORY_ID — nope",
    ),
    s1.warnings[0],
  );

  const without = recordingFetch(404, '{"message":"nope"}');
  const s2 = sink();
  await deliver(envelope(), env({ endpoint: "https://sg.example.com" }), {
    warn: s2.warn, appendFileImpl: s2.appendFile, fetchImpl: without.fetchImpl,
  });
  assert.ok(
    (s2.warnings[0] ?? "").includes("HTTP 404 — no ingest endpoint at that URL — check SPECGUARD_ENDPOINT — nope"),
    s2.warnings[0],
  );
});

test("SPGD-1596: describeHttpFailure's optional 4th parameter swaps only the 404 advice", () => {
  assert.equal(
    describeHttpFailure(404, "", null, true),
    "HTTP 404 — no repository with that id is available to this API key — check SPECGUARD_REPOSITORY_ID",
  );
  assert.equal(describeHttpFailure(404, "", null), "HTTP 404 — no ingest endpoint at that URL — check SPECGUARD_ENDPOINT");
  assert.equal(describeHttpFailure(403, "", null, true), "HTTP 403 — this API key may not write to that repository");
});

// ---------------------------------------------------------------------------
// `specguard-coverage`'s seams: the coverage URL builder and raw delivery.

test("coverageUrl: bare /api/v1/coverage, or the repository-scoped route; null for an unusable id", () => {
  assert.equal(coverageUrl({ endpoint: "https://sg.example.com/", repositoryId: null }), "https://sg.example.com/api/v1/coverage");
  assert.equal(
    coverageUrl({ endpoint: "https://sg.example.com", repositoryId: "Ab-9_z" }),
    "https://sg.example.com/api/v1/repositories/Ab-9_z/coverage",
  );
  for (const bad of ["../x", "4/2/3", "acme/", "/name", "acme/..", "42?x", "4.2", "4#2", "a b", "acme//x", "acme%2Fx"]) {
    assert.equal(coverageUrl({ endpoint: "https://sg.example.com", repositoryId: bad }), null, bad);
  }
});

test("deliverRawLine reads the 202's repository (flattened), and null when absent, empty or not a string", async () => {
  const read = async (body: string) =>
    deliverRawLine("{}", env(), { fetchImpl: recordingFetch(202, body).fetchImpl });
  assert.deepEqual(await read('{"test_run_id":"7","repository":"acme/billing"}'), {
    outcome: "accepted", status: 202, testRunId: "7", repository: "acme/billing",
  });
  assert.equal((await read('{"test_run_id":"7","repository":"a/b\\nc"}') as { repository: string }).repository, "a/b c");
  for (const body of ['{"test_run_id":"7"}', '{"repository":""}', '{"repository":5}', "nope", ""]) {
    assert.equal((await read(body) as { repository: string | null }).repository, null, body);
  }
});

test("deliverCoverage posts to the coverage route and hands back the parsed 202 body", async () => {
  const r = recordingFetch(202, '{"files":2,"test_run_id":"7"}');
  const out = await deliverCoverage('{"coverage":{}}', env({ endpoint: "https://sg.example.com", repositoryId: "42" }), {
    fetchImpl: r.fetchImpl,
  });
  assert.deepEqual(r.urls, ["https://sg.example.com/api/v1/repositories/42/coverage"]);
  assert.deepEqual(out, { outcome: "accepted", status: 202, stored: { files: 2, test_run_id: "7" } });
});

test("deliverCoverage never throws: an unreadable 202 body, a refusal, a bad id and a dead socket are all results", async () => {
  const unreadable = await deliverCoverage("{}", env(), { fetchImpl: recordingFetch(202, "nope").fetchImpl });
  assert.deepEqual(unreadable, { outcome: "accepted", status: 202, stored: null });

  const refused = await deliverCoverage("{}", env(), {
    fetchImpl: recordingFetch(400, '{"details":["a","b"]}').fetchImpl,
  });
  assert.deepEqual(refused, { outcome: "http-error", status: 400, detail: '{"details":["a","b"]}', reasons: ["a", "b"], reason: null });

  const r = recordingFetch();
  const bad = await deliverCoverage("{}", env({ repositoryId: "../x" }), { fetchImpl: r.fetchImpl });
  assert.equal(bad.outcome, "network-error");
  assert.equal(r.urls.length, 0);

  const dead = await deliverCoverage("{}", env());
  assert.equal(dead.outcome, "network-error");
});

// --- SPGD-2227: a 400 `repository_required` is a setup refusal ---------------

const REQUIRED_MESSAGE =
  "This agent key covers several repositories (a/b, c/d), so the request must name the one to ingest: POST /api/v1/repositories/<owner/name>/ingest, or set SPECGUARD_REPOSITORY_ID.";
const REQUIRED_BODY = JSON.stringify({
  error: "bad_request",
  message: REQUIRED_MESSAGE,
  details: [REQUIRED_MESSAGE],
  reason: "repository_required",
});

test("SPGD-2227: refusalReason reads a string `reason` off a JSON object and degrades to null otherwise", () => {
  assert.equal(refusalReason(REQUIRED_BODY), "repository_required");
  assert.equal(refusalReason('{"reason":"a\\n  b"}'), "a b", "flattened to one line");
  assert.equal(refusalReason('{"message":"m"}'), null);
  assert.equal(refusalReason('{"reason":7}'), null);
  assert.equal(refusalReason('{"reason":["x"]}'), null);
  assert.equal(refusalReason('{"reason":""}'), null);
  assert.equal(refusalReason("not json"), null);
  assert.equal(refusalReason(""), null);
  assert.equal(refusalReason("null"), null);
  assert.equal(refusalReason("[]"), null);
  assert.equal(refusalReason('"repository_required"'), null);
});

test("SPGD-2227: describeHttpFailure swaps the 400 advice only for repository_required", () => {
  assert.equal(
    describeHttpFailure(400, REQUIRED_BODY, [REQUIRED_MESSAGE], false, "repository_required"),
    `HTTP 400 — this agent key reaches several repositories — set SPECGUARD_REPOSITORY_ID to one of them — ${REQUIRED_MESSAGE}`,
  );
  // Any other reason, or none, is the old payload verdict line.
  assert.equal(
    describeHttpFailure(400, "x", ["a", "b"], false, "other_reason"),
    "HTTP 400 — the endpoint rejected the payload — x",
  );
  assert.equal(describeHttpFailure(400, "x", null, false, null), "HTTP 400 — the endpoint rejected the payload");
  // The reason means nothing on another status.
  assert.equal(describeHttpFailure(401, "x", null, false, "repository_required"), "HTTP 401 — the API key was not accepted");
});

test("SPGD-2227: deliverRawLine and deliverCoverage carry the 400 reason; deliver() warns with the corrected advice", async () => {
  const srv = await startServer((req, res) => {
    res.statusCode = 400;
    res.end(REQUIRED_BODY);
  });
  try {
    const raw = await deliverRawLine(JSON.stringify(envelope()), env({ endpoint: srv.url }));
    assert.equal(raw.outcome, "http-error");
    assert.equal(raw.outcome === "http-error" && raw.reason, "repository_required");
    const cov = await deliverCoverage("{}", env({ endpoint: srv.url }));
    assert.equal(cov.outcome === "http-error" && cov.reason, "repository_required");

    const warnings: string[] = [];
    await deliver(envelope(), env({ endpoint: srv.url }), {
      warn: (m) => warnings.push(m),
      appendFileImpl: async () => undefined,
    });
    assert.match(warnings[0] ?? "", /HTTP 400 — this agent key reaches several repositories — set SPECGUARD_REPOSITORY_ID/);
    assert.ok(!(warnings[0] ?? "").includes("rejected the payload"));
  } finally {
    await srv.close();
  }
  // An unparseable body, or a non-string reason, keeps the old reading.
  for (const body of ["not json", '{"reason":42,"message":"m"}']) {
    const bad = await startServer((req, res) => {
      res.statusCode = 400;
      res.end(body);
    });
    try {
      const raw = await deliverRawLine(JSON.stringify(envelope()), env({ endpoint: bad.url }));
      assert.equal(raw.outcome === "http-error" && raw.reason, null);
    } finally {
      await bad.close();
    }
  }
});

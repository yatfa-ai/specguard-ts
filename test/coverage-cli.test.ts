import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { run } from "../src/core/coverage-cli.js";
import { version } from "../src/core/transport.js";

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(here, "..", "..");

// See test/coverage-payload.test.ts for how the fixture was produced (a real
// nyc 18.0.0 run); its keys are absolute /tmp/cvfix paths, re-rooted here.
const FIXTURE_ROOT = "/tmp/cvfix";
const fixtureText = readFileSync(join(pkgRoot, "fixtures", "istanbul", "nyc-coverage-final.json"), "utf8");
const SHA = "0d4a1f2c9b8e7d6a5f4c3b2a1908f7e6d5c4b3a2";

function out(): { stream: { write(text: string): void }; text(): string } {
  let buffer = "";
  return { stream: { write: (t: string) => { buffer += t; } }, text: () => buffer };
}

interface Workspace {
  root: string;
  report: string;
  cleanup(): void;
}

/** A temporary checkout-shaped directory holding the fixture at coverage/coverage-final.json. */
function workspace(text: string | null = null): Workspace {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "specguard-coverage-cli-")));
  mkdirSync(join(root, "coverage"));
  const report = join(root, "coverage", "coverage-final.json");
  writeFileSync(report, text ?? fixtureText.split(FIXTURE_ROOT).join(root));
  return { root, report, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

interface Captured {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
  json: Record<string, any>;
}

function fakeFetch(
  respond: () => Response | Promise<Response>,
): { calls: Captured[]; fetchImpl: typeof fetch } {
  const calls: Captured[] = [];
  const fetchImpl = (async (url: unknown, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const raw = Buffer.from(init?.body as Uint8Array);
    const body = (headers["Content-Encoding"] === "gzip" ? gunzipSync(raw) : raw).toString("utf8");
    calls.push({ url: String(url), method: String(init?.method), headers, body, json: JSON.parse(body) });
    return respond();
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

const ENV = {
  SPECGUARD_ENDPOINT: "https://sg.example.com",
  SPECGUARD_API_KEY: "sgk_coverage_test",
  SPECGUARD_COMMIT_SHA: SHA,
  SPECGUARD_TIMEOUT: "2",
};

async function runCli(
  argv: string[],
  cwd: string,
  env: Record<string, string | undefined> = ENV,
  fetchImpl?: typeof fetch,
) {
  const o = out();
  const e = out();
  const code = await run(argv, o.stream, e.stream, { env, cwd, ...(fetchImpl === undefined ? {} : { fetchImpl }) });
  return { code, stdout: o.text(), stderr: e.text() };
}

const ACCEPTED = JSON.stringify({
  repository: "acme/billing",
  test_run_id: "41f2c9b8",
  files: 3,
  lines_covered: 9,
  lines_relevant: 11,
  branches_covered: 7,
  branches_total: 8,
});

test("202 → exit 0, the report's fixture translated and posted to /api/v1/coverage", async () => {
  const ws = workspace();
  try {
    const f = fakeFetch(() => new Response(ACCEPTED, { status: 202 }));
    const r = await runCli([], ws.root, { ...ENV, SPECGUARD_RUN_ID: "17442" }, f.fetchImpl);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stderr, "");
    assert.equal(
      r.stdout,
      "specguard-coverage: delivered coverage to acme/billing for run 41f2c9b8: 3 files, 9/11 lines covered, 7/8 branches covered\n",
    );
    assert.equal(f.calls.length, 1);
    const call = f.calls[0]!;
    assert.equal(call.url, "https://sg.example.com/api/v1/coverage");
    assert.equal(call.method, "POST");
    assert.equal(call.headers.Authorization, "Bearer sgk_coverage_test");
    assert.equal(call.headers["Content-Type"], "application/json");
    assert.equal(call.json.commit_sha, SHA);
    assert.equal(call.json.ci_run_id, "17442");
    assert.deepEqual(Object.keys(call.json.coverage).sort(), ["src/empty.js", "src/plain.js", "src/shapes.js"]);
    assert.deepEqual(call.json.coverage["src/plain.js"], { lines: [1] });
  } finally {
    ws.cleanup();
  }
});

test("a 202 naming the repository but no run id → `delivered coverage to owner/name: …`", async () => {
  const ws = workspace();
  try {
    const body = JSON.stringify({
      repository: "acme/billing",
      files: 3,
      lines_covered: 9,
      lines_relevant: 11,
      branches_covered: 7,
      branches_total: 8,
    });
    const f = fakeFetch(() => new Response(body, { status: 202 }));
    const r = await runCli([], ws.root, ENV, f.fetchImpl);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(
      r.stdout,
      "specguard-coverage: delivered coverage to acme/billing: 3 files, 9/11 lines covered, 7/8 branches covered\n",
    );
  } finally {
    ws.cleanup();
  }
});

test("a 202 without `repository` (older deployment) keeps today's exact line", async () => {
  const ws = workspace();
  try {
    const body = JSON.stringify({
      test_run_id: "41f2c9b8",
      files: 3,
      lines_covered: 9,
      lines_relevant: 11,
      branches_covered: 7,
      branches_total: 8,
    });
    const f = fakeFetch(() => new Response(body, { status: 202 }));
    const r = await runCli([], ws.root, ENV, f.fetchImpl);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(
      r.stdout,
      "specguard-coverage: delivered coverage for run 41f2c9b8: 3 files, 9/11 lines covered, 7/8 branches covered\n",
    );
  } finally {
    ws.cleanup();
  }
});

test("an accepted body the CLI cannot read still exits 0, naming what was sent", async () => {
  const ws = workspace();
  try {
    const f = fakeFetch(() => new Response("not json", { status: 202 }));
    const r = await runCli([], ws.root, ENV, f.fetchImpl);
    assert.equal(r.code, 0);
    assert.equal(r.stdout, "specguard-coverage: delivered coverage for 3 files\n");
    assert.ok(!("ci_run_id" in f.calls[0]!.json), "no run id configured, none sent");
  } finally {
    ws.cleanup();
  }
});

test("the URL: sgk_ key form is /api/v1/coverage, repository-scoped form is /api/v1/repositories/<id>/coverage", async () => {
  const ws = workspace();
  try {
    const bare = fakeFetch(() => new Response(ACCEPTED, { status: 202 }));
    await runCli([], ws.root, { ...ENV, SPECGUARD_ENDPOINT: "https://sg.example.com/" }, bare.fetchImpl);
    assert.deepEqual(bare.calls.map((c) => c.url), ["https://sg.example.com/api/v1/coverage"]);

    const scoped = fakeFetch(() => new Response(ACCEPTED, { status: 202 }));
    const r = await runCli([], ws.root, { ...ENV, SPECGUARD_REPOSITORY_ID: "42" }, scoped.fetchImpl);
    assert.equal(r.code, 0);
    assert.deepEqual(scoped.calls.map((c) => c.url), ["https://sg.example.com/api/v1/repositories/42/coverage"]);
  } finally {
    ws.cleanup();
  }
});

test("SPGD-2182: SPECGUARD_REPOSITORY_ID=owner/name reaches the URL-encoded coverage route", async () => {
  const ws = workspace();
  try {
    const f = fakeFetch(() => new Response(ACCEPTED, { status: 202 }));
    const r = await runCli([], ws.root, { ...ENV, SPECGUARD_REPOSITORY_ID: "acme/billing" }, f.fetchImpl);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(f.calls.map((c) => c.url), ["https://sg.example.com/api/v1/repositories/acme%2Fbilling/coverage"]);
  } finally {
    ws.cleanup();
  }
});

test("a path argument is read relative to the working directory", async () => {
  const ws = workspace();
  try {
    const f = fakeFetch(() => new Response(ACCEPTED, { status: 202 }));
    const r = await runCli(["coverage/coverage-final.json"], ws.root, ENV, f.fetchImpl);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(f.calls.length, 1);
  } finally {
    ws.cleanup();
  }
});

test("a file outside the root is skipped on stderr, with a count, and the rest is delivered", async () => {
  const doc = JSON.parse(fixtureText) as Record<string, unknown>;
  const ws = workspace(null);
  try {
    const rooted = JSON.parse(readFileSync(ws.report, "utf8")) as Record<string, unknown>;
    rooted["/opt/elsewhere/vendored.js"] = doc[`${FIXTURE_ROOT}/src/plain.js`];
    writeFileSync(ws.report, JSON.stringify(rooted));
    const f = fakeFetch(() => new Response(ACCEPTED, { status: 202 }));
    const r = await runCli([], ws.root, ENV, f.fetchImpl);
    assert.equal(r.code, 0);
    assert.equal(r.stderr, "specguard-coverage: skipped 1 file outside the repository root — not sent\n");
    assert.ok(!Object.keys(f.calls[0]!.json.coverage).some((k) => k.startsWith("/")));
  } finally {
    ws.cleanup();
  }
});

test("400 with reasons → exit 1, every reason printed", async () => {
  const ws = workspace();
  try {
    const body = JSON.stringify({ details: ["coverage[a.js]: lines is required", "commit_sha is required"] });
    const f = fakeFetch(() => new Response(body, { status: 400 }));
    const r = await runCli([], ws.root, ENV, f.fetchImpl);
    assert.equal(r.code, 1);
    assert.equal(r.stdout, "");
    assert.equal(
      r.stderr,
      "specguard-coverage: HTTP 400 — the endpoint rejected the payload\n" +
        "  - coverage[a.js]: lines is required\n" +
        "  - commit_sha is required\n",
    );
  } finally {
    ws.cleanup();
  }
});

test("SPGD-2227: a 400 reason repository_required is exit 2 naming SPECGUARD_REPOSITORY_ID, no reason list", async () => {
  const ws = workspace();
  try {
    const message =
      "This agent key covers several repositories (a/b, c/d), so the request must name the one to ingest: POST /api/v1/repositories/<owner/name>/coverage, or set SPECGUARD_REPOSITORY_ID.";
    const body = JSON.stringify({ error: "bad_request", message, details: [message], reason: "repository_required" });
    const f = fakeFetch(() => new Response(body, { status: 400 }));
    const r = await runCli([], ws.root, ENV, f.fetchImpl);
    assert.equal(r.code, 2);
    assert.equal(r.stdout, "");
    assert.equal(
      r.stderr,
      `specguard-coverage: HTTP 400 — this agent key reaches several repositories — set SPECGUARD_REPOSITORY_ID to one of them — ${message}\n`,
    );
  } finally {
    ws.cleanup();
  }
});

test("SPGD-2227: a 400 with another reason is still the payload verdict, exit 1", async () => {
  const ws = workspace();
  try {
    const body = JSON.stringify({ message: "m", details: ["bad file"], reason: "something_else" });
    const f = fakeFetch(() => new Response(body, { status: 400 }));
    const r = await runCli([], ws.root, ENV, f.fetchImpl);
    assert.equal(r.code, 1);
    assert.equal(r.stderr, "specguard-coverage: HTTP 400 — the endpoint rejected the payload\n  - bad file\n");
  } finally {
    ws.cleanup();
  }
});

test("401 / 429 / 500 are exit 2 — the platform never judged the report", async () => {
  const ws = workspace();
  try {
    const cases: Array<[number, RegExp]> = [
      [401, /HTTP 401 — the API key was not accepted — A valid Bearer API key is required\./],
      [429, /HTTP 429 — rate limited by the endpoint/],
      [500, /HTTP 500/],
    ];
    for (const [status, want] of cases) {
      const body = status === 401 ? JSON.stringify({ message: "A valid Bearer API key is required." }) : "";
      const f = fakeFetch(() => new Response(body, { status }));
      const r = await runCli([], ws.root, ENV, f.fetchImpl);
      assert.equal(r.code, 2, String(status));
      assert.equal(r.stdout, "");
      assert.match(r.stderr, want, String(status));
    }
  } finally {
    ws.cleanup();
  }
});

test("404 → exit 2, printing the platform's own sentence rather than the ingest-endpoint advice", async () => {
  const ws = workspace();
  try {
    const f = fakeFetch(
      () => new Response(JSON.stringify({ message: "No ingested run for commit 0d4a1f2 — ingest the run first." }), { status: 404 }),
    );
    const r = await runCli([], ws.root, ENV, f.fetchImpl);
    assert.equal(r.code, 2);
    assert.equal(r.stderr, "specguard-coverage: HTTP 404 — No ingested run for commit 0d4a1f2 — ingest the run first.\n");
    assert.ok(!r.stderr.includes("no ingest endpoint"));

    const bare = fakeFetch(() => new Response("<html>Not Found</html>", { status: 404 }));
    const r2 = await runCli([], ws.root, ENV, bare.fetchImpl);
    assert.equal(r2.code, 2);
    assert.match(r2.stderr, /HTTP 404 — no ingested run matches this coverage report .* ingest the run first, then check SPECGUARD_ENDPOINT/);

    const scoped = fakeFetch(() => new Response("", { status: 404 }));
    const r3 = await runCli([], ws.root, { ...ENV, SPECGUARD_REPOSITORY_ID: "42" }, scoped.fetchImpl);
    assert.match(r3.stderr, /then check SPECGUARD_REPOSITORY_ID/);
  } finally {
    ws.cleanup();
  }
});

test("a network failure is exit 2", async () => {
  const ws = workspace();
  try {
    const fetchImpl = (async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch;
    const r = await runCli([], ws.root, ENV, fetchImpl);
    assert.equal(r.code, 2);
    assert.equal(r.stderr, "specguard-coverage: could not deliver the coverage report (fetch failed)\n");
  } finally {
    ws.cleanup();
  }
});

test("missing endpoint, API key or commit is exit 2 naming the setting, and nothing is sent", async () => {
  const ws = workspace();
  try {
    const f = fakeFetch(() => new Response(ACCEPTED, { status: 202 }));
    const cases: Array<[Record<string, string | undefined>, string]> = [
      [{ ...ENV, SPECGUARD_ENDPOINT: undefined }, "no endpoint is configured (set SPECGUARD_ENDPOINT)"],
      [{ ...ENV, SPECGUARD_API_KEY: undefined }, "no API key is configured (set SPECGUARD_API_KEY)"],
    ];
    for (const [env, message] of cases) {
      const r = await runCli([], ws.root, env, f.fetchImpl);
      assert.equal(r.code, 2);
      assert.equal(r.stderr, `specguard-coverage: error: ${message}\n`);
    }
    assert.equal(f.calls.length, 0);
  } finally {
    ws.cleanup();
  }
});

test("no commit known is exit 2 naming SPECGUARD_COMMIT_SHA", async () => {
  const ws = workspace();
  try {
    // A directory that is no git checkout and carries no CI commit variable.
    const f = fakeFetch(() => new Response(ACCEPTED, { status: 202 }));
    const env = { ...ENV, SPECGUARD_COMMIT_SHA: undefined, GIT_DIR: join(ws.root, "no-such-git-dir") };
    const r = await runCli([], ws.root, env, f.fetchImpl);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /specguard-coverage: error: no commit is known — set SPECGUARD_COMMIT_SHA/);
    assert.equal(f.calls.length, 0);
  } finally {
    ws.cleanup();
  }
});

test("an invalid SPECGUARD_REPOSITORY_ID is exit 2 and never reaches fetch", async () => {
  const ws = workspace();
  try {
    const f = fakeFetch(() => new Response(ACCEPTED, { status: 202 }));
    const r = await runCli([], ws.root, { ...ENV, SPECGUARD_REPOSITORY_ID: "../x" }, f.fetchImpl);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /specguard-coverage: error: SPECGUARD_REPOSITORY_ID must be a numeric repository id or owner\/name/);
    assert.equal(f.calls.length, 0);
  } finally {
    ws.cleanup();
  }
});

test("usage errors are exit 2: an unknown option, more than one file", async () => {
  const ws = workspace();
  try {
    const f = fakeFetch(() => new Response(ACCEPTED, { status: 202 }));
    const a = await runCli(["--frobnicate"], ws.root, ENV, f.fetchImpl);
    assert.equal(a.code, 2);
    assert.equal(a.stderr, "specguard-coverage: error: invalid option: --frobnicate\n");
    const b = await runCli(["a.json", "b.json"], ws.root, ENV, f.fetchImpl);
    assert.equal(b.code, 2);
    assert.equal(b.stderr, "specguard-coverage: error: one file at a time, got 2: a.json, b.json\n");
    assert.equal(f.calls.length, 0);
  } finally {
    ws.cleanup();
  }
});

test("an unreadable or unusable file is exit 2 and nothing is sent", async () => {
  const ws = workspace();
  try {
    const f = fakeFetch(() => new Response(ACCEPTED, { status: 202 }));

    const missing = await runCli(["nope.json"], ws.root, ENV, f.fetchImpl);
    assert.equal(missing.code, 2);
    assert.match(missing.stderr, /specguard-coverage: error: no such file: nope\.json — .* write coverage\/coverage-final\.json/);

    const dir = await runCli(["coverage"], ws.root, ENV, f.fetchImpl);
    assert.equal(dir.code, 2);
    assert.match(dir.stderr, /coverage is a directory, not a coverage-final\.json/);

    writeFileSync(ws.report, "[]");
    const array = await runCli([], ws.root, ENV, f.fetchImpl);
    assert.equal(array.code, 2);
    assert.match(array.stderr, /error: the file is an array of JSON/);

    writeFileSync(ws.report, JSON.stringify({ meta: {}, coverage: { [`${ws.root}/a.rb`]: { lines: [1] } } }));
    const simplecov = await runCli([], ws.root, ENV, f.fetchImpl);
    assert.equal(simplecov.code, 2);
    assert.match(simplecov.stderr, /this is SimpleCov's coverage\.json, not an Istanbul coverage-final\.json/);

    assert.equal(f.calls.length, 0);
  } finally {
    ws.cleanup();
  }
});

test("--help and --version exit 0 before any configuration or file is looked at", async () => {
  const ws = workspace();
  try {
    const f = fakeFetch(() => new Response(ACCEPTED, { status: 202 }));
    const help = await runCli(["--help"], ws.root, {}, f.fetchImpl);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /^Usage: specguard-coverage \[options\] \[<coverage-final\.json>\]/);
    assert.match(help.stdout, /Exit codes:/);
    for (const flag of ["-v", "--version"]) {
      const v = await runCli([flag, "ignored.json"], ws.root, {}, f.fetchImpl);
      assert.equal(v.code, 0);
      assert.equal(v.stdout, `specguard-ts ${version()}\n`);
    }
    assert.equal(f.calls.length, 0);
  } finally {
    ws.cleanup();
  }
});

// ---------------------------------------------------------------------------
// The compiled bin

test("bin: the compiled entry runs through the symlink npm installs it as, never a silent no-op", async () => {
  // Through `node_modules/.bin/specguard-coverage`, Node reports the LINK's own
  // path in process.argv[1]; a guard comparing filename suffixes read false and
  // the bin loaded, ran nothing and exited 0. `--help` prints usage, so a
  // no-op shows as empty output.
  const dir = mkdtempSync(join(tmpdir(), "specguard-coverage-bin-link-"));
  try {
    const linkPath = join(dir, "specguard-coverage");
    symlinkSync(join(pkgRoot, "dist", "coverage-cli.js"), linkPath);
    const { stdout } = await execFileAsync(process.execPath, [linkPath, "--help"]);
    assert.match(stdout, /Usage: specguard-coverage /);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bin: a module that cannot load is a 2 with one stderr line, never a stack trace", async () => {
  const dir = mkdtempSync(join(tmpdir(), "specguard-coverage-bin-"));
  try {
    const broken = join(dir, "coverage-cli.js");
    const original = readFileSync(join(here, "..", "src", "coverage-cli.js"), "utf8");
    writeFileSync(broken, original.replace("./core/coverage-cli.js", "./core/does-not-exist.js"));
    const result = await execFileAsync(process.execPath, [broken]).then(
      (ok: { stdout: string; stderr: string }) => ({ code: 0, stderr: ok.stderr }),
      (err: { code: number; stderr: string }) => ({ code: err.code, stderr: err.stderr }),
    );
    assert.equal(result.code, 2);
    assert.match(result.stderr, /specguard-coverage: error: could not load @yatfa\/specguard: /);
    assert.ok(!result.stderr.includes("\n    at "), "no stack trace on a load failure");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bin: the compiled entry forwards a report end to end (exit 0 against a capture server)", async () => {
  const http = await import("node:http");
  const bodies: string[] = [];
  const server = http.createServer((req, res) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      bodies.push(`${req.url} ${data}`);
      res.writeHead(202, { "Content-Type": "application/json" }).end(ACCEPTED);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const ws = workspace();
  try {
    const { stdout } = await execFileAsync(process.execPath, [join(here, "..", "src", "coverage-cli.js")], {
      cwd: ws.root,
      env: {
        ...process.env,
        SPECGUARD_ENDPOINT: `http://127.0.0.1:${port}`,
        SPECGUARD_API_KEY: "sgk_coverage_test",
        SPECGUARD_COMMIT_SHA: SHA,
        SPECGUARD_TIMEOUT: "2",
      },
    });
    assert.match(stdout, /delivered coverage to acme\/billing for run 41f2c9b8/);
    assert.equal(bodies.length, 1);
    assert.ok(bodies[0]!.startsWith("/api/v1/coverage {"));
    assert.ok(bodies[0]!.includes('"src/shapes.js"'));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    ws.cleanup();
  }
});

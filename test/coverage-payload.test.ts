import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildCoveragePayload, UnusableCoverage } from "../src/core/coverage-payload.js";

// The fixture is a REAL `coverage-final.json`, not a hand-written one: nyc
// 18.0.0 (`nyc --reporter=json --all --include 'src/**' node run.js`) over three
// small CommonJS sources generated under /tmp/cvfix — shapes.js (branches: an
// `if`, a ternary, `&&`; two statements on one line; an uncalled function),
// plain.js (one statement) and empty.js (no statements). The tool wrote its
// keys as absolute /tmp/cvfix paths, which the tests below re-root onto a
// temporary directory. c8 --reporter=json and Vitest/Jest's `json` reporter
// write the same Istanbul shape.
const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const FIXTURE_ROOT = "/tmp/cvfix";
const fixtureText = readFileSync(join(pkgRoot, "fixtures", "istanbul", "nyc-coverage-final.json"), "utf8");

const SHA = "0d4a1f2c9b8e7d6a5f4c3b2a1908f7e6d5c4b3a2";

function withRoot<T>(fn: (root: string) => T): T {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "specguard-coverage-payload-")));
  try {
    return fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function build(text: string, root: string, ciRunId: string | null = null) {
  return buildCoveragePayload(text, { commitSha: SHA, ciRunId, pathRoot: root });
}

function fixtureFor(root: string): string {
  return fixtureText.split(FIXTURE_ROOT).join(root);
}

/** One Istanbul entry, hand-shaped, keyed under `root`. */
function entry(root: string, file: string, statements: Array<[number, number]>, branches?: number[][]): string {
  const statementMap: Record<string, unknown> = {};
  const s: Record<string, number> = {};
  statements.forEach(([line, hits], i) => {
    statementMap[String(i)] = { start: { line, column: 0 }, end: { line, column: 5 } };
    s[String(i)] = hits;
  });
  const body: Record<string, unknown> = { path: `${root}/${file}`, statementMap, s };
  if (branches !== undefined) {
    const branchMap: Record<string, unknown> = {};
    const b: Record<string, number[]> = {};
    branches.forEach((arms, i) => {
      branchMap[String(i)] = { type: "if", locations: arms.map(() => ({})) };
      b[String(i)] = arms;
    });
    body.branchMap = branchMap;
    body.b = b;
  }
  return JSON.stringify({ [`${root}/${file}`]: body });
}

test("statements become per-line counts: index 0 is line 1, lines with no statement are null", () => {
  withRoot((root) => {
    const { body } = build(fixtureFor(root), root);
    // shapes.js statements start on lines 3, 4, 7, 8, 11, 11, 14, 17 with hits
    // 2, 0, 2, 2, 2, 2, 0, 1 — the array stops at the highest statement line.
    assert.deepEqual(body.coverage["src/shapes.js"]!.lines, [
      null, null, 2, 0, null, null, 2, 2, null, null, 2, null, null, 0, null, null, 1,
    ]);
    assert.deepEqual(body.coverage["src/plain.js"]!.lines, [1]);
  });
});

test("two statements starting on one line take the larger hit count", () => {
  withRoot((root) => {
    const { body } = build(entry(root, "a.js", [[2, 1], [2, 7], [2, 3], [4, 0]]), root);
    assert.deepEqual(body.coverage["a.js"]!.lines, [null, 7, null, 0]);
  });
});

test("each branch arm is one {coverage: n}, flattened in branchMap order", () => {
  withRoot((root) => {
    const { body } = build(fixtureFor(root), root);
    // shapes.js b: [0,2] [1,1] [1,1] [2,1]
    assert.deepEqual(
      body.coverage["src/shapes.js"]!.branches,
      [0, 2, 1, 1, 1, 1, 2, 1].map((coverage) => ({ coverage })),
    );
  });
});

test("an entry with no branches carries no branches key — not an empty array, and never null", () => {
  withRoot((root) => {
    const { body } = build(fixtureFor(root), root);
    assert.ok(!("branches" in body.coverage["src/plain.js"]!), "branchMap is {}");
    assert.ok(!("branches" in body.coverage["src/empty.js"]!));
    const absent = build(entry(root, "a.js", [[1, 1]]), root).body.coverage["a.js"]!;
    assert.ok(!("branches" in absent), "branchMap absent");
  });
});

test("a file with no statements is sent with an empty lines array", () => {
  withRoot((root) => {
    assert.deepEqual(build(fixtureFor(root), root).body.coverage["src/empty.js"], { lines: [] });
  });
});

test("absolute keys become repo-relative and POSIX-separated; no key is absolute or climbs", () => {
  withRoot((root) => {
    const { body, skipped } = build(fixtureFor(root), root);
    assert.deepEqual(Object.keys(body.coverage).sort(), ["src/empty.js", "src/plain.js", "src/shapes.js"]);
    assert.equal(skipped, 0);
    for (const key of Object.keys(body.coverage)) {
      assert.ok(!key.startsWith("/") && !key.split("/").includes(".."), key);
    }
  });
});

test("a file outside the root is skipped and counted, never sent absolute", () => {
  withRoot((root) => {
    const doc = JSON.parse(fixtureFor(root)) as Record<string, unknown>;
    doc["/opt/elsewhere/vendored.js"] = Object.values(doc)[1];
    doc[`${root}/../sibling/x.js`] = Object.values(doc)[1];
    const { body, skipped } = build(JSON.stringify(doc), root);
    assert.equal(skipped, 2);
    assert.deepEqual(Object.keys(body.coverage).sort(), ["src/empty.js", "src/plain.js", "src/shapes.js"]);
  });
});

test("when every file is outside the root the input is unusable, naming the root", () => {
  withRoot((root) => {
    assert.throws(
      () => build(fixtureText, root),
      (err: unknown) =>
        err instanceof UnusableCoverage &&
        err.message.includes("none of the 3 files") &&
        err.message.includes(root) &&
        err.message.includes("nothing to send"),
    );
  });
});

test("a symlinked spelling of the root still resolves keys written through the real path", () => {
  withRoot((root) => {
    const alias = `${root}-alias`;
    symlinkSync(root, alias);
    try {
      const { body, skipped } = build(fixtureFor(root), alias);
      assert.equal(skipped, 0);
      assert.deepEqual(Object.keys(body.coverage).sort(), ["src/empty.js", "src/plain.js", "src/shapes.js"]);
    } finally {
      rmSync(alias, { force: true });
    }
  });
});

test("an empty report is valid and sends no files", () => {
  withRoot((root) => {
    const { body, skipped } = build("{}", root);
    assert.deepEqual(body.coverage, {});
    assert.equal(skipped, 0);
  });
});

test("commit_sha is sent, and ci_run_id only when there is one", () => {
  withRoot((root) => {
    const without = build(fixtureFor(root), root).body;
    assert.equal(without.commit_sha, SHA);
    assert.ok(!("ci_run_id" in without));
    assert.equal(build(fixtureFor(root), root, "17442").body.ci_run_id, "17442");
  });
});

test("the body carries only what the platform accepts: lines (ints/null) and branches [{coverage}]", () => {
  withRoot((root) => {
    for (const file of Object.values(build(fixtureFor(root), root).body.coverage)) {
      assert.deepEqual(Object.keys(file).filter((k) => k !== "lines" && k !== "branches"), []);
      for (const hit of file.lines) assert.ok(hit === null || (Number.isInteger(hit) && hit >= 0));
      for (const arm of file.branches ?? []) assert.deepEqual(Object.keys(arm), ["coverage"]);
    }
  });
});

// --- refusals, by name ------------------------------------------------------

function refusal(text: string, root: string): string {
  try {
    build(text, root);
  } catch (err) {
    assert.ok(err instanceof UnusableCoverage, String(err));
    return err.message;
  }
  assert.fail("expected the input to be refused");
}

test("input that is not JSON is refused", () => {
  withRoot((root) => assert.match(refusal("{nope", root), /^the file is not valid JSON \(/));
});

test("non-object JSON is refused, naming what it is", () => {
  withRoot((root) => {
    assert.match(refusal("[]", root), /the file is an array of JSON, and an Istanbul coverage-final\.json is an object/);
    assert.match(refusal("42", root), /the file is a number of JSON/);
    assert.match(refusal("null", root), /the file is null of JSON/);
  });
});

test("SimpleCov's coverage.json is refused as itself, not half-translated", () => {
  withRoot((root) => {
    const simplecov = JSON.stringify({
      meta: { simplecov_version: "0.22.0" },
      coverage: { [`${root}/app/user.rb`]: { lines: [null, 1, 0], branches: [{ coverage: 1 }] } },
    });
    assert.match(refusal(simplecov, root), /this is SimpleCov's coverage\.json, not an Istanbul coverage-final\.json/);
  });
});

test("a SimpleCov-shaped entry (lines, no statementMap) is refused by name with its path", () => {
  withRoot((root) => {
    const message = refusal(JSON.stringify({ [`${root}/a.rb`]: { lines: [1, null] } }), root);
    assert.match(message, new RegExp(`${root}/a\\.rb: the entry has \`lines\` and no \`statementMap\``));
    assert.match(message, /SimpleCov/);
  });
});

test("an entry missing statementMap or s is refused, and so is a non-object entry", () => {
  withRoot((root) => {
    const key = `${root}/a.js`;
    assert.match(refusal(JSON.stringify({ [key]: { s: {} } }), root), /a\.js: the entry has no `statementMap` and `s` objects/);
    assert.match(refusal(JSON.stringify({ [key]: { statementMap: {} } }), root), /no `statementMap` and `s` objects/);
    assert.match(refusal(JSON.stringify({ [key]: [] }), root), /a\.js: the entry is an array, not an object/);
    assert.match(refusal(JSON.stringify({ [key]: 7 }), root), /the entry is a number/);
  });
});

test("malformed statement and branch data is refused naming the entry", () => {
  withRoot((root) => {
    const key = `${root}/a.js`;
    const noLine = { statementMap: { 0: { start: {} } }, s: { 0: 1 } };
    assert.match(refusal(JSON.stringify({ [key]: noLine }), root), /statementMap\[0\] has no start line/);
    const noHit = { statementMap: { 0: { start: { line: 1 } } }, s: {} };
    assert.match(refusal(JSON.stringify({ [key]: noHit }), root), /s\[0\] is not a hit count/);
    const noB = { statementMap: {}, s: {}, branchMap: { 0: {} } };
    assert.match(refusal(JSON.stringify({ [key]: noB }), root), /a `branchMap` and no `b` object/);
    const badB = { statementMap: {}, s: {}, branchMap: { 0: {} }, b: { 0: ["x"] } };
    assert.match(refusal(JSON.stringify({ [key]: badB }), root), /b\[0\] is not an array of hit counts/);
  });
});

test("two keys that name one file are refused rather than one silently replacing the other", () => {
  withRoot((root) => {
    const one = JSON.parse(entry(root, "a.js", [[1, 1]])) as Record<string, unknown>;
    const doc = { ...one, [`${root}/./a.js`]: Object.values(one)[0] };
    assert.match(refusal(JSON.stringify(doc), root), /are the same file \(a\.js\)/);
  });
});

test("a relative key is read against the working directory", () => {
  withRoot((root) => {
    const text = JSON.stringify({ "src/a.js": JSON.parse(entry(root, "src/a.js", [[1, 1]]))[`${root}/src/a.js`] });
    const { body } = buildCoveragePayload(text, { commitSha: SHA, ciRunId: null, pathRoot: root, cwd: root });
    assert.deepEqual(Object.keys(body.coverage), ["src/a.js"]);
  });
});

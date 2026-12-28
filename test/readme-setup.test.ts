import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

// Seal for SPGD-2195: the README opens with a short `## Setup` block — two
// variables, one ingest key, one answered example — before Status / Install,
// mirroring specguard-mcp's `describe("the Setup section")` and the server's
// `/docs/integrate#setup`. Detail stays below it, in Install / The reporter.
//
// The compiled test runs from .test-build/test/, so the package root is two
// levels up (the house README-seal pattern, test/readme-intent-claims.test.ts).
const here = dirname(fileURLToPath(import.meta.url));
const README = readFileSync(join(here, "..", "..", "README.md"), "utf8");

const SETUP_HEADING = "## Setup";

/** Smallest line count that fits the block today, with slack — not a count to keep in prose. */
const MAX_SETUP_LINES = 30;

/** The first `## ` heading of a README (a `###` is not one). */
function firstSecondLevelHeading(readme: string): string | undefined {
  return readme.split("\n").find((line) => /^## /.test(line));
}

/**
 * The Setup section body, or throws when the heading is absent: from the line
 * after `## Setup` to the next `## ` heading or the `---` rule that closes the
 * front door.
 */
function setupBody(readme: string): string[] {
  const lines = readme.split("\n");
  const start = lines.indexOf(SETUP_HEADING);
  if (start === -1) throw new Error(`README.md has no "${SETUP_HEADING}" heading`);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^## /.test(line) || line.trim() === "---");
  return end === -1 ? rest : rest.slice(0, end);
}

/** Every check the Setup section must pass; throws on the first violation. */
function checkSetup(readme: string): void {
  assert.equal(
    firstSecondLevelHeading(readme),
    SETUP_HEADING,
    `the first "## " heading must be "${SETUP_HEADING}"`,
  );
  const body = setupBody(readme);
  const text = body.join("\n");
  for (const needle of [
    "SPECGUARD_ENDPOINT",
    "SPECGUARD_API_KEY",
    "latest_run.slowest_examples",
    "sgk_",
    "sga_",
  ]) {
    assert.ok(text.includes(needle), `the Setup section must name ${needle}`);
  }
  for (const variable of ["SPECGUARD_USER_API_KEY", "SPECGUARD_AGENT_API_KEY"]) {
    assert.ok(!text.includes(variable), `the Setup section must not mention ${variable}`);
  }
  assert.ok(
    body.length <= MAX_SETUP_LINES,
    `the Setup section is ${body.length} lines; keep it under ${MAX_SETUP_LINES} — detail belongs in Install and The reporter`,
  );
}

test("SPGD-2195: the README opens with a short Setup block that names the two variables, one key and the answered example", () => {
  checkSetup(README);
});

test("SPGD-2195: the Setup block comes before Status and Install", () => {
  const lines = README.split("\n");
  const setup = lines.indexOf(SETUP_HEADING);
  assert.notEqual(setup, -1);
  for (const later of ["## Status", "## Install", "## The reporter"]) {
    const index = lines.indexOf(later);
    assert.notEqual(index, -1, `README.md has no "${later}" heading to order against`);
    assert.ok(setup < index, `"${SETUP_HEADING}" must precede "${later}"`);
  }
});

test("SPGD-2195: the Setup block names no variable beyond the two exports and the repository picker", () => {
  const text = setupBody(README).join("\n");
  const variables = new Set(text.match(/SPECGUARD_[A-Z_]+/g) ?? []);
  assert.deepEqual([...variables].sort(), [
    "SPECGUARD_API_KEY",
    "SPECGUARD_ENDPOINT",
    "SPECGUARD_REPOSITORY_ID",
  ]);
});

test("SPGD-2195: negative controls — a README without the Setup heading or the answer path fails the check", () => {
  // Control: the checker accepts the real README, so the failures below are
  // caused by the edit and not by a locator that never matched.
  assert.doesNotThrow(() => checkSetup(README));

  const withoutHeading = README.replace(SETUP_HEADING, "## Quick start");
  assert.notEqual(withoutHeading, README, "the heading edit must change the README");
  assert.throws(() => checkSetup(withoutHeading));

  const withoutAnswer = README.split("latest_run.slowest_examples").join("latest_run.something_else");
  assert.notEqual(withoutAnswer, README, "the answer-path edit must change the README");
  assert.throws(() => checkSetup(withoutAnswer));

  const tooLong = README.replace(
    SETUP_HEADING,
    `${SETUP_HEADING}\n${"filler line\n".repeat(MAX_SETUP_LINES)}`,
  );
  assert.throws(() => checkSetup(tooLong));
});

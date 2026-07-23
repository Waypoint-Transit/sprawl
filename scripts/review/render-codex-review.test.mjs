#!/usr/bin/env node

import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

const script = path.resolve(import.meta.dirname, "render-codex-review.mjs");
const headSha = "a".repeat(40);
const fingerprint = "b".repeat(64);

function validPayload() {
  return {
    system_context_mermaid: "flowchart LR\n  A[Client] --> B[Relay]",
    reviewer_dispositions: [
      {
        reviewer: "Correctness",
        disposition: "blocker",
        explanation: "Kept the transaction bug.",
      },
    ],
    blockers: [
      {
        title: "Transaction can commit partial state",
        location: "crates/buzz-db/src/events.rs:42",
        summary: "The new write is outside the transaction.",
        guidance: "Move both writes into one transaction.",
        user_impact: "Users can see incomplete event state.",
        verdict: "blocker",
        complexity: "simple",
      },
    ],
    fast_follows: [],
    nit_follow_ups: [],
    suggested_tests: ["Integration: roll back both writes when the second fails."],
    merge_safety_score: 2,
    score_reason: "A data-integrity blocker remains.",
    reviewer_summary: "Fix the transaction boundary before merging.",
    inline_comments: [
      {
        path: "crates/buzz-db/src/events.rs",
        line: 42,
        body: "**[Blocker]** Keep the writes in one transaction.",
      },
    ],
  };
}

test("renders validated review markdown, inline comments, and outputs", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "sprawl-review-"));
  const githubOutput = path.join(directory, "github-output.txt");
  const result = spawnSync(
    process.execPath,
    [
      script,
      "--head-sha",
      headSha,
      "--diff-fingerprint",
      fingerprint,
      "--github-output",
      githubOutput,
    ],
    {
      cwd: directory,
      input: JSON.stringify(validPayload()),
      encoding: "utf8",
    },
  );

  assert.equal(result.status, 0, result.stderr);
  const markdown = await readFile(path.join(directory, "consolidated-review.md"), "utf8");
  assert.match(markdown, /codex-consolidated-review sha:a{40}/);
  assert.match(markdown, /#### Transaction can commit partial state/);
  assert.match(markdown, /Score: 2/);

  const comments = JSON.parse(
    await readFile(path.join(directory, "inline-comments.json"), "utf8"),
  );
  assert.equal(comments.length, 1);

  const outputs = await readFile(githubOutput, "utf8");
  assert.match(outputs, /blocker_count=1/);
  assert.match(outputs, /state=failure/);
});

test("rejects a blocker with a non-blocking verdict", async () => {
  const payload = validPayload();
  payload.blockers[0].verdict = "fast follow";
  const result = spawnSync(
    process.execPath,
    [
      script,
      "--head-sha",
      headSha,
      "--diff-fingerprint",
      fingerprint,
    ],
    {
      input: JSON.stringify(payload),
      encoding: "utf8",
    },
  );

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /invalid verdict/);
});

test("rejects a safe score while blockers remain", () => {
  const payload = validPayload();
  payload.merge_safety_score = 4;
  const result = spawnSync(
    process.execPath,
    [
      script,
      "--head-sha",
      headSha,
      "--diff-fingerprint",
      fingerprint,
    ],
    {
      input: JSON.stringify(payload),
      encoding: "utf8",
    },
  );

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /score of 1 or 2/);
});

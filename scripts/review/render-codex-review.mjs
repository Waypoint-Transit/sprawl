#!/usr/bin/env node

import { readFile, writeFile } from "node:fs/promises";
import process from "node:process";

const FINDING_KEYS = [
  "title",
  "location",
  "summary",
  "guidance",
  "user_impact",
  "verdict",
  "complexity",
];

function parseArgs(argv) {
  const args = {
    diffFingerprint: "",
    githubOutput: "",
    headSha: "",
  };

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    const value = argv[index + 1];
    if (token === "--head-sha" && value) args.headSha = value;
    else if (token === "--diff-fingerprint" && value) args.diffFingerprint = value;
    else if (token === "--github-output" && value) args.githubOutput = value;
    else throw new Error(`Unexpected or incomplete argument: ${token}`);
    index += 1;
  }

  if (!/^[0-9a-f]{40}$/.test(args.headSha)) {
    throw new Error("--head-sha must be a 40-character lowercase commit SHA");
  }
  if (!/^[0-9a-f]{64}$/.test(args.diffFingerprint)) {
    throw new Error("--diff-fingerprint must be a 64-character lowercase SHA-256");
  }
  return args;
}

function parseJson(raw) {
  const trimmed = raw.trim();
  const withoutFence = trimmed
    .replace(/^```(?:json)?\s*/u, "")
    .replace(/\s*```$/u, "");
  return JSON.parse(withoutFence);
}

function requireString(value, field) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${field} must be a non-empty string`);
  }
}

function validateFinding(finding, bucket, index) {
  if (!finding || typeof finding !== "object" || Array.isArray(finding)) {
    throw new Error(`${bucket}[${index}] must be an object`);
  }
  for (const key of FINDING_KEYS) {
    if (!(key in finding)) throw new Error(`${bucket}[${index}] is missing ${key}`);
  }
  for (const key of ["title", "summary", "guidance", "user_impact", "verdict"]) {
    requireString(finding[key], `${bucket}[${index}].${key}`);
  }
  if (finding.location !== null) {
    requireString(finding.location, `${bucket}[${index}].location`);
  }

  const allowedVerdicts = {
    blockers: new Set(["blocker", "needs human review"]),
    fast_follows: new Set(["fast follow"]),
    nit_follow_ups: new Set(["nit/follow-up"]),
  };
  if (!allowedVerdicts[bucket].has(finding.verdict)) {
    throw new Error(`${bucket}[${index}] has an invalid verdict`);
  }

  if (bucket === "nit_follow_ups") {
    if (finding.complexity !== null) {
      throw new Error(`${bucket}[${index}].complexity must be null`);
    }
  } else if (!["simple", "not simple"].includes(finding.complexity)) {
    throw new Error(`${bucket}[${index}].complexity is invalid`);
  }
}

function validatePayload(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Consolidated review must be a JSON object");
  }

  for (const key of ["system_context_mermaid", "score_reason", "reviewer_summary"]) {
    requireString(payload[key], key);
  }
  for (const key of [
    "reviewer_dispositions",
    "blockers",
    "fast_follows",
    "nit_follow_ups",
    "suggested_tests",
    "inline_comments",
  ]) {
    if (!Array.isArray(payload[key])) throw new Error(`${key} must be an array`);
  }
  if (!Number.isInteger(payload.merge_safety_score) ||
      payload.merge_safety_score < 1 ||
      payload.merge_safety_score > 5) {
    throw new Error("merge_safety_score must be an integer from 1 through 5");
  }
  if (payload.suggested_tests.length > 4) {
    throw new Error("suggested_tests cannot contain more than four items");
  }
  payload.suggested_tests.forEach((suggestion, index) => {
    requireString(suggestion, `suggested_tests[${index}]`);
  });

  for (const bucket of ["blockers", "fast_follows", "nit_follow_ups"]) {
    payload[bucket].forEach((finding, index) => validateFinding(finding, bucket, index));
  }
  if (payload.blockers.length > 0 && payload.merge_safety_score > 2) {
    throw new Error("reviews with blockers must have a merge_safety_score of 1 or 2");
  }
  if (payload.blockers.length === 0 && payload.merge_safety_score < 3) {
    throw new Error("reviews without blockers must have a merge_safety_score of 3 through 5");
  }
  const allowedDispositions = new Set([
    "blocker",
    "fast follow",
    "nit/follow-up",
    "merged",
    "dropped",
  ]);
  payload.reviewer_dispositions.forEach((item, index) => {
    requireString(item?.reviewer, `reviewer_dispositions[${index}].reviewer`);
    requireString(item?.disposition, `reviewer_dispositions[${index}].disposition`);
    requireString(item?.explanation, `reviewer_dispositions[${index}].explanation`);
    if (!allowedDispositions.has(item.disposition)) {
      throw new Error(`reviewer_dispositions[${index}].disposition is invalid`);
    }
  });
  payload.inline_comments.forEach((item, index) => {
    requireString(item?.path, `inline_comments[${index}].path`);
    requireString(item?.body, `inline_comments[${index}].body`);
    if (!Number.isInteger(item?.line) || item.line < 1) {
      throw new Error(`inline_comments[${index}].line must be a positive integer`);
    }
  });
}

function renderFinding(finding, includeComplexity) {
  const lines = [`#### ${finding.title}`];
  if (finding.location) lines.push(`- Location: ${finding.location}`);
  if (includeComplexity) lines.push(`- Complexity: ${finding.complexity}`);
  lines.push(
    `- Verdict: ${finding.verdict}`,
    `- Summary: ${finding.summary}`,
    `- Guidance: ${finding.guidance}`,
    `- User impact: ${finding.user_impact}`,
  );
  return lines.join("\n");
}

function renderSection(title, findings, emptyText, includeComplexity) {
  const body = findings.length > 0
    ? findings.map((finding) => renderFinding(finding, includeComplexity)).join("\n\n")
    : emptyText;
  return `### ${title}\n\n${body}`;
}

function renderMarkdown(payload, args) {
  const dispositions = payload.reviewer_dispositions.length > 0
    ? payload.reviewer_dispositions
      .map((item) => `- **${item.reviewer} — ${item.disposition}:** ${item.explanation}`)
      .join("\n")
    : "- No substantive specialist findings.";
  const tests = payload.suggested_tests.length > 0
    ? payload.suggested_tests
      .map((test) => `- ${test.length > 800 ? `${test.slice(0, 797)}...` : test}`)
      .join("\n")
    : "No additional high-value tests suggested.";

  const reviewPayload = {
    blockers: payload.blockers,
    fast_follows: payload.fast_follows,
    nit_follow_ups: payload.nit_follow_ups,
    merge_safety_score: payload.merge_safety_score,
  };

  return [
    "<!-- codex-consolidated-review -->",
    `<!-- codex-consolidated-review sha:${args.headSha} -->`,
    `<!-- codex-consolidated-review diff:${args.diffFingerprint} -->`,
    "## Consolidated Codex Review",
    "",
    "<details><summary>System context</summary>",
    "",
    "```mermaid",
    payload.system_context_mermaid.trim(),
    "```",
    "",
    "</details>",
    "",
    "<details><summary>Reviewer dispositions</summary>",
    "",
    dispositions,
    "",
    "</details>",
    "",
    renderSection("Blockers", payload.blockers, "No blockers.", true),
    "",
    renderSection("Fast follows", payload.fast_follows, "No fast follows.", true),
    "",
    renderSection("Nit/follow-ups", payload.nit_follow_ups, "No nit/follow-ups.", false),
    "",
    "### Review payload",
    "",
    "```json",
    JSON.stringify(reviewPayload, null, 2),
    "```",
    "",
    "### Suggested tests (non-blocking)",
    "",
    tests,
    "",
    "### Merge Safety Score",
    "",
    `Score: ${payload.merge_safety_score}`,
    "",
    payload.score_reason,
    "",
    "### Reviewer summary",
    "",
    payload.reviewer_summary,
    "",
  ].join("\n");
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const payload = parseJson(await readStdin());
  validatePayload(payload);

  await writeFile("consolidated-review.md", renderMarkdown(payload, args), "utf8");
  await writeFile(
    "inline-comments.json",
    `${JSON.stringify(payload.inline_comments, null, 2)}\n`,
    "utf8",
  );

  const blockerCount = payload.blockers.length;
  const state = blockerCount > 0 ? "failure" : "success";
  const description = blockerCount > 0
    ? `${blockerCount} Codex blocker${blockerCount === 1 ? "" : "s"}; score ${payload.merge_safety_score}/5`
    : `No Codex blockers; score ${payload.merge_safety_score}/5`;

  if (args.githubOutput) {
    await writeFile(
      args.githubOutput,
      [
        `blocker_count=${blockerCount}`,
        `score=${payload.merge_safety_score}`,
        `state=${state}`,
        `description=${description}`,
        "",
      ].join("\n"),
      { encoding: "utf8", flag: "a" },
    );
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});

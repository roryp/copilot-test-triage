#!/usr/bin/env node
import {appendFile, readFile} from "node:fs/promises";
import {createClient} from "./copilot.js";
import {annotations, decisionModel, parseJUnit, summary, triage, withSource} from "./triage.js";

// Triage is advisory, so this always exits 0: the test step has already failed the build.
const reports = process.argv.length > 2 ? process.argv.slice(2) : ["junit.xml"];
const model = process.env.TRIAGE_MODEL || decisionModel;

let total = 0;
let failures = [];
for (const report of reports) {
  try {
    const parsed = parseJUnit(await readFile(report, "utf8"));
    total += parsed.total;
    failures.push(...parsed.failures);
  } catch {
    console.log(`No test report at ${report}. Treat this as a test runner or setup failure, not a failed test.`);
  }
}
if (!failures.length) {
  if (total) console.log("No failed tests to triage.");
  process.exit(0);
}
failures = failures.map((failure, i) => ({...failure, id: `F${i + 1}`}));

const client = createClient();
let results;
try {
  await client.start();
  console.log(`Copilot runtime ${(await client.getStatus()).version}`);
  results = await triage(client, {total, failures: withSource(failures)}, {model});
} catch (error) {
  results = failures.map(failure => ({...failure, cause: "unavailable", note: error.message}));
} finally {
  await client.stop().catch(() => {});
}

const markdown = summary(results, {total, model});
console.log(markdown);
if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
if (process.env.GITHUB_ACTIONS === "true") console.log(annotations(results).join("\n"));

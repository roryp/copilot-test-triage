import {readFileSync} from "node:fs";
import {homedir} from "node:os";
import {basename, isAbsolute, relative, resolve} from "node:path";
import {pathToFileURL} from "node:url";

export const decisionModel = "microsoft-decision-1-1";

export const causes = [
  {value: "regression", label: "Application regression",
    description: "The application code under test is wrong, so it no longer does what the test expects."},
  {value: "test-issue", label: "Test or fixture issue",
    description: "The test itself is wrong: a bad expectation, fixture, mock or setup."},
  {value: "environment", label: "Environment or dependency issue",
    description: "The test environment is wrong: a missing environment variable, service, file, network access, permission or tool version."},
  {value: "unclear", label: "Insufficient evidence",
    description: "The failure details are not enough to tell."}
];
const options = causes.map(({value, description}) => ({value, description}));

// JUnit XML

const ATTRIBUTES = String.raw`((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*`;
const TOKEN = new RegExp(String.raw`<testsuite\b${ATTRIBUTES}(/?)>|</testsuite\s*>|<testcase\b${ATTRIBUTES}(?:/>|>([\s\S]*?)</testcase\s*>)`, "g");
const PROBLEM = new RegExp(String.raw`<(failure|error)\b${ATTRIBUTES}(?:/>|>([\s\S]*?)</\1\s*>)`);
const ENTITIES = {lt: "<", gt: ">", amp: "&", quot: "\"", apos: "'"};

function decode(text) {
  return text.replace(/&(?:#x([\da-f]+)|#(\d+)|(\w+));/gi, (match, hex, dec, name) => {
    if (name) return ENTITIES[name] ?? match;
    const code = hex ? parseInt(hex, 16) : Number(dec);
    return code <= 0x10ffff ? String.fromCodePoint(code) : match;
  });
}

function attributes(source = "") {
  const result = {};
  for (const [, name, double, single] of source.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g))
    result[name] = decode(double ?? single);
  return result;
}

/** Reads failed and errored test cases from JUnit XML written by most test runners. */
export function parseJUnit(xml) {
  // Escape CDATA first so tags inside logs or stack traces are never read as elements.
  const source = xml
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, text) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;"))
    .replace(/<!--[\s\S]*?-->/g, "");
  const suites = [];
  const failures = [];
  let total = 0;
  for (const [token, suite, selfClosing, testcase, body = ""] of source.matchAll(TOKEN)) {
    if (token.startsWith("</")) suites.pop();
    else if (suite !== undefined) {
      if (!selfClosing) suites.push(attributes(suite).name);
    } else {
      total++;
      const problem = body.match(PROBLEM);
      if (problem) failures.push(failure(failures.length + 1, attributes(testcase), suites, problem));
    }
  }
  return {total, failures};
}

function failure(index, test, suites, [, kind, problemAttributes, text = ""]) {
  const problem = attributes(problemAttributes);
  const raw = decode(text);
  const file = test.file && repoPath(test.file);
  const line = Number(test.line) || Number(file && raw.match(new RegExp(`${escapeRegExp(basename(file))}:(\\d+)`))?.[1]) || undefined;
  return {
    id: `F${index}`,
    test: redact(test.name ?? "(unnamed test)"),
    suite: redact(suites.filter(Boolean).join(" > ")) || undefined,
    classname: test.classname && redact(test.classname),
    file, line, kind,
    type: problem.type,
    message: clean(problem.message ?? test.failure ?? raw.split("\n")[0], 6, 500),
    details: clean(raw, 30, 2000)
  };
}

function repoPath(file) {
  const path = relative(process.cwd(), file);
  return (path && !path.startsWith("..") && !isAbsolute(path) ? path : redact(file)).replaceAll("\\", "/");
}

/** Adds the failing line of test code when the test file is in this checkout. */
export function withSource(failures, root = process.cwd()) {
  return failures.map(failure => {
    const path = resolve(root, failure.file ?? "");
    const inside = relative(root, path);
    if (!failure.file || !failure.line || !inside || inside.startsWith("..") || isAbsolute(inside)) return failure;
    try {
      const line = readFileSync(path, "utf8").split(/\r?\n/)[failure.line - 1]?.trim();
      return line ? {...failure, source: redact(line).slice(0, 300)} : failure;
    } catch {
      return failure;
    }
  });
}

// Redaction and trimming

const escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const SECRETS = [
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,})/g, "[REDACTED]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED]"],
  [/\b(Bearer\s+)[\w.~+/-]+=*/gi, "$1[REDACTED]"],
  [/\b([\w-]*(?:password|passwd|secret|token|api[_-]?key)["']?\s*[:=]\s*["']?)[^\s"',;]+/gi, "$1[REDACTED]"],
  [/(\/\/[^/\s:@]+:)[^@\s/]+@/g, "$1[REDACTED]@"]
];

function localPaths() {
  const flags = process.platform === "win32" ? "gi" : "g";
  return [[process.cwd(), "."], [homedir(), "~"]].filter(([dir]) => dir.length > 3).flatMap(([dir, label]) =>
    [pathToFileURL(dir).href, dir, dir.replaceAll("\\", "/")].map(form => [new RegExp(escapeRegExp(form), flags), label]));
}

/** Hides tokens, passwords and local paths before anything leaves the machine. */
export function redact(text) {
  let result = String(text);
  for (const [pattern, replacement] of [...localPaths(), ...SECRETS]) result = result.replace(pattern, replacement);
  return result;
}

// Stack frames from the runtime and test framework rarely help explain a failure.
const NOISE = /^\s*at (?:.*\()?(?:node:|java\.base\/|jdk\.internal\.|org\.junit\.|org\.apache\.maven\.surefire\.)/;

function clean(text, maxLines, maxChars) {
  return redact(text).split(/\r?\n/).map(line => line.trimEnd()).filter(line => !NOISE.test(line))
    .join("\n").replace(/\n{3,}/g, "\n\n").trim()
    .split("\n").slice(0, maxLines).join("\n").slice(0, maxChars);
}

// Decision API

export function buildRequest(failures, {model = decisionModel, total, failed = failures.length, timeoutMs = 30000} = {}) {
  return {
    model,
    context: {kind: "json", value: {
      run: {tests: total ?? failed, failed},
      failures: failures.map(({id, test, suite, classname, file, source, kind, type, message, details}) =>
        ({id, test, suite, classname, file, source, kind, type, message, details}))
    }},
    questions: failures.map(({id, test}) => ({
      kind: "choice", name: id, options,
      instructions: `What most likely caused failed test ${id} ("${test}")?`
    })),
    timeoutMs
  };
}

function fits(request, limits) {
  const bytes = Buffer.byteLength(JSON.stringify(request));
  // Assume about three bytes per token, which errs on the safe side for stack traces.
  const tokens = Buffer.byteLength(JSON.stringify(request.context)) / 3;
  return bytes <= (limits.maxRequestBytes ?? Infinity) &&
    tokens <= (limits.contextPlusQuestionTokens ?? Infinity) * 0.9;
}

function batches(failures, limits, settings) {
  const queue = [];
  for (let i = 0; i < failures.length; i += limits.maxQuestions) queue.push(failures.slice(i, i + limits.maxQuestions));
  const ready = [];
  while (queue.length) {
    const batch = queue.shift();
    if (batch.length > 1 && !fits(buildRequest(batch, settings), limits)) {
      const half = Math.ceil(batch.length / 2);
      queue.unshift(batch.slice(0, half), batch.slice(half));
    } else ready.push(batch);
  }
  return ready;
}

// Decision API failures are JSON-RPC errors whose data.kind says why, for example "timeout".
const reason = error => error?.data?.kind ?? error?.message ?? String(error);
const unavailable = (failure, note) => ({...failure, cause: "unavailable", note});

function readAnswer(answer, name) {
  if (answer?.name !== name) return {cause: "unavailable", note: "missing answer"};
  if (answer.kind === "refused") return {cause: "unavailable", note: "refused"};
  if (answer.kind !== "choice" || !causes.some(cause => cause.value === answer.value))
    return {cause: "unavailable", note: "invalid answer"};
  const p = answer.probabilities?.find(option => option.value === answer.value)?.probability;
  const probability = Number.isFinite(p) && p >= 0 && p <= 1 ? p : undefined;
  return answer.tied ? {cause: "unclear", probability, note: "tied"} : {cause: answer.value, probability};
}

async function ask(client, batch, settings) {
  let result;
  try {
    result = await client.rpc.decisions.ask(buildRequest(batch, settings));
  } catch (error) {
    return batch.map(failure => unavailable(failure, reason(error)));
  }
  if (result?.model !== settings.model) return batch.map(failure => unavailable(failure, `unexpected model ${result?.model}`));
  return batch.map((failure, i) => ({...failure, ...readAnswer(result.answers?.[i], failure.id)}));
}

/** Suggests a likely cause for each failure. Never throws: problems become "unavailable". */
export async function triage(client, {total, failures}, {model = decisionModel, timeoutMs = 30000} = {}) {
  if (!failures.length) return [];
  let models;
  try {
    ({decisionModels: models} = await client.rpc.models.list({}));
  } catch (error) {
    return failures.map(failure => unavailable(failure, reason(error)));
  }
  // The list is absent when the runtime or account doesn't have the Decision API.
  if (!models) return failures.map(failure => unavailable(failure, "Decision API not enabled"));
  const limits = models.find(info => info.id === model)?.limits;
  if (!limits) {
    const available = models.map(info => info.id).join(", ") || "none";
    return failures.map(failure => unavailable(failure, `${model} is not available; decision models: ${available}`));
  }
  const settings = {model, total, failed: failures.length, timeoutMs};
  const results = [];
  for (const batch of batches(failures, limits, settings)) results.push(...await ask(client, batch, settings));
  return results;
}

// Reporting

const label = cause => causes.find(c => c.value === cause)?.label ?? "Triage unavailable";
const percent = probability => probability === undefined ? "-" : `${Math.round(probability * 100)}%`;
const describe = result => label(result.cause) + (result.note ? ` (${result.note})` : "");

export function summary(results, {total, model = decisionModel} = {}) {
  const cell = text => String(text).replace(/\s+/g, " ").replaceAll("|", "\\|");
  const outcome = results.every(result => result.cause === "unavailable")
    ? `Triage with \`${model}\` was unavailable.` : `\`${model}\` suggests where to look first.`;
  return [
    "### Test triage",
    "",
    `${results.length} of ${total ?? results.length} tests failed. ${outcome} The test run still decides pass or fail.`,
    "",
    "| Failed test | Suggested cause | Probability |",
    "|---|---|---:|",
    ...results.map(result => `| ${cell(result.test)} | ${cell(describe(result))} | ${percent(result.probability)} |`),
    ""
  ].join("\n");
}

const escapeData = text => String(text).replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
const escapeProperty = text => escapeData(text).replaceAll(":", "%3A").replaceAll(",", "%2C");

/** GitHub Actions notices, shown next to each failed test. */
export function annotations(results) {
  return results.map(result => {
    const properties = [
      result.file && `file=${escapeProperty(result.file)}`,
      result.line && `line=${result.line}`,
      `title=${escapeProperty(result.cause === "unavailable" ? "Triage unavailable" : `Triage: ${label(result.cause)}`)}`
    ].filter(Boolean).join(",");
    const odds = result.probability === undefined ? "" : ` (${percent(result.probability)})`;
    return `::notice ${properties}::${escapeData(`${result.test}: ${describe(result)}${odds}. Advisory only; the test result decides pass or fail.`)}`;
  });
}

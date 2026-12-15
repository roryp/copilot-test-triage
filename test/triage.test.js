import {test} from "node:test";
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {readFileSync} from "node:fs";
import {homedir} from "node:os";
import {join} from "node:path";
import {fileURLToPath, pathToFileURL} from "node:url";
import {annotations, buildRequest, causes, parseJUnit, redact, summary, triage, withSource} from "../src/triage.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const model = "microsoft-decision-1-1";
const limits = {maxQuestions: 32, minOptions: 2, maxOptions: 10, maxRequestBytes: 262144, contextPlusQuestionTokens: 32768};

// Drop the runner's own context so a nested `node --test` uses its reporters.
function node(...args) {
  const env = {...process.env};
  delete env.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, args, {cwd: root, encoding: "utf8", env});
}

function fakeClient(answer, modelLimits = limits, answeredBy = model) {
  const requests = [];
  return {
    requests,
    rpc: {
      models: {list: async () => ({models: [], decisionModels: [{id: model, limits: modelLimits}]})},
      decisions: {ask: async request => {
        requests.push(request);
        return {model: answeredBy, answers: request.questions.map(answer), latencyMs: 1};
      }}
    }
  };
}

const choice = (value, probability = 0.9, tied = false) => question => ({
  kind: "choice", name: question.name, value, tied, confidence: 0.8,
  probabilities: causes.map(cause => ({value: cause.value, probability: cause.value === value ? probability : (1 - probability) / 3}))
});

const failing = (count, details = "AssertionError: boom") => Array.from({length: count}, (_, i) =>
  ({id: `F${i + 1}`, test: `test ${i + 1}`, file: "example/cart.test.js", kind: "failure", message: "boom", details}));

test("parseJUnit reads failures from Node's JUnit reporter", () => {
  const run = node("--test", "--test-reporter=junit", "example/cart.test.js");
  assert.equal(run.status, 1);
  const {total, failures} = parseJUnit(run.stdout);
  assert.equal(total, 4);
  assert.deepEqual(failures.map(({id, test, file, line}) => [id, test, file, line]), [
    ["F1", "applyDiscount takes 10% off a 200 total", "example/cart.test.js", 12],
    ["F2", "formatPrice always shows two decimals", "example/cart.test.js", 16],
    ["F3", "chargesUrl points at the payment gateway", "example/cart.test.js", 20]
  ]);
  assert.match(failures[0].message, /190 !== 180/);
  assert.match(failures[0].details, /actual: 190/);
  assert.doesNotMatch(failures[0].details, /node:internal|file:\/\//);
  assert.match(failures[2].details, /PAYMENT_GATEWAY_URL is not set/);
  assert.deepEqual(withSource(failures, root).map(f => f.source), [
    "assert.equal(applyDiscount(200, 10), 180);",
    "assert.equal(formatPrice(550), \"$5.5\");",
    "assert.match(chargesUrl(), /\\/v1\\/charges$/);"
  ]);
  assert.equal(withSource([{file: "example/../../package.json", line: 1}], join(root, "example"))[0].source, undefined);
});

test("parseJUnit reads Surefire reports with CDATA, entities and errors", () => {
  const {total, failures} = parseJUnit(readFileSync(join(root, "test", "fixtures", "surefire.xml"), "utf8"));
  assert.equal(total, 4);
  assert.deepEqual(failures.map(({test, suite, kind, type, message}) => [test, suite, kind, type, message]), [
    ["appliesDiscount", "com.shop.CartTest", "failure", "org.opentest4j.AssertionFailedError", "expected: <180> but was: <190>"],
    ["loadsTaxRates", "com.shop.CartTest", "error", "java.net.ConnectException", "Connection refused"]
  ]);
  assert.match(failures[0].details, /CartTest\.java:21/);
  assert.doesNotMatch(failures[0].details, /org\.junit|java\.base/);
});

test("redact hides secrets and local paths", () => {
  const token = `ghp_${"a".repeat(36)}`;
  const text = redact([
    `token ${token}`, "Authorization: Bearer abc.def", "DB_PASSWORD=hunter2", "postgres://app:s3cret@db:5432/shop",
    `at ${pathToFileURL(join(root, "example", "cart.test.js")).href}:12:10`, join(homedir(), ".npmrc")
  ].join("\n"));
  for (const secret of [token, "abc.def", "hunter2", "s3cret", homedir()]) assert.ok(!text.includes(secret), secret);
  assert.match(text, /at \.\/example\/cart\.test\.js:12:10/);
  assert.match(text, /~[\\/]\.npmrc/);
});

test("triage asks one choice question per failure and reads each answer", async () => {
  const answers = {F1: choice("regression", 0.91), F2: choice("test-issue", 0.7), F3: choice("environment", 0.5, true)};
  const client = fakeClient(question => answers[question.name](question));
  const results = await triage(client, {total: 4, failures: failing(3)});
  assert.equal(client.requests.length, 1);
  const [request] = client.requests;
  assert.equal(request.model, model);
  assert.deepEqual(request.context.value.run, {tests: 4, failed: 3});
  assert.deepEqual(request.questions.map(q => [q.kind, q.name, q.options.map(o => o.value)]),
    ["F1", "F2", "F3"].map(name => ["choice", name, ["regression", "test-issue", "environment", "unclear"]]));
  assert.deepEqual(results.map(r => [r.id, r.cause, r.probability, r.note]), [
    ["F1", "regression", 0.91, undefined], ["F2", "test-issue", 0.7, undefined], ["F3", "unclear", 0.5, "tied"]]);
  assert.match(summary(results, {total: 4}), /\| test 1 \| Application regression \| 91% \|/);
});

test("triage reports unavailable instead of guessing", async () => {
  const timeout = Object.assign(new Error("Deadline passed"), {data: {kind: "timeout"}});
  const cases = [
    [fakeClient(question => ({kind: "refused", name: question.name})), {}, "refused"],
    [fakeClient(() => { throw timeout; }), {}, "timeout"],
    [fakeClient(choice("flaky")), {}, "invalid answer"],
    [fakeClient(choice("regression"), limits, "other-model"), {}, "unexpected model other-model"],
    [fakeClient(choice("regression")), {model: "missing-model"}, `missing-model is not available; decision models: ${model}`],
    [{rpc: {models: {list: async () => ({models: []})}}}, {}, "Decision API not enabled"]
  ];
  for (const [client, options, note] of cases) {
    const [result] = await triage(client, {total: 1, failures: failing(1)}, options);
    assert.deepEqual([result.cause, result.note], ["unavailable", note]);
  }
});

test("triage splits failures into requests within the model's limits", async () => {
  const byCount = fakeClient(choice("unclear"), {...limits, maxQuestions: 2});
  assert.equal((await triage(byCount, {total: 5, failures: failing(5)})).length, 5);
  assert.deepEqual(byCount.requests.map(r => r.questions.length), [2, 2, 1]);

  const large = failing(3, "x".repeat(1500));
  const maxRequestBytes = Buffer.byteLength(JSON.stringify(buildRequest(large.slice(0, 1)))) + 100;
  const bySize = fakeClient(choice("unclear"), {...limits, maxRequestBytes});
  await triage(bySize, {total: 3, failures: large});
  assert.deepEqual(bySize.requests.map(r => r.questions.length), [1, 1, 1]);
});

test("annotations escape GitHub workflow command values", () => {
  const [notice] = annotations([{test: "applyDiscount takes 10% off", file: "example/cart.test.js", line: 12,
    cause: "regression", probability: 0.91}]);
  assert.equal(notice, "::notice file=example/cart.test.js,line=12,title=Triage%3A Application regression::" +
    "applyDiscount takes 10%25 off: Application regression (91%25). Advisory only; the test result decides pass or fail.");
});

test("the CLI exits 0 when there is no report to triage", () => {
  const run = node("src/cli.js", "missing-report.xml");
  assert.equal(run.status, 0);
  assert.match(run.stdout, /No test report at missing-report\.xml/);
});

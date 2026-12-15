# Copilot test triage

When unit tests fail in CI, this sample asks a Copilot decision model whether each failure looks like
an application regression, a test issue or an environment problem. One Decision API request can label up
to 32 failed tests, so you know where to look first. The test run still decides whether the build passes.

It uses the same approach as [32Decision](https://github.com/roryp/32Decision): structured questions about
shared context through the GitHub Copilot SDK, with every answer validated and no chat session.

![Sequence diagram: the CI workflow runs the unit tests, sends only the failed tests to a triage step that calls client.rpc.decisions.ask() on Microsoft Decision 1.1, validates the answers and publishes annotations. The build stays failed.](docs/test-triage-sequence.png)

[Editable Excalidraw source](docs/test-triage-sequence.excalidraw)

## Try it

You need Node.js 24 or later and a signed-in [GitHub Copilot CLI](https://github.com/github/copilot-cli)
1.0.125 or later (tested with 1.0.125). The sample looks for `copilot` (`copilot.exe` on Windows) on
`PATH`. Set `COPILOT_CLI_PATH` to use another installation.

```sh
npm ci
npm run example   # 3 of 4 tests fail on purpose and junit.xml is written
npm run triage    # one Decision API request, which may use Copilot credits
```

Each example test fails for a different reason. `applyDiscount` has a bug, the `formatPrice` test
expects the wrong string, and `chargesUrl` needs a `PAYMENT_GATEWAY_URL` that isn't set. Live runs on
2026-12-15, locally with Copilot CLI 1.0.125 and in GitHub Actions with 1.0.127, both returned:

| Failed test | Suggested cause | Probability |
|---|---|---:|
| applyDiscount takes 10% off a 200 total | Application regression | 65% |
| formatPrice always shows two decimals | Test or fixture issue | 94% |
| chargesUrl points at the payment gateway | Environment or dependency issue | 100% |

Probabilities vary between runs. Treat them as hints, not verdicts.

## How it works

[src/triage.js](src/triage.js) works in five steps:

1. **Read JUnit XML.** Most test runners can write it, including Node.js, Maven Surefire, Gradle, pytest
   (`--junitxml`), Jest (`jest-junit`) and `dotnet test` (JUnit logger). Only failed and errored tests
   are sent. Pass several files if your runner writes one per class, for example
   `node src/cli.js target/surefire-reports/*.xml`.
2. **Clean the evidence.** Tokens, passwords and local paths are removed, and runtime stack frames are
   dropped. When the test file is in the checkout, the failing line of test code is added.
3. **Ask one question per failure.** All failures share one JSON context. Each failure gets a `choice`
   question with four options: `regression`, `test-issue`, `environment` or `unclear`. Requests stay
   within the model's limits (32 questions and 256 KB per request), so larger runs are split.
4. **Validate the answers.** Each answer must match its question and pick a known option. A tie becomes
   `unclear`. A refusal, timeout or other error becomes "triage unavailable", never a guess.
5. **Publish notes.** The script prints a table, adds it to the GitHub Actions job summary and adds a
   notice to each failed test. It always exits with 0 because the test step has already failed the build.

The request looks like this:

```js
const result = await client.rpc.decisions.ask({
  model: "microsoft-decision-1-1",
  context: {kind: "json", value: {run, failures}},
  questions: failures.map(({id, test}) => ({
    kind: "choice", name: id, options,
    instructions: `What most likely caused failed test ${id} ("${test}")?`
  })),
  timeoutMs: 30000
});
```

## Run it in GitHub Actions

The [Triage demo](.github/workflows/triage-demo.yml) workflow runs the example tests and triages the
failures. It needs a `COPILOT_GITHUB_TOKEN` repository secret: a
[fine-grained personal access token](https://github.com/settings/personal-access-tokens/new) with the
**Copilot Requests** permission. Usage is billed to the token owner's Copilot seat. Start the workflow
from the **Actions** tab. The run ends red on purpose, and the job summary shows the triage.

![Sequence diagram: a developer starts the Triage demo workflow from the Actions tab. The workflow job runs npm run example, where 3 of 4 tests fail, and installs Copilot CLI only because the tests failed. It runs npm run triage with junit.xml and the COPILOT_GITHUB_TOKEN secret. The triage step calls client.rpc.decisions.ask() on Microsoft Decision 1.1, validates the answers and returns the job summary and annotations, always exiting with 0. The run ends red.](docs/github-actions-sequence.png)

[Editable Excalidraw source](docs/github-actions-sequence.excalidraw)

The built-in `GITHUB_TOKEN` with `copilot-requests: write` isn't enough. In a test on 2026-12-15 with
Copilot CLI 1.0.127, it listed 29 chat models but no decision models. Without a working token, the
triage step reports "Triage unavailable" and the build result doesn't change.

To add triage to your own pipeline, copy `src/` and the `@microsoft/copilot-sdk` dependency. Then add
two steps that run only when the tests fail:

```yaml
permissions:
  contents: read

steps:
  # ... check out, set up Node.js 24 and install dependencies ...
  - name: Run unit tests
    run: mvn test   # any runner that writes JUnit XML
  - if: failure()
    run: |
      curl -fsSL https://gh.io/copilot-install | PREFIX="$HOME/.local" bash
      echo "$HOME/.local/bin" >> "$GITHUB_PATH"
  - if: failure()
    run: node src/cli.js target/surefire-reports/*.xml
    env:
      COPILOT_GITHUB_TOKEN: ${{ secrets.COPILOT_GITHUB_TOKEN }}
```

See [Copilot CLI in GitHub Actions](https://docs.github.com/en/copilot/concepts/agent-capabilities/agent-powered-workflows-and-operations/copilot-cli-in-github-actions)
for how tokens and billing work.

## Good to know

- The Decision API is in public preview, and each request may use Copilot credits.
- Test output can be influenced by a pull request. The model can only pick one of four labels and has no
  tools, so the worst case is a wrong label. Keep the job's permissions minimal and don't run triage on
  pull requests from forks.
- The sample uses `client.rpc.decisions.ask()` from SDK 2.0.9. The `client.decisions` helper in
  SDK 2.0.8 isn't in later releases.
- The Decision API needs Copilot CLI 1.0.125 or later. The runtime bundled with SDK 2.0.9 is 1.0.122,
  and the npm package `@github/copilot` was on 1.0.123, so the sample starts an installed CLI and CI
  installs the latest release with the official install script.
- Set `TRIAGE_MODEL=gpt-6-luna-decisions` to try the other decision model.

## Tests

`npm test` runs offline with a fake Decision API client. It covers Node.js and Surefire JUnit files,
redaction, answer validation, batching and GitHub annotations.

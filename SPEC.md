# Night crew: build spec

A team of Omega agents works through a repo's SonarQube issues and untested code overnight. Every code change is written by Tirion. Nothing is merged until SonarQube passes it.

Build this one milestone at a time. Plan first, then build. A milestone is done when its test file in `acceptance/` passes. Never edit `acceptance/` or `stand-ins/`.

## Ground rules for the builder

- Node.js 22.18 or later, TypeScript, ES modules, Vitest.
- Install only `@future-agi/omega-core`, `@future-agi/omega-sdk` and `@future-agi/omega-memory`. Never install anything from the `@omega` scope. The cookbook imports `@omega/core`; write `@future-agi/omega-core` instead.
- Reference: github.com/future-agi/omega, `examples/cookbook/` recipes 39 (crash-safe workflow), 46 (planner, solver, verifier) and 52 (supervise CLI subagents).
- All outside calls (GitHub, SonarQube, Tirion, git, clock) go through small adapter interfaces, so tests can replace them.
- New code needs at least 80% test coverage. Write unit tests in `test/`, with the code.
- Node runs the `.ts` files directly, so use only TypeScript that can be stripped: no enums, namespaces or parameter properties, and write `.ts` in import paths.
- The crew runs on native Windows. See "Windows rules" below. Do not use `/bin/sh`, `ps`, Unix process groups or WSL.
- Do not exclude files from analysis or coverage to make a check pass. Do not add `NOSONAR`.
- No secrets in the repo, the logs or the checkpoints. Config comes from environment variables listed in `.env.example`.

## Windows rules

- Paths can contain spaces (this repo may live in one). Start programs with an argument array, never a joined command string. Only `NIGHT_INSTALL_COMMAND` and `NIGHT_TEST_COMMAND` go through the shell (`exec`, which is `cmd.exe`), because `npm` is `npm.cmd` there.
- `TIRION_BIN`: when it ends in `.js` or `.mjs`, run it as `process.execPath <file> ...`. Otherwise start it directly. `tirion` finds `tirion.exe` on the PATH.
- Clone the target with `-c core.autocrlf=false -c core.longpaths=true`, so Git does not turn LF into CRLF.
- Windows refuses to delete a folder a process still has open. Stop leftovers first, then delete with `rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })`, then `git worktree prune`. Retry a rename that fails with `EPERM`, `EACCES` or `EBUSY` a few times, because virus scanners hold new files for a moment.
- There is no `SIGTERM` for other processes: `child.kill()` ends only that one process, at once. To stop a process with everything it started, use `taskkill /PID <pid> /T /F`.

## Two repos

| Repo | Contents | SonarQube project |
| --- | --- | --- |
| Crew repo (the submission) | This code | Yes, CI-based analysis with coverage |
| Target repo | The code the crew repairs | Yes, CI-based analysis with coverage |

## The crew

| Role | Type | Does | Must never |
| --- | --- | --- | --- |
| Scout | Code | Reads open SonarQube issues and uncovered files, writes the job queue | Edit code |
| Planner | Omega agent (LLM) | Picks one safe job and writes a brief: goal, files allowed, acceptance test | Edit code |
| Fixer | Tirion CLI, supervised by Omega | Makes the change in its own git worktree | Push, open a PR, merge |
| Inspector | Code checks, then an Omega agent (LLM) | Rejects bad diffs (rules below) | Edit code |
| Gatekeeper | Code only, no LLM | Pushes, opens the PR, waits for SonarQube, merges or refuses | Merge on anything but a pass |
| Reporter | Omega agent (LLM) over the ledger | Writes the morning report | State anything that is not in the ledger |

The merge decision is plain code. No model can talk its way past it.

## One attempt at one job

An Omega workflow with these steps, in order. Each step is its own superstep, so each one is checkpointed.

1. `claim`: take the job and its attempt number.
2. `brief`: the Planner, as an Omega agent step, answers with JSON. Code writes the brief file from it.
3. `fix`: run Tirion on the brief, then commit locally. The commit happens here so the Inspector and the gate both judge one exact SHA.
4. `inspect`: run the Inspector on that commit.
5. `publish`: push that commit, open or find the PR.
6. `gate`: wait for the result for this exact commit.
7. `settle`: merge, ask for a retry, or park the job.
8. `record`: write the outcome to the ledger.

A job gets at most 3 attempts. A retry is a new workflow run whose brief includes the reason for the refusal, and it continues the same Tirion session with `--resume <session_id>`. After a SonarQube or CI failure it builds on the last commit and the same PR. After an Inspector refusal it starts again from `main`, and the refused commit is never pushed. After the third failure the job is parked: the PR stays open, labelled `needs-human`, and the crew moves on.

Jobs run one at a time. Each starts from the latest `main`.

## Calling Tirion

```
tirion --prompt @<absolute path to brief.md> --cd <worktree> --format result-json --timeout 1200
```

- Parse stdout as one JSON object. Keep `outcome`, `session_id` and `usage`. The real Tirion 0.6.0 sends `outcome` as an object, `{"status":"failed"}`; the stand-in sends a string. Accept both. A failed run can have an empty `usage` and an `error` text.
- Exit codes: 0 completed, 1 failed or provider error, 2 bad command, 75 provider connection lost (safe to rerun), 143 timed out.
- On 75, or a usage-limit error, save state, log the wait, sleep with increasing backoff and try again. This does not use up one of the job's 3 attempts.
- Install the target's dependencies in the worktree before the run, so Tirion does not need network access.
- Give the process a minimal environment. It must not receive `GITHUB_TOKEN` or `SONAR_TOKEN`. Omega's `inheritEnv: false` leaves out `LOCALAPPDATA`, where Tirion keeps its login, so pass these from the crew's own environment through `profile.env`: `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `PROGRAMDATA`, `ComSpec`, `PATHEXT`.

## Crash safety

- Save every checkpoint from the `workflow.checkpointed` event: write to a temp file, then rename it.
- On start, look for an unfinished checkpoint and call `runner.resume`. Skip jobs the ledger shows as finished.
- **The step that was running when the process died runs again.** Every step must therefore be safe to repeat:
  - `fix`: first stop any Tirion process left over from the crash, then reset the worktree to its base commit. When the crew is killed, Windows usually ends the Tirion it started, but processes Tirion started can live on, and `CommandSubagentRunner` does not report a PID. So find leftovers by command line: run `powershell.exe -NoProfile -NonInteractive -Command "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-CimInstance Win32_Process | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress"`, and in Node keep the processes whose command line contains this attempt's absolute brief path (ignore letter case, skip the crew itself). Stop each with `taskkill /PID <pid> /T /F`, and list again until none is left before touching the worktree. Do the same after a run that timed out. The listing takes one to two seconds.
  - `publish`: branch name is `night/<job id>`. Look for an existing PR on that branch before opening one.
  - `settle`: check whether the PR is already merged before merging.
- `record`: write one ledger line per attempt, and check for an existing line first.
- Take a lock file at start, so two crews can never run on the same state folder. A lock left by a dead process is taken over.

## The gate

A merge needs all of these, for the PR's current head commit SHA:

1. The SonarQube check run on that SHA has finished with `success`.
2. The CI test job on that SHA has finished with `success`.
3. `GET https://sonarcloud.io/api/qualitygates/project_status?projectKey=<key>&pullRequest=<number>` returns `OK`.
4. The Inspector approved that same SHA.

Rules:

- The `project_status` response does not say which commit it describes, so right after a push it can still show the previous result. Condition 1 is what ties the pass to the commit. Never merge on condition 3 alone.
- Merge with `PUT /repos/<owner>/<repo>/pulls/<number>/merge` and send the commit in `sha`. GitHub then refuses if the branch has moved.
- GitHub's PR list has `merged_at` but not `merged`. Only the single-PR endpoint has both.
- Missing, pending, unknown, or an API error means "not passed". Wait up to 20 minutes, then park the job.
- On failure, collect the failed conditions, plus the PR's issues from `/api/issues/search?componentKeys=<key>&pullRequest=<number>&resolved=false`. That list can be empty even when the gate fails, so always include the failed conditions.

## Inspector: automatic rejections

Reject the diff if it:

- deletes, skips or weakens a test, or removes an assertion;
- adds `NOSONAR`, `eslint-disable`, `@ts-ignore`, `@ts-expect-error` or a coverage-ignore comment;
- touches `.github/`, any SonarQube config, lockfiles, or a file outside the brief's list;
- changes more than 150 lines;
- fails the target's own test suite.

For test-writing jobs, also run the mutation check: change one operator or return value in the covered function, run the new tests, and require at least one failure. Restore the file afterwards. A test that cannot fail is rejected.

The LLM review runs last and can only reject. It cannot override a rule above.

## Logs and report

- `runs/<run>/night-shift.log`: one line per event: `time | role | job | message`, with an ISO time and offset, and `-` when there is no job. Add a heartbeat line every 5 minutes.
- `runs/<run>/ledger.jsonl`: one line per attempt: job, issue key, attempt, commit SHA, PR link, gate result, outcome, reason, duration, model cost.
- The log's first line records the crew's own git SHA, the target repo and the model names. Do not log environment variables.
- `runs/<run>/morning-report.md`, also posted to a Discord webhook when one is set: merged, parked and why, rejected by the Inspector and why, crashes and waits, cost, and "Needs you". Numbers come from the ledger by code. The LLM writes only the wording around them.

## Commands

| Command | Does |
| --- | --- |
| `npm run night` | Starts the crew, or resumes it if state exists |
| `npm run once -- <job>` | Runs one job, then exits |
| `npm run plug-test` | Already in this kit. Kills the crew without warning in every step, restarts it, and checks that nothing finished ran twice. Uses stand-ins, needs no keys |
| `npm run report -- <run>` | Rebuilds the report from the ledger |

## Contract

The acceptance tests rely on these names. Everything else is free to change.

**Entry point:** `node src/main.ts night` and `node src/main.ts once <job>`. Exit 0 when the work is finished, even if jobs were parked. A second crew on the same state folder exits with an error containing "already running". A missing setting exits with an error that names it.

**Settings:**

| Variable | Meaning | Default |
| --- | --- | --- |
| `TARGET_REMOTE` | Git URL of the target | required |
| `TARGET_REPO` | `owner/name` of the target | required |
| `GITHUB_TOKEN` | Used by the Gatekeeper only | required |
| `GITHUB_API_URL` | GitHub REST address | `https://api.github.com` |
| `SONAR_TOKEN`, `SONAR_PROJECT_KEY` | SonarQube Cloud access | required |
| `SONAR_API_URL` | SonarQube address | `https://sonarcloud.io` |
| `SONAR_CHECK_NAME`, `CI_CHECK_NAME` | Exact check names shown on the PR | required |
| `TIRION_BIN` | Tirion command, or a `.js`/`.mjs` file to run with Node | `tirion` |
| `OMEGA_MODEL_BASE_URL`, `OMEGA_MODEL`, `OMEGA_MODEL_API_KEY` | OpenAI-compatible model for the Omega agents | URL and model required |
| `DISCORD_WEBHOOK_URL` | Where the report goes | none |
| `NIGHT_STATE_DIR` | State and logs | `runs` |
| `NIGHT_INSTALL_COMMAND`, `NIGHT_TEST_COMMAND` | Run in the target's worktree. Empty means skip | `npm ci`, `npm test` |
| `NIGHT_GATE_POLL_MS`, `NIGHT_GATE_TIMEOUT_MS` | Waiting for SonarQube | 15000, 1200000 |
| `NIGHT_WAIT_MS` | First wait after a usage limit, doubled each time up to 30 minutes | 60000 |
| `NIGHT_STEP_DELAY_MS` | Pause at the start of each step, for tests and filming | 0 |
| `NIGHT_MIN_HOURS` | Keep scanning for new work until this many hours have passed (not covered by the kit's tests) | 0 |

**Job ids:** `issue-<SonarQube key>`, and `test-<path>` with every run of other characters as `-`, such as `test-src-shipping-js`. Branch: `night/<job id>`.

**Brief file:** contains the lines `Job: <id>` and `File: <path>`, the SonarQube rule and message, and on a retry the reason for the last refusal.

**Agent instructions:** contain "You are the Planner", "You are the Inspector" or "You are the Reporter". The Planner answers `{"safe", "reason", "goal", "acceptance"}` and the Inspector answers `{"approve", "reason"}`, both as JSON. An unusable answer counts as no.

**Log messages the tests look for:** `step <name> start`, `step <name> done`, `resumed after a stop`, `waiting: usage limit ...`.

**Ledger line:** `job`, `kind` (`issue` or `test`), `issueKey`, `attempt`, `sha`, `pr`, `prUrl`, `gate` (`OK`, `ERROR` or `NONE`), `outcome`, `reason`, `costUsd`, `sessionId`. Outcomes: `merged`, `retry` (SonarQube or CI refused), `rejected` (the Inspector refused, or Tirion failed), `parked`.

**Functions:**

- `src/gate/decide.ts`: `decideMerge({ headSha, prState, sonarCheck, ciCheck, gateStatus, inspectorApprovedSha, waitedMs, timeoutMs })` returns `{ action, reason }`. Actions: `merge`, `wait`, `retry`, `park`, `done`. A check is `{ sha, status, conclusion }` or `null`.
- `src/inspector/rules.ts`: `inspectDiff({ diff, allowedFiles, maxLines })` returns `{ ok, violations: [{ rule, file, detail }] }`. Rules: `test-deleted`, `test-skipped`, `assertion-removed`, `suppression-added`, `protected-file`, `outside-brief`, `too-large`. The crew adds `tests-failed` and `weak-tests`.
- `src/inspector/mutation.ts`: `mutationCheck({ cwd, file, testCommand })` resolves to `{ killed, tried, reason }`. Run the tests once unchanged first: if they already fail, `killed` is false.
- `src/report/facts.ts`: `buildFacts(ledgerLines, logLines)` returns `{ merged, parked, refused, attempts, costUsd, crashes, waits, needsYou }`.

**Report:** contains `Restarts: <n>`, a "Needs you" heading, and the cost as `$0.25`. It is posted once, even after a restart, and is written even when the model is down.

## Omega facts already checked (omega-core 1.9.0)

- `chatCompletionsModel({ id, baseUrl, model, apiKey })` connects any OpenAI-compatible endpoint. An agent uses it through `model: <id>`.
- The runner waits for `onEvent`, so a checkpoint saved there is on disk before the next step starts. `workflow.step.started` and `workflow.step.finished` carry `nodeId`.
- Tool steps have no time limit by default, so a 20-minute gate wait inside one is fine.
- `LocalSandbox` with `inheritEnv: false` passes `PATH`, `HOME` when set, `SystemRoot` and the temp folder, and no keys. Windows adds `USERPROFILE`, but not `APPDATA` or `LOCALAPPDATA`.
- On native Windows, `CommandSubagentRunner` with `LocalSandbox` starts programs in folders with spaces, passes arguments unchanged and returns stdout and the exit code. A timeout ends only the direct child.
- `{{nodes.<step>.content}}` as a whole argument keeps the value's type.

## Milestones

| # | Build | Test |
| --- | --- | --- |
| M1 | Adapters and `once` | `npm run m1` |
| M2 | Checkpoints, resume, lock, leftover clean-up | `npm run plug-test` |
| M3 | Gatekeeper and retry loop | `npm run m3` |
| M4 | Inspector rules, mutation check, AI review | `npm run m4` |
| M5 | Queue, night loop, usage-limit waiting, `NIGHT_MIN_HOURS` | `npm run m5` |
| M6 | Report | `npm run m6` |

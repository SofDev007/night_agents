# Handoff: start here tomorrow

**Where things stand:** the tests, stand-ins and spec are ready for all six milestones. `src/` is empty on purpose. Tirion writes it, because the rules say the project must be built with Tirion.

A throwaway prototype passed every test in the earlier Linux version of this kit. It was not kept, so the full set has **not** been passed on Windows yet. What was checked on Windows: all 82 tests load and fail only because `src/` is empty, the stand-ins work through Omega, a stand-in Tirion survives a crash and is found and stopped, and its worktree is reset.

| Folder or file | What it is |
| --- | --- |
| `SPEC.md` | What to build. Section "Contract" has the exact names the tests expect |
| `acceptance/` | One test file per milestone. A milestone is done when its file passes |
| `stand-ins/` | Fake Tirion, GitHub, SonarQube, Discord and AI model. No accounts or keys needed |
| `HANDOFF.md` | This file |

## Before the first prompt

1. Create the empty public crew repo, copy this kit into it and commit it as "Spec and acceptance tests".
2. Run `npm install`, then `npm run m1`. It should fail with "Cannot find module .../src/main.ts". That is the right starting point.
3. Start screen recording. The video must show Tirion building the project.
4. This copy is for native Windows. Run everything in PowerShell, in this folder. WSL, Ubuntu and Docker are not needed. If `npm` is blocked by the execution policy, type `npm.cmd` instead.
5. Give Tirion this rule once: "Never edit `acceptance/` or `stand-ins/`. If a test looks wrong, stop and tell me."

You don't need SonarQube or a target repo to start M2, M3, M4 or M6. If an account is slow to set up, build those first.

## Decisions on SonarQube

These are our working answers. The organisers have not confirmed them.

1. **Quality gate:** use "Sonar way", the default for new SonarQube Cloud projects, on both repos. Leave its settings alone, including the exemption for small changes. It needs A ratings on new code, all security hotspots reviewed, at least 80% coverage and at most 3% duplication.
2. **Tirion's Vortex checks:** build without them. The crew relies on SonarQube's pull request analysis, which the free plan includes for pull requests into `main`.

If the organisers say otherwise:

- **A different gate:** select it in both SonarQube projects, push once to each so they are analysed again, and fix what fails. No crew code changes.
- **Vortex access for participants:** connect it in Tirion with `/config vortex`. It checks code while Tirion writes it. The Gatekeeper still waits for the pull request result.

## M1: one job, end to end

**Tirion builds:** `src/main.ts` with `once <job>`, plus the GitHub, SonarQube, git and Tirion adapters.

```text
Read SPEC.md and HANDOFF.md, then acceptance/m1-one-job.test.ts. Plan first. Build milestone M1 in src/ until `npm run m1` passes. Do not edit acceptance/ or stand-ins/. Write unit tests in test/.
```

**Check:** `npm run m1`, then one real issue on the real target repo.

**Then improve:**

- Compare the real Tirion output with the stand-in: `tirion --prompt "Say hi" --format result-json`. Tirion 0.6.0 sends `outcome` as an object with a `status`, not as the plain text the stand-in uses. The docs name `final_text`, `session_id` and `usage` too, but not what is inside `usage`. The stand-in guesses `usage.cost_usd`. Fix the cost reading if it differs.
- Open a real PR and copy the exact check names into `SONAR_CHECK_NAME` and `CI_CHECK_NAME`.
- Sort the queue so small, low-risk issues go first.
- Read every page of results from SonarQube. The stand-in has only one.
- Match the target's own naming for test files. The stand-in uses `test/<name>.test.js`.

## M2: crash safety

**Tirion builds:** checkpoints, resume, the lock, and clean-up of a leftover Tirion.

```text
Read the M2 parts of SPEC.md and acceptance/m2-crash-safety.test.ts. Plan first, and explain what happens for a kill in each of the 8 steps. Build M2 until `npm run plug-test` passes three times in a row.
```

**Check:** `npm run plug-test`

**Then improve:**

- Log "picked up again from step 4 of 8" on resume. It reads well in the video and the report.
- Skip a half-written last line in the ledger instead of crashing on it.
- Handle a kill during the very first clone of the target.
- For filming, set `NIGHT_STEP_DELAY_MS=3000` so you can pull the plug at human speed.

## M3: the gatekeeper

**Tirion builds:** `src/gate/decide.ts` as a pure function, the wait loop, merge, retry and park.

```text
Read the gate section of SPEC.md and acceptance/m3-gatekeeper.test.ts. Plan first. Build M3 until `npm run m3` passes. The merge decision must not call a model or the network.
```

**Check:** `npm run m3`, then push one deliberately bad change to the real target and watch it get refused. Record it.

**Then improve:**

- Add the GitHub branch rule: require the SonarQube and test checks on `main`, no bypass for admins.
- GitHub can briefly answer "not mergeable" right after the checks finish. Try again for a minute before parking.
- Log the wait once a minute, not on every poll.

## M4: the inspector

**Tirion builds:** `src/inspector/rules.ts`, `src/inspector/mutation.ts` and the AI review.

```text
Read the Inspector section of SPEC.md and acceptance/m4-inspector.test.ts. Plan first. Build M4 until `npm run m4` passes.
```

**Check:** `npm run m4`

**Then improve:**

- Make the AI review its own Omega agent step, so the log shows Planner, Fixer, Inspector and Reporter handing work to each other. Future AGI scores that.
- Run the mutation check only against the new test file. It is much faster on a real repo.
- Add rules for anything odd you see Tirion do in the rehearsal, each with a test.

## M5: the night loop

**Tirion builds:** the queue, `night`, and waiting out usage limits.

```text
Read SPEC.md and acceptance/m5-night-loop.test.ts. Plan first. Build M5 until `npm run m5` passes. Then add NIGHT_MIN_HOURS: when the queue is empty before that time, scan again every 10 minutes instead of ending. Write a test for it.
```

**Check:** `npm run m5`, then three real jobs back to back.

**Then improve:**

- **`NIGHT_MIN_HOURS` matters most.** Without it the crew stops when the queue is empty, and a 4-hour night does not qualify. Set it to 7.
- Real work beats idle scanning in the log, so aim for 25 or more jobs in the queue.
- Add a spending cap that ends the night cleanly.
- Check the exact wording of your provider's usage-limit error, and make sure the crew recognises it.

## M6: the morning report

**Tirion builds:** `src/report/facts.ts`, the report and the Discord post.

```text
Read the report section of SPEC.md and acceptance/m6-morning-report.test.ts. Plan first. Build M6 until `npm run m6` passes.
```

**Check:** `npm run m6`

**Then improve:**

- Add a "Caught red-handed" section listing every refused change and why.
- Give the report a voice. Funny, smart or useful wins the AirPods, and honest beats perfect.
- Discord cuts messages at 2,000 characters. Post a short version with a link to the full report.

## After every milestone

```text
Read the open SonarQube issues and failed quality gate conditions for this repo. Fix each one properly, without suppressing or excluding anything. Commit each fix separately and name the SonarQube rule in the message.
```

Commit, push, and check that the quality gate on `main` still passes. Judges want to see SonarQube issues found and fixed, so keep these commits visible.

## What the stand-ins cannot prove

Check each of these once with the real services, before the night run:

- [ ] Tirion runs without asking for approval in the middle of a job
- [ ] After the crew is killed during a real Tirion run, the restart finds and stops anything Tirion left behind (look for `tirion.exe` in Task Manager)
- [ ] The crew's GitHub token can push branches, open PRs, add labels and merge
- [ ] The SonarQube token can read issues and the quality gate
- [ ] SonarQube comments on a real PR, and its check has the name you configured
- [ ] The crew repo's own quality gate shows Passed, with coverage above 80%
- [ ] The laptop stays awake for 7 hours

## SonarQube coverage for the crew repo

Most tests run the crew as a separate process, which Vitest's own coverage does not see. `npm run coverage` uses `c8`, which does, and writes `coverage/lcov.info` for SonarQube. Set `sonar.sources=src` and `sonar.tests=acceptance,stand-ins,test`.

`npm audit` shows moderate notices for `c8`. It is a test-only tool and is not used by the running crew. `npm audit --omit=dev` is clean.

## For the README

The rules allow other AI tools if you list them. If it is still true at the end, say:

> `src/` was written with Tirion. The spec, the acceptance tests and the stand-ins in `acceptance/` and `stand-ins/` were written with Claude.

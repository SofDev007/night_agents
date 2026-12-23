# Night Crew

**A team of agents that clears SonarQube issues and writes missing tests while you sleep. Nothing merges until SonarQube passes it.**

By team **Ctrl + Alt + Sleep**, for the WeMakeDevs [Night Shift hackathon](https://www.wemakedevs.org/hackathons/nightshift). Built with [Tirion](https://github.com/tirioncode/tirion), run on [Omega](https://github.com/future-agi/omega).

[SonarQube project](https://sonarcloud.io/project/overview?id=SofDev007_night_agents) · [The repo the crew repairs](https://github.com/SofDev007/prompts/pulls?q=is%3Apr) · [Run logs](runs/)

## The chore

Every codebase has a list of small SonarQube issues and untested files that nobody gets to. The crew works through that list one job at a time. It picks a job, has Tirion write the change, checks the change, opens a pull request, waits for SonarQube and the tests, then merges it or refuses it. In the morning it leaves a report.

For the hackathon it works on [SofDev007/prompts](https://github.com/SofDev007/prompts), a fork of the open-source library [terkelg/prompts](https://github.com/terkelg/prompts).

## The crew

| Role | What it is | What it does |
| --- | --- | --- |
| Scout | Code | Reads open issues and low-coverage files from SonarQube and builds the queue |
| Planner | Omega agent | Decides whether a job is safe and writes the goal and acceptance check for the brief |
| Fixer | Tirion, supervised by Omega | Makes the change in its own git worktree. It never gets the GitHub or SonarQube token |
| Inspector | Code rules, then an Omega agent | Refuses bad diffs. The agent can only refuse, never overrule a rule |
| Gatekeeper | Code, no model | Pushes, opens the pull request, waits for the checks, merges or refuses |
| Reporter | Omega agent over the ledger | Writes the morning report. Every number in it comes from the ledger |

Each attempt is an Omega workflow of eight steps, and Omega's checkpoint is saved to disk after each one:

`claim → brief → fix → inspect → publish → gate → settle → record`

The output of one step is the input of the next, which is how the roles hand work to each other. A refused attempt goes back to the Fixer with the reason, in the same Tirion session. After three attempts the job is parked for a person.

### What gets refused

The Inspector refuses a diff that:

- deletes, skips or weakens a test
- adds `NOSONAR`, `eslint-disable`, `@ts-ignore` or a coverage-ignore comment
- touches CI, SonarQube settings, lockfiles or any file outside the brief
- changes more than 150 lines
- fails the project's own tests
- adds a test that still passes when the code under test is deliberately broken

### What it takes to merge

All of these, for the exact commit at the head of the pull request:

1. The SonarQube check passed.
2. The CI tests passed.
3. The SonarQube quality gate says `OK`.
4. The Inspector approved that same commit.

A missing or unknown result counts as "not passed". The decision is a plain function in [`src/gate/decide.ts`](src/gate/decide.ts), so no model can talk its way past it.

## Pull the plug

Stop the crew at any point and start it again. It carries on from the last saved step and does not repeat finished ones. If Tirion was still running, the crew stops it and resets the half-edited worktree first. It also looks for an existing pull request before it opens or merges one.

Try it yourself. No keys or accounts are needed:

```powershell
npm ci
npm run plug-test
```

The test kills the crew with `SIGKILL` in each of the eight steps, restarts it, and checks that no finished step ran twice. GitHub, SonarQube, Tirion and the model are stand-ins here. The crew, git and the kill are real. Run it on Windows: the clean-up of a leftover Tirion uses Windows tools, so that one test out of 14 fails on Linux.

## Results

| | Before | After night 1, trials included | After run 2 |
| --- | --- | --- | --- |
| Open SonarQube issues in `prompts` | 19 | 0 | 0 |
| Test coverage in `prompts` | 48.6% | 93.9% | 99.5% |

**Trials, 23 December.** Three jobs, run one at a time, merged as pull requests [1](https://github.com/SofDev007/prompts/pull/1), [2](https://github.com/SofDev007/prompts/pull/2) and [3](https://github.com/SofDev007/prompts/pull/3).

**Night 1, 23 December, 02:20 to 05:02 IST. It stopped early.**

- 50 attempts on 25 jobs. 21 merged ([4](https://github.com/SofDev007/prompts/pull/4) to [24](https://github.com/SofDev007/prompts/pull/24)): 14 issue fixes and 7 sets of tests.
- 25 attempts were refused and 4 jobs were parked.
- It ran for 2 hours 42 minutes, not the planned 6. The laptop lost charger power at 04:21 and went to sleep, and the crew stopped when it woke for a moment at 05:02. By then the queue had been empty since 03:48.
- Its [morning report](runs/2026-12-23T02-20-15/morning-report.md) says "Restarts: 0" and doesn't mention the early stop, because the crew counts only what is in its own log. I closed that run by hand the next afternoon.

<!-- run-2 -->
**Run 2, 23 December, 16:39 to 22:39 IST. The full 6 hours, without a restart.**

- 32 attempts on 23 jobs. 21 merged ([25](https://github.com/SofDev007/prompts/pull/25) to [45](https://github.com/SofDev007/prompts/pull/45)), all of them added tests. Night 1 had already closed every open issue.
- 11 attempts were refused, counting the last try on each of the 2 parked jobs. Five were over the 150-line limit, five had tests that couldn't be proven by breaking the code, and in one Tirion changed nothing.
- The fixing took 1 hour 20 minutes. The queue was empty at 17:59, and for the rest of the 6 hours the crew scanned SonarQube about every 10 minutes and found no new work.
- The laptop's lid was closed at about 19:35 and it slept on and off for under two minutes. The crew carried on by itself.
- Its [log](runs/2026-12-23T16-39-35/night-shift.log) and [morning report](runs/2026-12-23T16-39-35/morning-report.md) are in the repo.
<!-- /run-2 -->

Reports show a cost of $0.00 because Tirion reports no cost on a Claude subscription. The usage is not free.

## Run it

You need Windows, Node.js 22.18 or later, git and Tirion with a model connected. The target repo must be on GitHub, with a SonarQube Cloud project that is analysed in CI with coverage.

```powershell
git clone https://github.com/SofDev007/night_agents.git
cd night_agents
npm ci
```

Set these in the PowerShell window. Keys stay in that window and are never written to the logs.

| Setting | Meaning |
| --- | --- |
| `TARGET_REMOTE` | Git URL of the repo to repair, such as `https://github.com/you/repo.git` |
| `TARGET_REPO` | The same repo as `owner/name` |
| `GITHUB_TOKEN` | Can push branches, open and merge pull requests, and add labels in that repo |
| `SONAR_TOKEN` | Can read the project's issues and quality gate |
| `SONAR_PROJECT_KEY` | SonarQube Cloud project key |
| `SONAR_CHECK_NAME` | Name of the SonarQube check on a pull request, such as `SonarCloud Code Analysis` |
| `CI_CHECK_NAME` | Name of the CI test check, such as `test` |
| `OMEGA_MODEL_BASE_URL` | An OpenAI-compatible endpoint for the Planner, Inspector and Reporter |
| `OMEGA_MODEL`, `OMEGA_MODEL_API_KEY` | The model and its key |
| `OMEGA_MODEL_FALLBACKS` | Optional. Models to try next, separated by commas |
| `NIGHT_MIN_HOURS` | Optional. Keep scanning for work for at least this long, such as `6` |
| `NIGHT_COVERAGE_BELOW` | Optional. Write tests for files below this coverage percentage |
| `DISCORD_WEBHOOK_URL` | Optional. Also post the morning report to Discord |

```powershell
$env:TARGET_REPO = "you/repo"   # and so on for each setting
npm run night                   # the whole night; the same command resumes it
npm run once -- issue-<key>     # one job
```

Each run writes `night-shift.log`, `ledger.jsonl` and `morning-report.md` to `runs/<start time>/`.

A tip from night 1: keep the charger in and turn sleep off.

## How it was built

- **Tirion** wrote everything in `src/` and the unit tests in `test/`, one milestone at a time.
- **SonarQube** checks each push. When it found issues in the crew's own code, Tirion fixed them in commits that name the rule, such as [`998e55b`](https://github.com/SofDev007/night_agents/commit/998e55b), [`08dc449`](https://github.com/SofDev007/night_agents/commit/08dc449) and [`faea78b`](https://github.com/SofDev007/night_agents/commit/faea78b).
- At commit `9390a8e` the quality gate passes with 96.4% coverage, 0 bugs, 0 vulnerabilities and 1 open issue.

**Other AI tools used.** Claude wrote the spec, the acceptance tests in `acceptance/` and the stand-ins in `stand-ins/`. It also helped with reviews, debugging, longer CI time limits, the script that starts the crew on the laptop, this README and the demo video. Inside Tirion I used Claude and ChatGPT models. The Planner, Inspector and Reporter ran on open models hosted by Groq.

## Known limits

- It runs one job at a time, on Windows only.
- If a scan loses the network, the crew stops. For run 2 the start script starts it again, and it resumes the same run.
- `weak-tests: no suitable mutation` parks files with nothing to break on purpose, such as a file that only re-exports others.

## License

[MIT](LICENSE)

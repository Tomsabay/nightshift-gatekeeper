# NightShift Gatekeeper

> **Unattended overnight code-quality & tech-debt crew built with [Tirion](https://github.com/tirioncode/tirion), orchestrated on [Omega](https://github.com/future-agi/omega), and strictly gated by [SonarQube Cloud](https://sonarcloud.io/project/overview?id=tomsabay_nightshift-gatekeeper).**

Built for the **WeMakeDevs Night Shift Hackathon** (Dec 17–23, 2026).

## What Chore Our Agents Handle Overnight

Every engineering team accumulates unglamorous backend maintenance work: SonarQube code smells, missing edge-case validators, replay-protection gaps, CSV-injection hardening, idle-tenant memory cleanup, and unit test coverage holes.

**NightShift Gatekeeper** runs unattended overnight on our target backend package (`packages/ledger-service/`) across a 3-agent team coordinated through a **6-step crash-safe Omega workflow**:

1. **`SonarScout` (`triage`)** — Polls live **SonarQube Cloud** open issues (`/api/issues/search`) first; if zero Sonar issues are open, selects the next engineering backlog ticket from `packages/ledger-service/backlog/tasks.json`.
2. **`BranchPrep` (`prepare_branch`)** — Cuts a clean isolated git branch `nightshift/<taskId>` from `main`.
3. **`TirionSurgeon` (`tirion_repair`)** — Delegates the code change and unit tests to headless **`tirion --prompt`** supervised by Omega's `SubagentSupervisor` + `FileSubagentSessionStore` + `LocalSandbox` (with session replay auditing via `createSubagentSessionReplay` / `compareSubagentSessionReplays`).
4. **`TestVerifier` (`verify_tests`)** — Runs the full `node --test` suite and generates LCOV coverage (`coverage/lcov.info`).
5. **`SonarGatekeeper` (`sonar_gate`)** — Runs a real `@sonar/scan` upload to SonarQube Cloud, polls Compute Engine (`/api/ce/task`) to completion, and checks the **unmodified `Sonar way` Quality Gate** (`/api/qualitygates/project_status`).
6. **`MergeArbiter` (`merge_or_revert`)** — **Hard rule**: merges the branch to `main` *only* when **both** unit tests pass **and** SonarQube Cloud's Quality Gate returns `OK`. Any failure triggers a clean `git reset --hard` + branch deletion and records an honest entry in the Morning Handover Report.

## Crash Recovery (Pull-the-Plug Test)

Every superstep persists Omega's native `workflow.checkpointed` state atomically to `state/omega-checkpoint.json` alongside step receipts in `state/checkpoint.json` and an append-only audit trail in `state/effects.jsonl`.

Reproduce a real mid-flight `SIGKILL` (`kill -9`) and recovery in one command:

```bash
npm install
npm run pull-the-plug-test
```

The harness starts a real Omega shift worker, delivers `SIGKILL` during Step 4 (`verify_tests`) after Steps 1–3 have checkpointed, starts a brand-new process on the same `state/` directory, and asserts that **every one of the 6 steps ran exactly once** (zero duplicate Tirion calls or branch creations).

## Quick Start

```bash
# 1. Install dependencies (Node.js >= 22.18)
npm install

# 2. Run unit tests + LCOV coverage
npm run test:coverage

# 3. Verify real SIGKILL pull-the-plug crash recovery
npm run pull-the-plug-test

# 4. Run a 6+ hour unattended overnight shift with live Tirion + SonarQube Cloud
export SONAR_TOKEN="<your-sonarcloud-token>"
export SONAR_ORG="tomsabay"
export SONAR_PROJECT_KEY="tomsabay_nightshift-gatekeeper"
node src/nightshift-runner.mjs --cycles 8 --interval-minutes 50 --live-sonar --push-main
```

## Public Verification Links

- **SonarQube Cloud Project (`Sonar way` gate unmodified)**: https://sonarcloud.io/project/overview?id=tomsabay_nightshift-gatekeeper
- **Unattended 6+ Hour Run Log**: [`runs/night-shift.log`](runs/night-shift.log)
- **Morning Handover Report**: [`runs/morning-report.md`](runs/morning-report.md) & [`runs/morning-report.html`](runs/morning-report.html)

## AI Tools Disclosure

- **Primary Builder & Runtime Coding Agent**: **Tirion CLI** (`v0.5.0.983`, `google/gemini-2.5-flash`) — authored the target `packages/ledger-service/` modules, core NightShift runtime modules, unit tests, and executes all unattended overnight repairs via `tirion --prompt`.
- **Architecture & QA Assistance**: Google Antigravity / Gemini — assisted with system architecture review, SonarQube Cloud CI setup, and pre-run code audit.

## License

MIT — see [`LICENSE`](LICENSE).

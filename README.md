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

## Crash Recovery & Real-World Resilience Proof

We provide **two distinct, explicitly separated resilience proofs**:

1. **Deterministic Unit Crash-Recovery Harness (`npm run pull-the-plug-test`):**
   Every superstep persists Omega's native `workflow.checkpointed` state atomically to `state/omega-checkpoint.json` alongside step receipts in `state/checkpoint.json` and an append-only audit trail in `state/effects.jsonl`. The harness runs a real Omega shift worker against mocked Tirion/Sonar adapters, delivers a real OS **`SIGKILL` (`kill -9`)** mid-Step 4 (`verify_tests`) after Steps 1–3 have checkpointed, starts a fresh process on the same `state/` directory, and asserts that **every one of the 6 steps executes exactly once** (`triage:1, prepare_branch:1, tirion_repair:1, verify_tests:1, sonar_gate:1, merge_or_revert:1`).
2. **Live Unscripted 6.71-Hour Overnight Self-Recovery (`runs/night-shift.log`, `03:11–09:54 CST`):**
   During our untouched 8-cycle overnight run (`6h 42m 27s`), **Cycle 3 (`T-003`)** hit a genuine 240-second Tirion timeout (`exitCode=143`) leaving broken tests. `MergeArbiter` caught the failure, automatically reverted `nightshift/t-003` keeping `main` 100% green, and **55 minutes later in Cycle 4** autonomously retried `T-003`, passed `89.23%` test coverage and live SonarQube Cloud `OK`, and merged cleanly. Across all 8 cycles: **`7` tickets (`T-001`–`T-007`) autonomously merged + `1` live timeout auto-reverted**, ending at **`90.06%` unit test coverage** and **`87.4%` live SonarQube Cloud `Sonar way: OK` (`0` bugs, `0` vulnerabilities, `0` code smells, `0` security hotspots)**.

> **Telemetry Note:** Tirion CLI logs reported router strings such as `google:gemini-2.5-flash served=gemini-3.5-flash-lite`; these are recorded verbatim in our handover logs and reported in our Tirion hackathon feedback.

Reproduce the deterministic `SIGKILL` crash-recovery harness in one command:

```bash
npm install
npm run pull-the-plug-test
```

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

- **Live Honest Morning Handover Report (GitHub Pages):** https://tomsabay.github.io/nightshift-gatekeeper/
- **SonarQube Cloud Project (`Sonar way` gate unmodified, `0` issues, `87.4%` coverage):** https://sonarcloud.io/project/overview?id=tomsabay_nightshift-gatekeeper
- **Unattended 6.71-Hour Run Log (8 cycles, `7` merged, `1` real timeout auto-reverted):** [`runs/night-shift.log`](runs/night-shift.log)
- **Morning Handover Report Artifacts:** [`runs/morning-report.md`](runs/morning-report.md) & [`runs/morning-report.html`](runs/morning-report.html)

## AI Tools Used

- **Tirion CLI (`v0.5.0.983`, `google/gemini-2.5-flash`):** Primary coding agent — scaffolded `packages/ledger-service/` and core NightShift runtime modules during initial build sessions (`sess_e3bf380c7b01ce00`, `sess_5d3e9c66a0cd7c34`, `sess_7e28cc1e31c260c1`) and executed all 8 unattended overnight repair cycles via headless `tirion --prompt` supervised by Omega.
- **Future AGI Omega (`@future-agi/omega-core v1.8.3`):** Deterministic 6-step workflow graph (`defineWorkflow`, `AgentWorkflowRunner`, `workflow.checkpointed`, `runner.resume()`), `SubagentSupervisor`, `FileSubagentSessionStore`, and `LocalSandbox`.
- **Google Antigravity / Gemini:** Assisted with architecture design, SonarQube Cloud CI setup, honest morning-dashboard generator, and pre-submission code audit.

## License

MIT — see [`LICENSE`](LICENSE).

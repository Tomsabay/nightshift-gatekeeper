import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CheckpointStore } from '../src/checkpoint-store.mjs';
import { parseRunnerArgs, runNightshiftRunner } from '../src/nightshift-runner.mjs';
import { runShiftCycle } from '../src/shift-workflow.mjs';

function makeMockAdapters(overrides = {}) {
  return {
    triageFn: async () => ({ source: 'backlog', taskId: 'T-100', title: 'Sample task' }),
    branchFn: async (taskId) => ({ branch: `nightshift/${taskId.toLowerCase()}` }),
    repairFn: async () => ({ sessionId: 'sess-1', status: 'succeeded', exitCode: 0 }),
    testFn: async () => ({ passed: true, coverage: '93%' }),
    sonarFn: async () => ({ status: 'OK', bugs: 0, vulnerabilities: 0, codeSmells: 0, coverage: '93%' }),
    mergeFn: async () => ({ merged: true, commitSha: 'abc1234567' }),
    revertFn: async ({ reason }) => ({ reverted: true, reason }),
    ...overrides
  };
}

function initTempGitWorkspace(prefix) {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'bot@example.com'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'NightShift Bot'], { cwd: dir, stdio: 'pipe' });
  mkdirSync(path.join(dir, 'packages', 'ledger-service', 'backlog'), { recursive: true });
  mkdirSync(path.join(dir, 'test'), { recursive: true });
  writeFileSync(
    path.join(dir, 'packages', 'ledger-service', 'backlog', 'tasks.json'),
    JSON.stringify([{ id: 'T-001', title: 'Test task', prompt: 'Add helper', status: 'open' }], null, 2),
    'utf8'
  );
  writeFileSync(path.join(dir, 'packages', 'ledger-service', 'notes.txt'), 'init\n', 'utf8');
  writeFileSync(
    path.join(dir, 'test', 'smoke.test.mjs'),
    "import test from 'node:test'; import assert from 'node:assert/strict'; test('smoke', () => assert.equal(1 + 1, 2));\n",
    'utf8'
  );
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'pipe' });
  return dir;
}

test('runShiftCycle merges cleanly when unit tests pass AND SonarQube Quality Gate is OK', async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'ns-wf-ok-'));
  try {
    const logPath = path.join(tmpDir, 'runs', 'night-shift.log');
    const outcome = await runShiftCycle({
      stateDir: path.join(tmpDir, 'state'),
      logPath,
      taskId: 'T-100',
      adapters: makeMockAdapters()
    });
    assert.equal(outcome.status, 'merged');
    assert.equal(outcome.merge.commitSha, 'abc1234567');
    const store = new CheckpointStore(path.join(tmpDir, 'state'));
    assert.equal(store.readEffects().length, 6);
    assert.equal(store.load().runId, null);
    assert.ok(existsSync(logPath));
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runShiftCycle default git branch, merge, backlog completion, and revert adapters work on a real git repo', async () => {
  const dir = initTempGitWorkspace('ns-git-ok-');
  try {
    const outcome = await runShiftCycle({
      workspaceDir: dir,
      stateDir: path.join(dir, 'state'),
      adapters: {
        repairFn: async () => {
          writeFileSync(path.join(dir, 'packages', 'ledger-service', 'notes.txt'), 'updated\n', 'utf8');
          return { sessionId: 's1', status: 'succeeded', exitCode: 0 };
        },
        sonarFn: async () => ({ status: 'OK', bugs: 0, vulnerabilities: 0, codeSmells: 0, coverage: '95%' })
      }
    });
    assert.equal(outcome.status, 'merged');
    assert.ok(outcome.merge.commitSha.length >= 7);
    const updatedBacklog = JSON.parse(readFileSync(path.join(dir, 'packages', 'ledger-service', 'backlog', 'tasks.json'), 'utf8'));
    assert.equal(updatedBacklog[0].status, 'done');

    // Second cycle hits maintenance fallback + default revert when Sonar gate fails (no SONAR_TOKEN).
    const revertOutcome = await runShiftCycle({
      workspaceDir: dir,
      stateDir: path.join(dir, 'state'),
      sonarToken: '',
      adapters: {
        repairFn: async () => {
          writeFileSync(path.join(dir, 'packages', 'ledger-service', 'notes.txt'), 'broken\n', 'utf8');
          return { sessionId: 's2', status: 'succeeded', exitCode: 0 };
        },
        testFn: async () => ({ passed: true })
      }
    });
    assert.equal(revertOutcome.status, 'reverted');
    assert.match(revertOutcome.reason, /SonarQube Quality Gate failed/);
    assert.equal(readFileSync(path.join(dir, 'packages', 'ledger-service', 'notes.txt'), 'utf8'), 'updated\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runShiftCycle strictly blocks merge and reverts when unit tests fail', async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'ns-wf-test-fail-'));
  try {
    const outcome = await runShiftCycle({
      stateDir: path.join(tmpDir, 'state'),
      taskId: 'T-102',
      adapters: makeMockAdapters({
        testFn: async () => ({ passed: false, error: 'AssertionError in rate-limiter' })
      })
    });
    assert.equal(outcome.status, 'reverted');
    assert.match(outcome.reason, /Unit tests failed/);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runShiftCycle resumes from pre-populated steps 1-3 checkpoint without re-running completed steps', async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'ns-wf-resume-'));
  try {
    const stateDir = path.join(tmpDir, 'state');
    const store = new CheckpointStore(stateDir);
    store.beginTask('resume-run', 'T-103');
    store.saveStep('triage', { source: 'backlog', taskId: 'T-103', title: 'Resumed task' });
    store.saveStep('prepare_branch', { branch: 'nightshift/t-103' });
    store.saveStep('tirion_repair', { sessionId: 'sess-saved', status: 'succeeded', exitCode: 0 });

    const calls = { triage: 0, branch: 0, repair: 0, test: 0, sonar: 0, merge: 0 };
    const outcome = await runShiftCycle({
      stateDir,
      taskId: 'T-103',
      adapters: makeMockAdapters({
        triageFn: async () => { calls.triage += 1; return { taskId: 'T-103' }; },
        branchFn: async () => { calls.branch += 1; return { branch: 'nightshift/t-103' }; },
        repairFn: async () => { calls.repair += 1; return { status: 'succeeded' }; },
        testFn: async () => { calls.test += 1; return { passed: true }; },
        sonarFn: async () => { calls.sonar += 1; return { status: 'OK' }; },
        mergeFn: async () => { calls.merge += 1; return { merged: true, commitSha: 'def5678' }; }
      })
    });

    assert.equal(outcome.status, 'merged');
    assert.deepEqual(calls, { triage: 0, branch: 0, repair: 0, test: 1, sonar: 1, merge: 1 });
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('nightshift-runner parses CLI args, handles dry-run & errors, and writes morning reports', async () => {
  const parsed = parseRunnerArgs([
    '--cycles', '8', '--interval-minutes', '50', '--workspace', '/tmp/w',
    '--state-dir', '/tmp/s', '--runs-dir', '/tmp/r', '--log-file', '/tmp/l.log',
    '--live-sonar', '--push-main', '--dry-run'
  ]);
  assert.equal(parsed.cycles, 8);
  assert.equal(parsed.intervalMinutes, 50);
  assert.equal(parsed.liveSonar, true);
  assert.equal(parsed.pushMain, true);
  assert.equal(parsed.dryRun, true);

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'ns-runner-'));
  try {
    const runsDir = path.join(tmpDir, 'runs');
    const stateDir = path.join(tmpDir, 'state');
    const logFile = path.join(runsDir, 'night-shift.log');
    const sleeps = [];

    const hist = await runNightshiftRunner({
      cycles: 2,
      intervalMinutes: 1,
      workspace: tmpDir,
      stateDir,
      runsDir,
      logFile,
      sleepFn: async (ms) => { sleeps.push(ms); },
      adapters: makeMockAdapters()
    });
    assert.equal(hist.length, 2);
    assert.deepEqual(sleeps, [60_000]);

    // Also cover dryRun + error resilience path
    const dryHist = await runNightshiftRunner({
      cycles: 1,
      dryRun: true,
      workspace: tmpDir,
      stateDir: path.join(tmpDir, 'state-dry'),
      runsDir: path.join(tmpDir, 'runs-dry')
    });
    assert.equal(dryHist.length, 1);

    const errHist = await runNightshiftRunner({
      cycles: 1,
      workspace: tmpDir,
      stateDir: path.join(tmpDir, 'state-err'),
      runsDir: path.join(tmpDir, 'runs-err'),
      adapters: makeMockAdapters({ triageFn: async () => { throw new Error('simulated outage'); } })
    });
    assert.equal(errHist[0].status, 'reverted');
    assert.ok(existsSync(path.join(runsDir, 'morning-report.md')));
    assert.ok(existsSync(path.join(runsDir, 'morning-report.html')));
    assert.match(readFileSync(logFile, 'utf8'), /COMPLETE/);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CheckpointStore } from '../src/checkpoint-store.mjs';
import { runShiftCycle } from '../src/shift-workflow.mjs';

const THIS_FILE = fileURLToPath(import.meta.url);

function createDeterministicAdapters() {
  return {
    triageFn: async () => ({ source: 'backlog', taskId: 'T-PLUG', title: 'Pull-the-plug resilience test' }),
    branchFn: async (taskId) => ({ branch: `nightshift/${taskId.toLowerCase()}` }),
    repairFn: async () => ({ sessionId: 'sess_pull_plug', status: 'completed', exitCode: 0 }),
    testFn: async () => ({ passed: true, coverage: '94%' }),
    sonarFn: async () => ({ status: 'OK', bugs: 0, vulnerabilities: 0, codeSmells: 0, securityHotspots: 0, coverage: '94%' }),
    mergeFn: async () => ({ merged: true, commitSha: 'abcdef1234567' }),
    revertFn: async ({ reason }) => ({ reverted: true, reason })
  };
}

async function runWorkerMode(stateDir) {
  const outcome = await runShiftCycle({
    stateDir,
    runId: 'pull-the-plug-run',
    taskId: 'T-PLUG',
    adapters: createDeterministicAdapters()
  });
  process.stdout.write(`WORKER_DONE:${outcome.status}\n`);
}

async function runHarness() {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'nightshift-pull-the-plug-'));
  console.log(`[pull-the-plug] Using isolated stateDir: ${stateDir}`);

  try {
    // Phase 1: Start worker configured to trap inside Step 4 (verify_tests) after Steps 1-3 checkpoint.
    console.log('[pull-the-plug] Phase 1: Starting Omega shift worker (will SIGKILL mid-Step 4)...');
    const firstExit = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [THIS_FILE, '--worker', stateDir], {
        env: { ...process.env, NIGHTSHIFT_CRASH_AT_STEP: 'verify_tests' },
        stdio: ['ignore', 'pipe', 'pipe']
      });
      let killed = false;
      child.stdout.on('data', (chunk) => {
        const text = chunk.toString();
        if (text.includes('CRASH_TRAP_READY:verify_tests') && !killed) {
          killed = true;
          console.log('[pull-the-plug] Steps 1-3 checkpointed! Delivering real SIGKILL (kill -9) to PID', child.pid);
          child.kill('SIGKILL');
        }
      });
      child.stderr.on('data', (chunk) => process.stderr.write(chunk));
      child.once('exit', (code, signal) => resolve({ code, signal }));
      child.once('error', reject);
    });

    assert.equal(firstExit.signal, 'SIGKILL', `Expected SIGKILL termination, got ${JSON.stringify(firstExit)}`);
    const store = new CheckpointStore(stateDir);
    const midEffects = store.readEffects().map((e) => e.step);
    console.log('[pull-the-plug] After SIGKILL, persisted effects on disk:', midEffects);
    assert.deepEqual(midEffects, ['triage', 'prepare_branch', 'tirion_repair']);
    assert.ok(store.loadOmegaCheckpoint()?.checkpoint, 'Expected Omega native checkpoint persisted on disk');

    // Phase 2: Spawn brand-new process on the SAME stateDir to verify resume from Step 4.
    console.log('[pull-the-plug] Phase 2: Booting fresh process on same stateDir (expecting resume at Step 4)...');
    const secondOut = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [THIS_FILE, '--worker', stateDir], {
        env: { ...process.env, NIGHTSHIFT_CRASH_AT_STEP: '' },
        stdio: ['ignore', 'pipe', 'pipe']
      });
      let out = '';
      child.stdout.on('data', (chunk) => { out += chunk.toString(); });
      child.stderr.on('data', (chunk) => process.stderr.write(chunk));
      child.once('exit', (code) => {
        if (code !== 0) reject(new Error(`Recovery worker exited with code ${code}`));
        else resolve(out);
      });
      child.once('error', reject);
    });

    assert.ok(secondOut.includes('WORKER_DONE:merged'), `Expected WORKER_DONE:merged, got: ${secondOut}`);

    const allEffects = store.readEffects();
    const counts = {};
    for (const e of allEffects) {
      counts[e.step] = (counts[e.step] || 0) + 1;
    }
    const expectedSteps = ['triage', 'prepare_branch', 'tirion_repair', 'verify_tests', 'sonar_gate', 'merge_or_revert'];
    for (const step of expectedSteps) {
      assert.equal(counts[step], 1, `Step ${step} executed ${counts[step]} times (expected exactly 1!)`);
    }

    console.log('[pull-the-plug] PASS! Exact step execution counts across crash + resume:', counts);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
}

if (process.argv[2] === '--worker') {
  runWorkerMode(process.argv[3]).catch((err) => {
    console.error(err);
    process.exit(1);
  });
} else {
  runHarness().catch((err) => {
    console.error('[pull-the-plug] FAILED:', err);
    process.exit(1);
  });
}

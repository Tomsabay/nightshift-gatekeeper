import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createShellSubagentProfile } from '@future-agi/omega-core';
import {
  CheckpointStore,
  appendJsonLine,
  appendShiftLog,
  readJsonLines,
  readJsonSafe,
  writeAtomicJson
} from '../src/checkpoint-store.mjs';
import {
  buildMorningReportHtml,
  buildMorningReportMarkdown,
  escapeHtml,
  writeMorningReports
} from '../src/morning-report.mjs';
import { createSonarClient, parseCeTaskIdFromReport } from '../src/sonar-client.mjs';
import {
  compareWorkerReplays,
  createTirionProfile,
  resolveDefaultTirionBin,
  runSupervisedTirionTask
} from '../src/tirion-worker.mjs';

test('checkpoint-store manages atomic checkpoints, omega state, effects, and logs', () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'ns-ckpt-'));
  try {
    const jsonPath = path.join(tmpDir, 'nested', 'data.json');
    writeAtomicJson(jsonPath, { ok: true, count: 3 });
    assert.deepEqual(readJsonSafe(jsonPath), { ok: true, count: 3 });
    assert.equal(readJsonSafe(path.join(tmpDir, 'missing.json'), 'fallback'), 'fallback');

    const badJson = path.join(tmpDir, 'bad.json');
    writeFileSync(badJson, '{bad', 'utf8');
    assert.equal(readJsonSafe(badJson, null), null);

    const logPath = path.join(tmpDir, 'runs', 'night-shift.log');
    appendShiftLog(logPath, 'TRIAGE', 'picked T-001');
    assert.match(readFileSync(logPath, 'utf8'), /TRIAGE\s+picked T-001/);

    const jsonlPath = path.join(tmpDir, 'lines.jsonl');
    appendJsonLine(jsonlPath, { step: 'a' });
    writeFileSync(jsonlPath, `${readFileSync(jsonlPath, 'utf8')}{broken_partial_line\n`, 'utf8');
    assert.equal(readJsonLines(jsonlPath).length, 1);

    const store = new CheckpointStore(path.join(tmpDir, 'state'));
    store.beginTask('run-1', 'T-001');
    assert.equal(store.hasStep('triage'), false);
    assert.equal(store.getStep('triage'), null);
    store.saveStep('triage', { taskId: 'T-001' });
    assert.equal(store.hasStep('triage'), true);
    assert.deepEqual(store.getStep('triage'), { taskId: 'T-001' });

    store.saveOmegaCheckpoint({ workflowRunId: 'wf-1', checkpoint: { superstep: 2 } });
    assert.equal(store.loadOmegaCheckpoint().workflowRunId, 'wf-1');

    store.recordEffect({ step: 'triage' });
    assert.equal(store.readEffects().length, 1);
    store.recordShiftOutcome({ status: 'merged', taskId: 'T-001' });
    assert.equal(store.readHistory().length, 1);

    store.clearActiveTask();
    assert.equal(store.load().runId, null);
    assert.equal(store.loadOmegaCheckpoint(), null);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('sonar-client fetches quality gate, open issues, measures, and polls CE tasks', async () => {
  assert.throws(() => createSonarClient({}), /projectKey is required/);

  const calls = [];
  let ceCalls = 0;
  const mockFetch = async (url, init) => {
    calls.push({ url, auth: init.headers.Authorization });
    if (url.includes('/api/qualitygates/project_status')) {
      return { ok: true, json: async () => ({ projectStatus: { status: 'OK', conditions: [] } }) };
    }
    if (url.includes('/api/issues/search')) {
      return {
        ok: true,
        json: async () => ({
          issues: [{ key: 'AY1', rule: 'js:S1481', severity: 'MAJOR', type: 'CODE_SMELL', component: 'proj:src/a.mjs', line: 12, message: 'unused' }]
        })
      };
    }
    if (url.includes('/api/measures/component')) {
      return {
        ok: true,
        json: async () => ({ component: { measures: [{ metric: 'coverage', value: '91.5' }, { metric: 'bugs', value: '0' }] } })
      };
    }
    if (url.includes('/api/ce/task')) {
      ceCalls += 1;
      const status = ceCalls >= 2 ? 'SUCCESS' : 'IN_PROGRESS';
      return { ok: true, json: async () => ({ task: { id: 'ce-1', status } }) };
    }
    return { ok: false, status: 500, text: async () => 'boom' };
  };

  const client = createSonarClient({ projectKey: 'tomsabay_nightshift-gatekeeper', token: 'tok123', fetchImpl: mockFetch });
  const qg = await client.fetchQualityGate();
  assert.equal(qg.status, 'OK');
  assert.ok(calls[0].auth.startsWith('Basic '));

  const issues = await client.fetchOpenIssues(5);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].rule, 'js:S1481');

  const measures = await client.fetchMeasures();
  assert.equal(measures.coverage, '91.5');

  const ce = await client.pollCeTask('ce-1', { maxAttempts: 4, intervalMs: 1, sleepFn: async () => {} });
  assert.equal(ce.status, 'SUCCESS');

  const failClient = createSonarClient({
    projectKey: 'p',
    fetchImpl: async () => ({ ok: true, json: async () => ({ task: { id: 'ce-2', status: 'FAILED' } }) })
  });
  await assert.rejects(() => failClient.pollCeTask('ce-2', { sleepFn: async () => {} }), /FAILED/);

  const errClient = createSonarClient({
    projectKey: 'p',
    fetchImpl: async () => ({ ok: false, status: 401, text: async () => 'Unauthorized' })
  });
  await assert.rejects(() => errClient.fetchQualityGate(), /401/);

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'ns-sonar-'));
  try {
    const reportPath = path.join(tmpDir, 'report-task.txt');
    assert.equal(parseCeTaskIdFromReport(reportPath), null);
    writeFileSync(reportPath, 'projectKey=p\nceTaskId=AXYZ123\n', 'utf8');
    assert.equal(parseCeTaskIdFromReport(reportPath), 'AXYZ123');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('tirion-worker supervises real subagents via Omega SubagentSupervisor and compares replays', async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'ns-omega-sub-'));
  try {
    assert.ok(resolveDefaultTirionBin().length > 0);
    const tProfile = createTirionProfile({ workspaceDir: tmpDir, prompt: 'check' });
    assert.equal(tProfile.name, 'Tirion Headless Coding Agent');

    const echoProfile = createShellSubagentProfile({
      id: 'node-echo-worker',
      name: 'Deterministic Node Worker',
      command: process.execPath,
      args: ['-e', 'process.stdout.write("PATCH_OK\\n")'],
      timeoutMs: 10000
    });

    const r1 = await runSupervisedTirionTask({
      workspaceDir: tmpDir,
      stateDir: path.join(tmpDir, 'state'),
      taskLabel: 'T-001',
      prompt: 'apply test fix',
      customProfile: echoProfile
    });
    const r2 = await runSupervisedTirionTask({
      workspaceDir: tmpDir,
      stateDir: path.join(tmpDir, 'state'),
      taskLabel: 'T-002',
      prompt: 'apply test fix',
      customProfile: echoProfile
    });

    assert.equal(r1.exitCode, 0);
    assert.match(r1.stdout, /PATCH_OK/);
    assert.ok(r1.replay);
    const cmp = compareWorkerReplays(r1.replay, r2.replay, 15000);
    assert.equal(typeof cmp, 'object');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('morning-report renders honest markdown and escaped HTML dashboard', () => {
  assert.equal(escapeHtml('<script>"&\''), '&lt;script&gt;&quot;&amp;&#039;');
  assert.equal(escapeHtml(null), '');

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'ns-report-'));
  try {
    const params = {
      shiftMeta: { startTime: '2026-12-21T00:00:00Z', endTime: '2026-12-21T07:00:00Z', elapsedHours: 7.0 },
      history: [
        { status: 'merged', taskId: 'T-001', triage: { title: 'Add credit note helper' }, merge: { commitSha: '1234567890' } },
        { status: 'reverted', taskId: 'T-002', reason: 'SonarQube gate ERROR: coverage < 80%' }
      ],
      sonarSummary: { status: 'OK', bugs: 0, vulnerabilities: 0, codeSmells: 0, securityHotspots: 0, coverage: '92.4%' },
      tirionSavingsText: '$0.12 spent, $0.48 saved (75% fewer tokens)',
      pullThePlugSummary: 'SIGKILL mid-Step 4 -> resumed Step 4 cleanly'
    };

    const md = buildMorningReportMarkdown(params);
    assert.match(md, /T-001/);
    assert.match(md, /1234567/);
    assert.match(md, /T-002/);
    assert.match(md, /SonarQube gate ERROR/);

    const html = buildMorningReportHtml(params);
    assert.match(html, /<!DOCTYPE html>/);
    assert.match(html, /NightShift Gatekeeper/);

    const written = writeMorningReports(tmpDir, params);
    assert.ok(readFileSync(written.mdPath, 'utf8').includes('T-001'));
    assert.ok(readFileSync(written.htmlPath, 'utf8').includes('<!DOCTYPE html>'));
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

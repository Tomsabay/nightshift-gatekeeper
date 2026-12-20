import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ToolRegistry,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep
} from '@future-agi/omega-core';
import { scan as runSonarScan } from '@sonar/scan';
import { CheckpointStore, appendShiftLog } from './checkpoint-store.mjs';
import { createSonarClient, parseCeTaskIdFromReport } from './sonar-client.mjs';
import { runSupervisedTirionTask } from './tirion-worker.mjs';

const BACKLOG_REL_PATH = path.join('packages', 'ledger-service', 'backlog', 'tasks.json');
const GIT_BIN = '/usr/bin/git';

function runGit(workspaceDir, args, opts = {}) {
  return execFileSync(GIT_BIN, args, {
    cwd: workspaceDir,
    stdio: 'pipe',
    ...opts
  });
}

function readBacklog(workspaceDir) {
  const fullPath = path.join(workspaceDir, BACKLOG_REL_PATH);
  if (!existsSync(fullPath)) {
    return [];
  }
  return JSON.parse(readFileSync(fullPath, 'utf8'));
}

function markBacklogTaskDone(workspaceDir, taskId) {
  const fullPath = path.join(workspaceDir, BACKLOG_REL_PATH);
  if (!existsSync(fullPath)) {
    return;
  }
  const tasks = JSON.parse(readFileSync(fullPath, 'utf8'));
  let changed = false;
  for (const item of tasks) {
    if (item.id === taskId && item.status !== 'done') {
      item.status = 'done';
      item.completedAt = new Date().toISOString();
      changed = true;
    }
  }
  if (changed) {
    writeFileSync(fullPath, `${JSON.stringify(tasks, null, 2)}\n`, 'utf8');
  }
}

function defaultTriageAdapter({ workspaceDir, task, sonarToken, projectKey }) {
  return async () => {
    if (sonarToken && projectKey) {
      try {
        const client = createSonarClient({ projectKey, token: sonarToken });
        const issues = await client.fetchOpenIssues(5);
        if (issues.length > 0) {
          const top = issues[0];
          const fileRel = top.component.includes(':') ? top.component.split(':').slice(1).join(':') : top.component;
          return {
            source: 'sonarqube',
            taskId: `SONAR-${top.key.slice(0, 8)}`,
            title: `Fix SonarQube ${top.severity} ${top.rule} in ${fileRel}:${top.line || 1}`,
            prompt: `Fix the SonarQube Cloud issue (${top.rule}, ${top.severity}) in ${fileRel} around line ${top.line || 1}: "${top.message}". Keep cognitive complexity <= 10, preserve all existing exports and >=90% test coverage, and run npm test to verify.`
          };
        }
      } catch {
        // Fall through to backlog queue if SonarQube API is temporarily unreachable.
      }
    }
    if (task) {
      return {
        source: 'backlog',
        taskId: task.id,
        title: task.title,
        prompt: task.prompt
      };
    }
    const open = readBacklog(workspaceDir).find((t) => t.status === 'open');
    if (open) {
      return {
        source: 'backlog',
        taskId: open.id,
        title: open.title,
        prompt: open.prompt
      };
    }
    return {
      source: 'maintenance',
      taskId: 'MAINT-CHECK',
      title: 'Verify repository test coverage and static analysis health',
      prompt: 'Inspect packages/ledger-service/src and test/ledger-service.test.mjs, add one valuable edge-case test if coverage can improve, and run npm test.'
    };
  };
}

function defaultBranchAdapter(workspaceDir) {
  return async (taskId) => {
    const safeSlug = String(taskId).toLowerCase().replaceAll(/[^a-z0-9-]/g, '-');
    const branch = `nightshift/${safeSlug}`;
    runGit(workspaceDir, ['checkout', 'main']);
    try {
      runGit(workspaceDir, ['branch', '-D', branch]);
    } catch {
      // Branch did not exist yet.
    }
    runGit(workspaceDir, ['checkout', '-b', branch]);
    return { branch };
  };
}

function defaultRepairAdapter({ workspaceDir, stateDir, tirionBin, provider, model }) {
  return async (triage) => {
    const res = await runSupervisedTirionTask({
      workspaceDir,
      stateDir,
      taskLabel: triage.taskId,
      prompt: triage.prompt,
      tirionBin,
      provider,
      model
    });
    return {
      sessionId: res.sessionId,
      status: res.status,
      exitCode: res.exitCode,
      durationMs: res.durationMs
    };
  };
}

function defaultTestAdapter(workspaceDir) {
  return async () => {
    try {
      mkdirSync(path.join(workspaceDir, 'coverage'), { recursive: true });
      const testDir = path.join(workspaceDir, 'test');
      const testFiles = readdirSync(testDir)
        .filter((f) => f.endsWith('.test.mjs'))
        .map((f) => path.join('test', f));
      const out = execFileSync(
        process.execPath,
        [
          '--test',
          '--experimental-test-coverage',
          '--test-reporter=lcov',
          '--test-reporter-destination=coverage/lcov.info',
          '--test-reporter=spec',
          '--test-reporter-destination=stdout',
          ...testFiles
        ],
        {
          cwd: workspaceDir,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe']
        }
      );
      return { passed: true, outputTail: out.slice(-400) };
    } catch (err) {
      return { passed: false, error: (err.stderr || err.message || 'test failed').toString().slice(-400) };
    }
  };
}

function defaultSonarAdapter({ workspaceDir, sonarToken, organization, projectKey }) {
  return async () => {
    if (!sonarToken) {
      return { status: 'ERROR', error: 'SONAR_TOKEN not configured' };
    }
    try {
      await runSonarScan({
        serverUrl: 'https://sonarcloud.io',
        token: sonarToken,
        options: {
          'sonar.organization': organization,
          'sonar.projectKey': projectKey,
          'sonar.sources': 'src,packages/ledger-service/src',
          'sonar.tests': 'test',
          'sonar.javascript.lcov.reportPaths': 'coverage/lcov.info',
          'sonar.exclusions': 'runs/**,state/**,coverage/**,node_modules/**,scripts/**'
        }
      });
      const client = createSonarClient({ projectKey, token: sonarToken });
      const ceTaskId = parseCeTaskIdFromReport(path.join(workspaceDir, '.scannerwork', 'report-task.txt'));
      if (ceTaskId) {
        await client.pollCeTask(ceTaskId, { maxAttempts: 40, intervalMs: 3000 });
      }
      const qg = await client.fetchQualityGate();
      const measures = await client.fetchMeasures();
      return {
        status: qg.status,
        bugs: Number(measures.bugs || 0),
        vulnerabilities: Number(measures.vulnerabilities || 0),
        codeSmells: Number(measures.code_smells || 0),
        securityHotspots: Number(measures.security_hotspots || 0),
        coverage: measures.coverage ? `${measures.coverage}%` : 'N/A'
      };
    } catch (err) {
      return { status: 'ERROR', error: err.message };
    }
  };
}

function defaultMergeAdapter({ workspaceDir, pushMain = false }) {
  return async ({ taskId, title, branch }) => {
    markBacklogTaskDone(workspaceDir, taskId);
    runGit(workspaceDir, ['add', 'packages/', 'test/']);
    const diffStatus = runGit(workspaceDir, ['status', '--porcelain', 'packages/', 'test/'], {
      encoding: 'utf8'
    }).trim();
    if (diffStatus) {
      runGit(workspaceDir, ['commit', '-m', `chore(nightshift): ${taskId} ${title}`]);
    }
    runGit(workspaceDir, ['checkout', 'main']);
    runGit(workspaceDir, ['merge', '--no-ff', branch, '-m', `merge(nightshift): ${taskId} verified by tests + SonarQube OK`]);
    const commitSha = runGit(workspaceDir, ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    try {
      runGit(workspaceDir, ['branch', '-d', branch]);
    } catch {
      // Keep running even if branch cleanup warns.
    }
    if (pushMain) {
      try {
        runGit(workspaceDir, ['push', 'origin', 'main']);
      } catch {
        // Offline push failure should not roll back a verified local merge.
      }
    }
    return { merged: true, commitSha };
  };
}

function defaultRevertAdapter(workspaceDir) {
  return async ({ branch, reason }) => {
    try {
      runGit(workspaceDir, ['reset', '--hard']);
      runGit(workspaceDir, ['clean', '-fd', 'packages/', 'test/']);
      runGit(workspaceDir, ['checkout', 'main']);
      if (branch) {
        runGit(workspaceDir, ['branch', '-D', branch]);
      }
    } catch {
      // Best-effort cleanup in non-git test environments.
    }
    return { reverted: true, reason };
  };
}

function buildNightShiftWorkflow() {
  return defineWorkflow({
    id: 'nightshift-gatekeeper-shift',
    name: 'NightShift Gatekeeper 6-Step Shift',
    steps: [
      inputStep(),
      toolStep('triage', 'triage', { arguments: { runId: '{{input.runId}}' } }),
      toolStep('prepare_branch', 'prepare_branch', { arguments: { taskId: '{{nodes.triage.content.taskId}}' } }),
      toolStep('tirion_repair', 'tirion_repair', { arguments: { taskId: '{{nodes.triage.content.taskId}}' } }),
      toolStep('verify_tests', 'verify_tests', { arguments: { taskId: '{{nodes.triage.content.taskId}}' } }),
      toolStep('sonar_gate', 'sonar_gate', { arguments: { taskId: '{{nodes.triage.content.taskId}}' } }),
      toolStep('merge_or_revert', 'merge_or_revert', { arguments: { taskId: '{{nodes.triage.content.taskId}}' } }),
      outputStep('final', { inputFrom: 'nodes.merge_or_revert.content' })
    ]
  }).workflow;
}

export async function runShiftCycle(options = {}) {
  const {
    stateDir = path.join(process.cwd(), 'state'),
    workspaceDir = process.cwd(),
    logPath = null,
    runId = `run-${Date.now()}`,
    taskId = 'T-001',
    task = null,
    tirionBin,
    provider = 'google',
    model = 'gemini-2.5-flash',
    organization = process.env.SONAR_ORG || 'tomsabay',
    projectKey = process.env.SONAR_PROJECT_KEY || 'tomsabay_nightshift-gatekeeper',
    sonarToken = process.env.SONAR_TOKEN || '',
    pushMain = false,
    adapters = {}
  } = options;

  const store = new CheckpointStore(stateDir);
  const existing = store.load();
  const activeRunId = existing.runId || runId;
  const activeTaskId = existing.taskId || task?.id || taskId;
  if (!existing.runId && Object.keys(existing.completedSteps || {}).length === 0) {
    store.beginTask(activeRunId, activeTaskId);
  }

  const log = (phase, msg) => {
    if (logPath) {
      appendShiftLog(logPath, phase, msg);
    }
  };

  const triageFn = adapters.triageFn || defaultTriageAdapter({ workspaceDir, task, sonarToken, projectKey });
  const branchFn = adapters.branchFn || defaultBranchAdapter(workspaceDir);
  const repairFn = adapters.repairFn || defaultRepairAdapter({ workspaceDir, stateDir, tirionBin, provider, model });
  const testFn = adapters.testFn || defaultTestAdapter(workspaceDir);
  const sonarFn = adapters.sonarFn || defaultSonarAdapter({ workspaceDir, sonarToken, organization, projectKey });
  const mergeFn = adapters.mergeFn || defaultMergeAdapter({ workspaceDir, pushMain });
  const revertFn = adapters.revertFn || defaultRevertAdapter(workspaceDir);

  async function executeStep(stepName, fn) {
    if (store.hasStep(stepName)) {
      log('RESUME', `Skipped already-checkpointed step: ${stepName}`);
      return store.getStep(stepName);
    }
    if (process.env.NIGHTSHIFT_CRASH_AT_STEP === stepName) {
      log('CRASH_TRAP', `Pausing at ${stepName} awaiting SIGKILL pull-the-plug test`);
      process.stdout.write(`CRASH_TRAP_READY:${stepName}\n`);
      await new Promise(() => {
        // Hold process open so external SIGKILL arrives mid-step.
      });
    }
    const receipt = await fn();
    store.recordEffect({ step: stepName, taskId: activeTaskId, runId: activeRunId });
    store.saveStep(stepName, receipt);
    log(stepName.toUpperCase(), JSON.stringify(receipt).slice(0, 220));
    return receipt;
  }

  const tools = new ToolRegistry();
  tools.register(tool({
    name: 'triage',
    description: 'Select highest-priority SonarQube issue or backlog task.',
    inputSchema: { runId: 'string' },
    execute: () => executeStep('triage', triageFn)
  }));
  tools.register(tool({
    name: 'prepare_branch',
    description: 'Create isolated git working branch for the selected task.',
    inputSchema: { taskId: 'string' },
    execute: () => executeStep('prepare_branch', () => branchFn(store.getStep('triage')?.taskId || activeTaskId))
  }));
  tools.register(tool({
    name: 'tirion_repair',
    description: 'Delegate implementation and tests to supervised Tirion CLI worker.',
    inputSchema: { taskId: 'string' },
    execute: () => executeStep('tirion_repair', () => repairFn(store.getStep('triage')))
  }));
  tools.register(tool({
    name: 'verify_tests',
    description: 'Run full test suite and coverage check.',
    inputSchema: { taskId: 'string' },
    execute: () => executeStep('verify_tests', testFn)
  }));
  tools.register(tool({
    name: 'sonar_gate',
    description: 'Run SonarQube Cloud scan and verify Quality Gate status.',
    inputSchema: { taskId: 'string' },
    execute: () => executeStep('sonar_gate', sonarFn)
  }));
  tools.register(tool({
    name: 'merge_or_revert',
    description: 'Merge to main only if tests pass AND SonarQube Quality Gate is OK; otherwise revert cleanly.',
    inputSchema: { taskId: 'string' },
    execute: () => executeStep('merge_or_revert', async () => {
      const triage = store.getStep('triage') || { taskId: activeTaskId, title: activeTaskId };
      const branch = store.getStep('prepare_branch')?.branch || '';
      const tests = store.getStep('verify_tests');
      const sonar = store.getStep('sonar_gate');
      const testsPassed = tests?.passed === true;
      const sonarOk = sonar?.status === 'OK';
      if (testsPassed && sonarOk) {
        const merge = await mergeFn({ taskId: triage.taskId, title: triage.title, branch });
        return { status: 'merged', taskId: triage.taskId, runId: activeRunId, triage, branch, tests, sonar, merge };
      }
      const reason = testsPassed
        ? `SonarQube Quality Gate failed: ${sonar?.status || 'UNKNOWN'} (${sonar?.error || 'gate did not pass'})`
        : `Unit tests failed: ${tests?.error || 'unknown error'}`;
      const revert = await revertFn({ taskId: triage.taskId, branch, reason });
      return { status: 'reverted', reason, taskId: triage.taskId, runId: activeRunId, triage, branch, tests, sonar, revert };
    })
  }));

  const runtime = new OmegaRuntime({ tools });
  const runner = new AgentWorkflowRunner({
    runtime,
    onEvent: (event) => {
      if (event.kind === 'workflow.checkpointed') {
        store.saveOmegaCheckpoint({ workflowRunId: event.workflowRunId, checkpoint: event.checkpoint });
      }
    }
  });

  const workflow = buildNightShiftWorkflow();
  const savedOmega = store.loadOmegaCheckpoint();
  let wfResult;
  if (savedOmega?.checkpoint) {
    log('SYSTEM', `Resuming Omega workflow from saved checkpoint (superstep ${savedOmega.checkpoint.superstep})`);
    wfResult = await runner.resume(workflow, { input: savedOmega.checkpoint.state.input }, { checkpoint: savedOmega.checkpoint });
  } else {
    wfResult = await runner.run(workflow, { input: { runId: activeRunId, taskId: activeTaskId } });
  }

  const finalOutcome = store.getStep('merge_or_revert') || {
    status: 'reverted',
    taskId: activeTaskId,
    runId: activeRunId,
    reason: wfResult?.error?.message || `Workflow halted with status: ${wfResult?.status || 'failed'}`
  };
  store.recordShiftOutcome(finalOutcome);
  store.clearActiveTask();
  return finalOutcome;
}

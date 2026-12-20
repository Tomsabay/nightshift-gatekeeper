import os from 'node:os';
import path from 'node:path';
import {
  FileSubagentSessionStore,
  LocalSandbox,
  SubagentSupervisor,
  compareSubagentSessionReplays,
  createShellSubagentProfile,
  createSubagentSessionReplay
} from '@future-agi/omega-core';

export function resolveDefaultTirionBin() {
  return process.env.TIRION_BIN || path.join(os.homedir(), '.local', 'bin', 'tirion');
}

export function createTirionProfile({
  id = 'tirion-build-worker',
  tirionBin = resolveDefaultTirionBin(),
  workspaceDir,
  provider = 'google',
  model = 'gemini-2.5-flash',
  prompt,
  timeoutMs = 240000
} = {}) {
  return createShellSubagentProfile({
    id,
    name: 'Tirion Headless Coding Agent',
    command: tirionBin,
    args: [
      '-C', workspaceDir,
      '--build-provider-profile', provider,
      '--build-base-model', model,
      '--mode', 'build',
      '--access', 'workspace',
      '--prompt', prompt
    ],
    timeoutMs
  });
}

export async function runSupervisedTirionTask({
  workspaceDir,
  stateDir,
  taskLabel = 'tirion-task',
  prompt,
  tirionBin = resolveDefaultTirionBin(),
  provider = 'google',
  model = 'gemini-2.5-flash',
  timeoutMs = 240000,
  customProfile
} = {}) {
  const sessionStorePath = path.join(stateDir, 'subagent-sessions.json');
  const store = new FileSubagentSessionStore(sessionStorePath);
  const supervisor = new SubagentSupervisor({ store });
  const sandbox = new LocalSandbox({ mode: 'local', root: workspaceDir, inheritEnv: true });

  const profile = customProfile || createTirionProfile({
    id: `tirion-${taskLabel.toLowerCase()}`,
    tirionBin,
    workspaceDir,
    provider,
    model,
    prompt,
    timeoutMs
  });

  const started = await supervisor.start({ task: prompt || taskLabel, profile, sandbox });
  const finished = await supervisor.wait(started.id);
  const replay = createSubagentSessionReplay(finished);
  const res = finished.result || {};

  return {
    sessionId: finished.id,
    status: finished.status,
    exitCode: res.exitCode ?? (finished.status === 'succeeded' ? 0 : 1),
    durationMs: res.durationMs ?? 0,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    replay
  };
}

export function compareWorkerReplays(baselineReplay, candidateReplay, maxDurationRegressionMs = 15000) {
  return compareSubagentSessionReplays(baselineReplay, candidateReplay, {
    maxDurationRegressionMs
  });
}

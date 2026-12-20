import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';

export function writeAtomicJson(filePath, data) {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const suffix = randomBytes(4).toString('hex');
  const tmpPath = `${filePath}.${process.pid}.${suffix}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  try {
    renameSync(tmpPath, filePath);
  } catch (err) {
    if (existsSync(tmpPath)) {
      unlinkSync(tmpPath);
    }
    throw err;
  }
}

export function readJsonSafe(filePath, fallback = null) {
  try {
    if (!existsSync(filePath)) {
      return fallback;
    }
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

export function appendJsonLine(filePath, record) {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const entry = { ts: new Date().toISOString(), ...record };
  appendFileSync(filePath, `${JSON.stringify(entry)}\n`, 'utf8');
}

export function readJsonLines(filePath) {
  if (!existsSync(filePath)) {
    return [];
  }
  const results = [];
  const lines = readFileSync(filePath, 'utf8').split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    try {
      results.push(JSON.parse(trimmed));
    } catch {
      // Ignore partial trailing lines from an ungraceful SIGKILL mid-write.
    }
  }
  return results;
}

export function appendShiftLog(logPath, phase, message) {
  const dir = path.dirname(logPath);
  mkdirSync(dir, { recursive: true });
  const now = new Date();
  const isoUtc = now.toISOString();
  const localTime = now.toTimeString().split(' ')[0];
  const line = `[${isoUtc}] [${localTime}] ${phase.padEnd(10)} ${message}\n`;
  appendFileSync(logPath, line, 'utf8');
}

export class CheckpointStore {
  constructor(stateDir) {
    this.stateDir = stateDir;
    this.checkpointPath = path.join(stateDir, 'checkpoint.json');
    this.omegaCheckpointPath = path.join(stateDir, 'omega-checkpoint.json');
    this.effectsPath = path.join(stateDir, 'effects.jsonl');
    this.historyPath = path.join(stateDir, 'history.jsonl');
  }

  load() {
    return readJsonSafe(this.checkpointPath, {
      runId: null,
      taskId: null,
      completedSteps: {},
      updatedAt: null
    });
  }

  saveStep(stepName, receipt) {
    const data = this.load();
    data.completedSteps = data.completedSteps || {};
    data.completedSteps[stepName] = receipt;
    data.updatedAt = new Date().toISOString();
    writeAtomicJson(this.checkpointPath, data);
  }

  hasStep(stepName) {
    const data = this.load();
    return Boolean(data.completedSteps && Object.hasOwn(data.completedSteps, stepName));
  }

  getStep(stepName) {
    const data = this.load();
    return data.completedSteps && Object.hasOwn(data.completedSteps, stepName)
      ? data.completedSteps[stepName]
      : null;
  }

  beginTask(runId, taskId) {
    writeAtomicJson(this.checkpointPath, {
      runId,
      taskId,
      completedSteps: {},
      updatedAt: new Date().toISOString()
    });
  }

  saveOmegaCheckpoint(payload) {
    writeAtomicJson(this.omegaCheckpointPath, payload);
  }

  loadOmegaCheckpoint() {
    return readJsonSafe(this.omegaCheckpointPath, null);
  }

  clearActiveTask() {
    writeAtomicJson(this.checkpointPath, {
      runId: null,
      taskId: null,
      completedSteps: {},
      updatedAt: new Date().toISOString()
    });
    if (existsSync(this.omegaCheckpointPath)) {
      unlinkSync(this.omegaCheckpointPath);
    }
  }

  recordEffect(effect) {
    appendJsonLine(this.effectsPath, effect);
  }

  readEffects() {
    return readJsonLines(this.effectsPath);
  }

  recordShiftOutcome(outcome) {
    appendJsonLine(this.historyPath, outcome);
  }

  readHistory() {
    return readJsonLines(this.historyPath);
  }
}

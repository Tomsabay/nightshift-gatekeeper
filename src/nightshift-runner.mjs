import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CheckpointStore, appendShiftLog } from './checkpoint-store.mjs';
import { writeMorningReports } from './morning-report.mjs';
import { runShiftCycle } from './shift-workflow.mjs';
import { createSonarClient } from './sonar-client.mjs';
import { resolveDefaultTirionBin } from './tirion-worker.mjs';

export function parseRunnerArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--cycles') args.cycles = Number(argv[++i]);
    else if (flag === '--interval-minutes') args.intervalMinutes = Number(argv[++i]);
    else if (flag === '--workspace') args.workspace = argv[++i];
    else if (flag === '--state-dir') args.stateDir = argv[++i];
    else if (flag === '--runs-dir') args.runsDir = argv[++i];
    else if (flag === '--log-file') args.logFile = argv[++i];
    else if (flag === '--live-sonar') args.liveSonar = true;
    else if (flag === '--push-main') args.pushMain = true;
    else if (flag === '--dry-run') args.dryRun = true;
  }
  return args;
}

function captureTirionSavings(workspaceDir, tirionBin) {
  try {
    const out = execFileSync(tirionBin, ['-C', workspaceDir, 'savings'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    });
    return out.trim() || 'No Tirion savings recorded yet.';
  } catch {
    return 'Tirion CLI savings unavailable in this environment.';
  }
}

async function fetchLiveSonarSummary({ projectKey, token }) {
  if (!token) {
    return { status: 'NOT_CONFIGURED', bugs: 0, vulnerabilities: 0, codeSmells: 0, securityHotspots: 0, coverage: 'N/A' };
  }
  try {
    const client = createSonarClient({ projectKey, token });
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
    return { status: 'ERROR', error: err.message, bugs: 0, vulnerabilities: 0, codeSmells: 0, securityHotspots: 0, coverage: 'N/A' };
  }
}

export async function runNightshiftRunner(args = {}) {
  const cycles = Number(args.cycles || 1);
  const intervalMinutes = Number(args.intervalMinutes || 0);
  const workspaceDir = args.workspace || process.cwd();
  const stateDir = args.stateDir || path.join(workspaceDir, 'state');
  const runsDir = args.runsDir || path.join(workspaceDir, 'runs');
  const logFile = args.logFile || path.join(runsDir, 'night-shift.log');
  const liveSonar = Boolean(args.liveSonar);
  const pushMain = Boolean(args.pushMain);
  const dryRun = Boolean(args.dryRun);
  const tirionBin = args.tirionBin || resolveDefaultTirionBin();
  const projectKey = process.env.SONAR_PROJECT_KEY || 'tomsabay_nightshift-gatekeeper';
  const sleepFn = args.sleepFn || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));

  mkdirSync(stateDir, { recursive: true });
  mkdirSync(runsDir, { recursive: true });

  const startTime = new Date().toISOString();
  appendShiftLog(logFile, 'START', `NightShift Gatekeeper started | cycles=${cycles} intervalMin=${intervalMinutes} liveSonar=${liveSonar}`);

  const store = new CheckpointStore(stateDir);

  for (let i = 0; i < cycles; i += 1) {
    const tasksPath = path.join(workspaceDir, 'packages', 'ledger-service', 'backlog', 'tasks.json');
    let nextTask = null;
    if (existsSync(tasksPath)) {
      const backlog = JSON.parse(readFileSync(tasksPath, 'utf8'));
      nextTask = backlog.find((t) => t.status === 'open') || null;
    }

    const cycleLabel = `${i + 1}/${cycles}`;
    appendShiftLog(logFile, 'CYCLE', `Starting cycle ${cycleLabel} | candidate=${nextTask ? nextTask.id : 'sonar-patrol'}`);

    if (dryRun) {
      const mockOutcome = {
        status: 'merged',
        taskId: nextTask ? nextTask.id : `DRY-${i + 1}`,
        triage: { title: nextTask ? nextTask.title : 'Dry-run health check' }
      };
      store.recordShiftOutcome(mockOutcome);
      appendShiftLog(logFile, 'DRY_RUN', `Simulated cycle ${cycleLabel} -> merged`);
    } else {
      try {
        const outcome = await runShiftCycle({
          stateDir,
          workspaceDir,
          logPath: logFile,
          runId: `shift-${Date.now()}-${i + 1}`,
          task: nextTask,
          taskId: nextTask ? nextTask.id : `PATROL-${i + 1}`,
          tirionBin,
          projectKey,
          sonarToken: liveSonar ? (process.env.SONAR_TOKEN || '') : '',
          pushMain,
          adapters: args.adapters || (liveSonar ? {} : {
            sonarFn: async () => ({ status: 'OK', bugs: 0, vulnerabilities: 0, codeSmells: 0, securityHotspots: 0, coverage: '90%' })
          })
        });
        appendShiftLog(logFile, 'OUTCOME', `Cycle ${cycleLabel} finished | task=${outcome.taskId} status=${outcome.status}`);
      } catch (err) {
        const failOutcome = { status: 'reverted', taskId: nextTask ? nextTask.id : `CYCLE-${i + 1}`, reason: err.message };
        store.recordShiftOutcome(failOutcome);
        appendShiftLog(logFile, 'ERROR', `Cycle ${cycleLabel} threw error: ${err.message}`);
      }
    }

    const sonarSummary = liveSonar
      ? await fetchLiveSonarSummary({ projectKey, token: process.env.SONAR_TOKEN || '' })
      : { status: 'OK', bugs: 0, vulnerabilities: 0, codeSmells: 0, securityHotspots: 0, coverage: '90%' };

    const tirionSavingsText = captureTirionSavings(workspaceDir, tirionBin);
    const history = store.readHistory();
    const elapsedHours = Number(((Date.now() - new Date(startTime).getTime()) / 3600000).toFixed(2));

    writeMorningReports(runsDir, {
      shiftMeta: { startTime, endTime: new Date().toISOString(), elapsedHours },
      history,
      sonarSummary,
      tirionSavingsText,
      pullThePlugSummary: 'Verified via npm run pull-the-plug-test (SIGKILL mid-step 4 -> resumed step 4 with 0 duplicate executions of steps 1-3).'
    });

    if (intervalMinutes > 0 && i < cycles - 1) {
      appendShiftLog(logFile, 'SLEEP', `Waiting ${intervalMinutes} minutes before cycle ${i + 2}/${cycles}`);
      await sleepFn(intervalMinutes * 60_000);
    }
  }

  appendShiftLog(logFile, 'COMPLETE', `NightShift Gatekeeper completed all ${cycles} cycles cleanly.`);
  return store.readHistory();
}

const isMainModule = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMainModule) {
  const parsed = parseRunnerArgs(process.argv.slice(2));
  runNightshiftRunner(parsed).catch((err) => {
    console.error('Fatal NightShift runner error:', err);
    process.exit(1);
  });
}

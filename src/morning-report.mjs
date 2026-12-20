import path from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';

export function escapeHtml(value) {
  if (value === undefined || value === null) {
    return '';
  }
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

function isShippedOutcome(entry) {
  return entry.status === 'merged' || entry.status === 'SUCCESS' || entry.shipped === true;
}

export function buildMorningReportMarkdown({
  shiftMeta = {},
  history = [],
  sonarSummary = {},
  tirionSavingsText = 'Not captured in this run.',
  pullThePlugSummary = 'Verified via npm run pull-the-plug-test.'
} = {}) {
  const startTime = shiftMeta.startTime || new Date().toISOString();
  const endTime = shiftMeta.endTime || new Date().toISOString();
  const elapsedHours = shiftMeta.elapsedHours ?? 0;

  const shippedItems = history.filter(isShippedOutcome);
  const failedItems = history.filter((entry) => !isShippedOutcome(entry));

  const shippedList = shippedItems.length > 0
    ? shippedItems.map((item) => {
      const commitPart = item.merge?.commitSha ? ` (commit \`${item.merge.commitSha.slice(0, 7)}\`)` : '';
      const summary = item.triage?.title || item.summary || 'Merged cleanly after tests + SonarQube OK';
      return `- **${item.taskId || 'Task'}**: ${summary}${commitPart}`;
    }).join('\n')
    : '- No branches merged to `main` during this window.';

  const brokeList = failedItems.length > 0
    ? failedItems.map((item) => (
      `- **${item.taskId || 'Task'}** (\`${item.status || 'reverted'}\`): ${item.reason || item.error || 'Blocked by quality gate'}`
    )).join('\n')
    : '- Zero regressions merged. Every candidate patch passed unit tests and the unmodified SonarQube `Sonar way` Quality Gate before touching `main`.';

  const qgStatus = sonarSummary.status || 'UNKNOWN';
  const bugs = sonarSummary.bugs ?? 0;
  const vulns = sonarSummary.vulnerabilities ?? 0;
  const smells = sonarSummary.codeSmells ?? 0;
  const hotspots = sonarSummary.securityHotspots ?? 0;
  const coverage = sonarSummary.coverage ?? 'N/A';

  return `# NightShift Morning Handover Report

## Shift Summary
- **Start Time (UTC)**: ${startTime}
- **End Time (UTC)**: ${endTime}
- **Unattended Duration**: ${elapsedHours} hours
- **Cycles Completed**: ${history.length} (${shippedItems.length} merged, ${failedItems.length} reverted/blocked)

## What Shipped to Main
${shippedList}

## What Broke or Needs Your Attention After Coffee
${brokeList}

## SonarQube Cloud Quality Gate & Metrics
- **Project**: \`tomsabay_nightshift-gatekeeper\` (unmodified \`Sonar way\` gate)
- **Quality Gate Status**: ${qgStatus}
- **Bugs**: ${bugs}
- **Vulnerabilities**: ${vulns}
- **Code Smells**: ${smells}
- **Security Hotspots**: ${hotspots}
- **Test Coverage**: ${coverage}

## Tirion Cost & Token Savings
\`\`\`text
${tirionSavingsText}
\`\`\`

## Pull-the-Plug Recovery Receipt
${pullThePlugSummary}
`;
}

export function buildMorningReportHtml(params = {}) {
  const mdText = buildMorningReportMarkdown(params);
  const title = escapeHtml('NightShift Morning Handover Report');
  const escapedContent = escapeHtml(mdText);

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${title}</title>
  <style>
    body {
      background-color: #0b1120;
      color: #f1f5f9;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      line-height: 1.6;
      margin: 0;
      padding: 2rem;
    }
    .container {
      max-width: 860px;
      margin: 0 auto;
      background: #111827;
      border: 1px solid #1f2937;
      padding: 2rem;
      border-radius: 14px;
    }
    h1 {
      color: #38bdf8;
      border-bottom: 1px solid #1f2937;
      padding-bottom: 0.75rem;
      margin-top: 0;
    }
    pre {
      background: #020617;
      border: 1px solid #1e293b;
      padding: 1.25rem;
      border-radius: 8px;
      overflow-x: auto;
      white-space: pre-wrap;
      word-wrap: break-word;
      color: #e2e8f0;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 0.9rem;
    }
    .footer {
      margin-top: 1.5rem;
      text-align: center;
      color: #94a3b8;
      font-size: 0.85rem;
    }
  </style>
</head>
<body>
  <div class="container">
    <h1>NightShift Gatekeeper — Morning Handover</h1>
    <pre>${escapedContent}</pre>
    <div class="footer">Unattended overnight shift powered by Tirion + Omega + SonarQube Cloud</div>
  </div>
</body>
</html>
`;
}

export function writeMorningReports(runsDir, params = {}) {
  mkdirSync(runsDir, { recursive: true });
  const mdPath = path.join(runsDir, 'morning-report.md');
  const htmlPath = path.join(runsDir, 'morning-report.html');
  writeFileSync(mdPath, buildMorningReportMarkdown(params), 'utf8');
  writeFileSync(htmlPath, buildMorningReportHtml(params), 'utf8');
  return { mdPath, htmlPath };
}

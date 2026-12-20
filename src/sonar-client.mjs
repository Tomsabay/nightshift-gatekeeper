import { existsSync, readFileSync } from 'node:fs';

export function createSonarClient({
  baseUrl = 'https://sonarcloud.io',
  projectKey,
  token,
  fetchImpl = fetch
} = {}) {
  if (!projectKey) {
    throw new Error('projectKey is required for SonarClient');
  }

  function getHeaders() {
    const headers = { Accept: 'application/json' };
    if (token) {
      const raw = token.includes(':') ? token : `${token}:`;
      headers.Authorization = `Basic ${Buffer.from(raw).toString('base64')}`;
    }
    return headers;
  }

  async function request(endpoint, queryParams = {}) {
    const urlObj = new URL(endpoint, baseUrl);
    for (const [key, value] of Object.entries(queryParams)) {
      if (value !== undefined && value !== null) {
        urlObj.searchParams.append(key, String(value));
      }
    }
    const res = await fetchImpl(urlObj.toString(), {
      method: 'GET',
      headers: getHeaders()
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`SonarQube API error ${res.status} on ${endpoint}: ${text}`);
    }
    return res.json();
  }

  return {
    async fetchQualityGate() {
      const data = await request('/api/qualitygates/project_status', { projectKey });
      const statusObj = data.projectStatus || data;
      return {
        status: statusObj.status || 'UNKNOWN',
        conditions: statusObj.conditions || []
      };
    },

    async fetchOpenIssues(limit = 20) {
      const data = await request('/api/issues/search', {
        componentKeys: projectKey,
        resolved: false,
        ps: limit,
        s: 'SEVERITY',
        asc: false
      });
      return (data.issues || []).map((issue) => ({
        key: issue.key,
        rule: issue.rule,
        severity: issue.severity,
        type: issue.type,
        component: issue.component,
        line: issue.line,
        message: issue.message
      }));
    },

    async fetchMeasures() {
      const metricKeys = 'bugs,vulnerabilities,code_smells,coverage,duplicated_lines_density,security_hotspots';
      const data = await request('/api/measures/component', {
        component: projectKey,
        metricKeys
      });
      const measures = data.component?.measures || [];
      const map = {};
      for (const m of measures) {
        map[m.metric] = m.value;
      }
      return map;
    },

    async pollCeTask(ceTaskId, { maxAttempts = 30, intervalMs = 2000, sleepFn } = {}) {
      const sleep = sleepFn || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        const data = await request('/api/ce/task', { id: ceTaskId });
        const task = data.task || data;
        if (task.status === 'SUCCESS') {
          return task;
        }
        if (task.status === 'FAILED' || task.status === 'CANCELED') {
          throw new Error(`Compute Engine task ${ceTaskId} finished with status: ${task.status}`);
        }
        await sleep(intervalMs);
      }
      throw new Error(`Compute Engine task ${ceTaskId} timed out after ${maxAttempts} attempts`);
    }
  };
}

export function parseCeTaskIdFromReport(reportTaskPath) {
  if (!existsSync(reportTaskPath)) {
    return null;
  }
  const lines = readFileSync(reportTaskPath, 'utf8').split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('ceTaskId=')) {
      return trimmed.slice('ceTaskId='.length).trim();
    }
  }
  return null;
}

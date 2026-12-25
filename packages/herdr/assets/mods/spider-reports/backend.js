// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan

const validId = id => typeof id === 'string' && /^[a-zA-Z0-9_][a-zA-Z0-9_-]*$/.test(id);
const text = value => typeof value === 'string' && value.trim() && !/[\u0000-\u001f\u007f]/.test(value);
const absolute = path => text(path) && /^(\/|[a-zA-Z]:[\\/])/.test(path) && !path.split(/[\\/]/).includes('..');

function parseReports(stdout) {
  const rows = JSON.parse(stdout);
  if (!Array.isArray(rows)) throw new Error('Invalid report list');
  const seen = new Set();
  return rows.map(row => {
    const { id, title, agent, spaceId, createdAt, unread, app, sessionId, accent } = row;
    if (!validId(id) || seen.has(id) || !text(title) || !text(agent) || !(spaceId === null || text(spaceId))
      || !Number.isSafeInteger(createdAt) || !Number.isFinite(new Date(createdAt).getTime())
      || typeof unread !== 'boolean' || !(app === 'Zed' || app === 'Firefox')) throw new Error('Invalid report');
    seen.add(id);
    return { id, title, agent, spaceId, createdAt, unread, app,
      ...(text(sessionId) && { sessionId }),
      ...(typeof accent === 'string' && /^#[0-9a-f]{6}$/i.test(accent) && { accent }) };
  });
}

export function createReportClient({ nodePath, cliPath, exec }) {
  async function request(...args) {
    if (!absolute(nodePath) || !absolute(cliPath)) throw new Error('Reports are not configured');
    const reply = await exec(nodePath, [cliPath, 'reports', ...args], { timeout: 15000 });
    if (reply.code !== 0) throw new Error('Report request failed');
    return reply.stdout;
  }
  return {
    async list() { return parseReports(await request('list')); },
    async open(id) {
      if (!validId(id)) throw new Error('Invalid report ID');
      await request('open', id);
    },
  };
}

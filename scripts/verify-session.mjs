// Isolated Electron restart, encrypted snapshots and model routing. Local model only.
import { _electron as electron } from 'playwright-core';
import electronPath from 'electron';
import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

await fs.mkdir('artifacts', { recursive: true });
const directory = await fs.mkdtemp(path.resolve('artifacts', 'session-'));
const inputs = [];
const server = http.createServer(async (req, res) => {
  if (req.method === 'GET') return res.end('<title>Session page</title>Session page');
  let raw = '';
  for await (const chunk of req) raw += chunk;
  inputs.push(JSON.parse(raw));
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'answer ' + inputs.length }] }],
    usage: { input_tokens: 100, output_tokens: 10 } }));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = 'http://127.0.0.1:' + server.address().port;
let app, page;
const errors = [];
const invoke = async (method, ...args) => {
  const response = await page.evaluate(([m, a]) => window.coco[m](...a), [method, args]);
  if (!response.ok) throw Error(response.error);
  return response.data;
};
async function launch() {
  const env = { ...process.env, COCO_USER_DATA: directory };
  delete env.COCO_DEV_URL; delete env.ELECTRON_RUN_AS_NODE;
  app = await electron.launch({ executablePath: env.COCO_SMOKE_EXECUTABLE || electronPath,
    args: env.COCO_SMOKE_EXECUTABLE ? [] : ['.'], cwd: process.cwd(), env });
  await app.firstWindow();
  for (let i = 0; i < 100; i++) {
    page = app.windows().find(tab => tab.url().endsWith('/dist/index.html'));
    if (page) break;
    await delay(50);
  }
  assert.ok(page, 'missing main window: ' + app.windows().map(p => p.url()));
  page.on('pageerror', error => errors.push(error.message));
  await page.locator('.agent-frame').first().waitFor({ timeout: 5000 }).catch(async error => {
    console.error(page.url(), errors, await page.locator('body').innerText());
    throw error;
  });
  return invoke('bootstrap');
}
async function complete(id, count) {
  for (let i = 0; i < 100; i++) {
    const tasks = (await invoke('bootstrap')).sessions[id];
    if (tasks.length === count && tasks.at(-1).status === 'completed') {
      await delay(100);
      return tasks.at(-1);
    }
    await delay(50);
  }
  throw Error('Task did not complete');
}
try {
  const initial = await launch();
  const ws = initial.workspaces[0], id = ws.id;
  const primary = await invoke('saveSettings', { ...initial.settings, model: 'model-one', baseUrl: origin + '/v1', apiKey: 'fake-one', inputPrice: 10 });
  const secondary = await invoke('saveSettings', { ...primary, profileId: 'new', profileName: 'second', model: 'model-two', apiKey: 'fake-two' });
  await invoke('configureAgent', id, id, { profileId: primary.profileId, tileLabel: 'A' });
  const second = await invoke('addAgent', id, { near: id, dir: 'down' });
  await invoke('openTile', id, ws.tiles[0].id, { kind: 'web', url: origin + '/page' });
  await invoke('send', id, 'first question', id);
  const task = await complete(id, 1);
  assert.equal(task.usage.estimatedCost, .001);
  await invoke('send', id, 'private second', second);
  await complete(second, 1);
  assert.deepEqual(inputs.map(r => r.model), ['model-one', 'model-two']);
  assert.ok(!JSON.stringify(inputs[1]).includes('first question'));
  await invoke('saveDraft', id, 'UNSENT_DRAFT');
  await app.close();
  const snapshot = await fs.readFile(path.join(directory, 'session.bin'));
  assert.ok(!snapshot.includes('UNSENT_DRAFT'));
  const restored = await launch();
  assert.equal(restored.activeId, id);
  assert.equal(restored.drafts[id], 'UNSENT_DRAFT');
  assert.equal(restored.workspaces[0].agents[0].tileLabel, 'A');
  assert.equal(restored.workspaces[0].agents.length, 2);
  assert.equal(restored.sessions[id][0].id, task.id);
  assert.equal(restored.sessions[id][0].result, 'answer 1');
  assert.equal(inputs.length, 2, 'restart does not replay tasks');
  await invoke('send', id, 'continue', id);
  await complete(id, 2);
  assert.ok(JSON.stringify(inputs.at(-1)).includes('first question'));
  assert.ok(!JSON.stringify(inputs.at(-1)).includes('private second'));
  await invoke('deleteHistory', task.id);
  assert.equal((await invoke('bootstrap')).sessions[id].length, 1);
  const next = await invoke('saveSettings', { ...secondary, baseUrl: 'http://localhost:9999/v1', apiKey: '' });
  assert.equal(next.hasApiKey, false);
  const isolated = await invoke('bootstrap');
  assert.equal(isolated.sessions[second].length, 0);
  assert.equal(isolated.sessions[id].length, 1);
  await invoke('clearHistory');
  assert.deepEqual(await invoke('historyList'), []);
  await invoke('saveSettings', { ...next, restoreSession: false });
  await app.close();
  const clean = await launch();
  assert.notEqual(clean.activeId, id);
  assert.deepEqual(clean.drafts, {});
  assert.deepEqual(errors, []);
  console.log('PASS: separate providers, cost, encrypted draft, session continuity, history deletion, endpoint isolation and opt-out');
} finally {
  await app?.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}

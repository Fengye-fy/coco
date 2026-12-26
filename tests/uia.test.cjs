const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { createInterface } = require('node:readline');
const { WorkspaceManager } = require('../electron/workspaces.cjs');
const { WorkspaceTools } = require('../electron/tools.cjs');
const { NativeHost } = require('../electron/native.cjs');

test('real WinForms UIA reads, writes, toggles and invokes only the bound window without pixels', {
  skip: process.platform !== 'win32', timeout: 30000,
}, async t => {
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
    path.resolve(__dirname, '../scripts/fixtures/controls.ps1')], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const host = new NativeHost('uia');
  t.after(() => { child.kill(); host.close(); });
  const lines = createInterface({ input: child.stdout });
  let errors = '';
  child.stderr.on('data', chunk => { errors += chunk; });
  const [hwnd] = await Promise.race([once(lines, 'line'), once(child, 'exit').then(() => { throw Error(errors); })]);
  assert.match(hwnd, /^\d+$/);
  const manager = Object.assign(Object.create(WorkspaceManager.prototype), {
    workspaces: new Map(), inputLock: Promise.resolve(), emit() {}, uia: host,
    createEngine: () => ({ active: () => false }), waitStable: async () => {},
    capture: async () => assert.fail('unexpected capture'), input: async () => assert.fail('unexpected physical input'),
  });
  const ws = manager.createWorkspace(), tile = manager.tileByLabel(ws, 'A');
  Object.assign(tile, { kind: 'app', hwnd, pid: child.pid, title: 'Fixture', status: 'ready' });
  const tools = new WorkspaceTools(manager, ws.id);
  tools.usage = {};
  const ui = (action, args = {}) => tools.execute('ui', { tile: 'A', action, ...args });
  const first = await tools.execute('look', { tile: 'A' });
  assert.match(first.text, /UIA ready/);
  assert.doesNotMatch(first.text, /secret-password|private-edit/);
  const id = text => {
    const match = first.text.split('\n').find(line => line.startsWith('#') && line.includes(text));
    assert.ok(match, text + '\n' + first.text);
    return Number(match.match(/^#(\d+)/)[1]);
  };
  const project = id('项目'), team = id('Team'), consent = id('preview'), button = id('Check');
  await assert.rejects(ui('fill', { element: id('protected'), text: 'bad' }), /保护/);
  const result = await ui('fill_form', { fields: [{ element: project, text: '项目818' }, { element: team, text: 'QA' }] });
  assert.match(result.text, /2\/2 verified/);
  assert.doesNotMatch(result.text, /项目818/);
  assert.match((await ui('toggle', { element: consent })).text, /checked=on/);
  const clicked = await ui('click', { element: button });
  assert.ok(!clicked.isError, clicked.text);
  assert.match((await ui('wait_until', { query: 'Verified 818', seconds: 2 })).text, /Verified 818/);
  assert.match((await ui('read_list', { query: 'Venus' })).text, /Venus/);
  await tools.execute('look', { tile: 'A' });
  const selection = await ui('select', { element: id('Mercury') });
  assert.match(selection.text, /Mercury.*selected/);
  assert.ok(!tools.usage.captures);
  await assert.rejects(host.call('ui', { op: 'read', hwnd, pid: child.pid + 1 }), /窗口|changed/);
  assert.equal(tools.usage.verifiedFields, 2);
});

test('a small overlapping window between sampling points blocks fallback screen pixels', {
  skip: process.platform !== 'win32', timeout: 20000,
}, async t => {
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
    path.resolve(__dirname, '../scripts/fixtures/native-input.ps1')], { windowsHide: true, env: { ...process.env, COCO_TEST_OCCLUSION: '1' } });
  const io = new NativeHost('io');
  t.after(() => { child.kill(); io.close(); });
  const [hwnd] = await once(createInterface({ input: child.stdout }), 'line');
  assert.match(hwnd, /^\d+$/);
  await assert.rejects(io.call('capture', { hwnd, pid: child.pid, max: 300 }), /遮挡/);
  const safe = await io.call('capture', { hwnd, pid: child.pid, max: 500, lossless: true,
    region: { x: 500, y: 200, width: 400, height: 600 } });
  assert.match(safe.pixels, /^iVBOR/);
  assert.equal(safe.path, '');
});

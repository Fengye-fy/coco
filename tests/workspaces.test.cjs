const { test } = require('node:test');
const assert = require('node:assert/strict');
const { WorkspaceManager } = require('../electron/workspaces.cjs');
const { NativeHost } = require('../electron/native.cjs');
const { WorkspaceTools } = require('../electron/tools.cjs');

function manager() {
  return Object.assign(Object.create(WorkspaceManager.prototype), {
    workspaces: new Map(), inputLock: Promise.resolve(), emit() {}, waitFor: async () => true,
    createEngine: () => ({ stopped: 0, stop() { this.stopped++; }, active() { return false; } }),
  });
}
function setup() {
  const m = manager(), ws = m.createWorkspace();
  return { m, ws, tile: m.tileByLabel(ws, 'A'), agent: m.agent(ws.id) };
}
function webView(tile) {
  const events = [];
  const image = { getSize: () => ({ width: 1000, height: 800 }), isEmpty: () => false, toJPEG: () => Buffer.from([42]) };
  const webContents = {
    getURL: () => 'https://example.org/', isDestroyed: () => false, isLoadingMainFrame: () => false,
    capturePage: async () => image, sendInputEvent: event => events.push(event),
  };
  tile.kind = 'web';
  tile.status = 'ready';
  tile.view = { webContents, getBounds: () => ({ x: 60, y: 60, width: 1000, height: 800 }) };
  return { webContents, events, image };
}

test('a late attach is released even when the original request times out', async () => {
  const { m, ws, tile } = setup();
  const calls = [];
  m.layoutHost = { call: async (action, args) => {
    calls.push([action, args.hwnd, args.pid]);
    if (action === 'attach') throw new Error('timeout');
  } };
  await assert.rejects(m.adopt(ws, tile, { hwnd: '42', pid: 123 }), /timeout/);
  assert.deepEqual(calls, [['attach', '42', 123], ['release', '42', 123]]);
  assert.equal(m.attaching.size, 0);
});

test('two launches reserve two different tiles before layout is available', async () => {
  const { m, ws } = setup(), entries = ['left', 'right'].map(name => ({ id: name, name }));
  m.apps = async () => ({ apps: entries });
  m.launch = async (_ws, tile) => tile;
  const launched = await Promise.all(entries.map(entry => m.agentOpenApp(ws.id, entry.name)));
  assert.deepEqual(launched.map(tile => tile.label), ['A', 'B']);
  assert.equal(launched[0].opening, false);
});

test('explicit assignment survives tile closure and reservation failure, and never expands to shared access', async () => {
  const { m, ws, tile, agent } = setup();
  m.configureAgent(ws.id, agent.id, { tileLabel: 'a' });
  m.loadWeb = async (_ws, t) => { t.kind = 'web'; return t; };
  assert.equal((await m.agentOpenWeb(ws.id, 'example.org')).label, 'B');
  const gate = Promise.withResolvers();
  m.waitFor = () => gate.promise;
  const pending = m.agentOpenWeb(ws.id, 'example.org', undefined, 'A');
  await assert.rejects(m.agentOpenWeb(ws.id, 'example.org', undefined, 'A'), /正在打开/);
  gate.resolve(true);
  await pending;
  await m.agentClose(ws.id, 'A', undefined, agent.id);
  assert.equal(agent.engine.stopped, 0);
  assert.equal(agent.tileLabel, 'A');
  assert.equal(m.tileByLabel(ws, 'A').kind, 'empty');
  assert.equal(tile.closed, true);
  const current = m.tileByLabel(ws, 'A');
  const controller = new AbortController();
  m.waitFor = () => Promise.resolve().then(() => controller.abort());
  await assert.rejects(m.agentOpenWeb(ws.id, 'example.org', controller.signal, 'A'), /停止/);
  assert.equal(current.kind, 'empty');
  assert.equal(current.opening, false);
  await m.closeTile(ws.id, current.id);
  assert.equal(agent.engine.stopped, 1);
  assert.equal(m.tileByLabel(ws, 'A').kind, 'empty');
});

test('two simultaneous closes always leave one usable workspace', async () => {
  const { m, ws } = setup(), other = m.createWorkspace();
  const results = await Promise.allSettled([m.closeWorkspace(ws.id), m.closeWorkspace(other.id)]);
  assert.equal(results.filter(r => r.status === 'rejected').length, 1);
  assert.equal(m.workspaces.size, 1);
  assert.equal(m.get(m.activeId).closing, false);
});

test('window adoption rejects an unrelated app, wrong WSA package and ambiguous candidates', async () => {
  const { m, tile } = setup();
  const app = { id: 'Microsoft.WindowsNotepad_8wekyb3d8bbwe!App', name: '记事本' };
  const unrelated = { hwnd: '20', process: 'other', title: 'Notepad' };
  const target = { hwnd: '21', process: 'Notepad', title: 'Untitled - Notepad' };
  const sibling = { hwnd: '22', process: 'WsaClient', className: 'test.unrelated' };
  m.windows = async () => [unrelated, sibling];
  await assert.rejects(m.waitWindow(tile, new Set(), app, 10), /手动选择/);
  await assert.rejects(m.waitWindow(tile, new Set(), { android: true, id: 'test.expected' }, 10), /安卓/);
  m.windows = async () => [unrelated, target];
  assert.equal(await m.waitWindow(tile, new Set(), app, 10), target);
  m.windows = async () => [target, { ...target, hwnd: '23' }];
  await assert.rejects(m.waitWindow(tile, new Set(), app, 10), /多个候选/);
});

test('an in-flight HWND is reserved, then released if attachment completes after cancellation', async () => {
  const { m, ws, tile } = setup(), gate = Promise.withResolvers(), events = [];
  const candidate = { hwnd: '123', pid: 10, process: 'Mock' };
  m.layoutHost = { call: async (name, args) => { events.push([name, args.hwnd]); if (name === 'attach') await gate.promise; } };
  const controller = new AbortController();
  const first = m.adopt(ws, tile, candidate, controller.signal);
  await assert.rejects(m.adopt(ws, m.addTile(ws.id), candidate), /已经/);
  controller.abort();
  gate.resolve();
  await assert.rejects(first, /停止/);
  assert.deepEqual(events, [['attach', '123'], ['release', '123']]);
  assert.equal(m.attaching.size, 0);
});

test('cancelling while waiting for the OS lock or while revealing never sends input', async () => {
  const { m, ws, tile } = setup(), events = [];
  Object.assign(tile, { status: 'ready', kind: 'app', hwnd: 'fake' });
  const gate = Promise.withResolvers();
  m.inputLock = gate.promise;
  m.reveal = async () => events.push('reveal');
  m.nativeInput = async () => events.push('input');
  const click = { action: 'click', x: 50, y: 50 }, first = new AbortController();
  const pending = m.input(ws.id, 'A', click, first.signal);
  first.abort();
  await assert.rejects(pending, /停止/);
  gate.resolve();
  await m.inputLock;
  assert.deepEqual(events, []);
  const second = new AbortController();
  m.reveal = async () => second.abort();
  await assert.rejects(m.input(ws.id, 'A', click, second.signal), /停止/);
  await m.inputLock;
  assert.deepEqual(events, []);
});

test('cancellation keeps a pending action out of the native host pipe', async () => {
  const native = new NativeHost('mock'), gate = Promise.withResolvers(), controller = new AbortController();
  let starts = 0;
  native.start = async () => { starts++; throw new Error('host must not start'); };
  native.tail = gate.promise;
  const pending = native.call('click', {}, 500, controller.signal);
  controller.abort();
  gate.resolve();
  await assert.rejects(pending, /停止/);
  assert.equal(starts, 0);
});

test('long text stops at a Unicode code point boundary between native batches', async () => {
  const { m, tile } = setup(), controller = new AbortController(), chunks = [];
  tile.hwnd = 'fake';
  m.io = { call: async (_name, args) => { chunks.push(args.text); controller.abort(); } };
  await assert.rejects(m.nativeInput(tile, { action: 'type', text: 'a'.repeat(15) + '😀' + 'b'.repeat(600) }, controller.signal), /停止/);
  assert.deepEqual(chunks, ['a'.repeat(15) + '😀']);
});

test('tile locking holds across work, allows other tiles and skips cancelled work', async () => {
  const { m, ws } = setup(), order = [], gate = Promise.withResolvers(), controller = new AbortController();
  m.addTile(ws.id);
  const first = m.withTileLock(ws.id, 'A', null, async () => { order.push('start'); await gate.promise; order.push('finish'); });
  const cancelled = m.withTileLock(ws.id, 'A', controller.signal, () => order.push('cancelled'));
  const second = m.withTileLock(ws.id, 'A', null, () => order.push('next'));
  await m.withTileLock(ws.id, 'B', null, () => order.push('other'));
  controller.abort();
  await assert.rejects(cancelled, /停止/);
  gate.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(order, ['start', 'other', 'finish', 'next']);
});

test('transient first capture is retried, cropped in view coordinates, and actions invalidate sibling observations', async () => {
  const { m, ws, tile } = setup(), { webContents, image, events } = webView(tile);
  const rects = [];
  webContents.capturePage = async rect => {
    rects.push(rect);
    if (rects.length === 1) throw new Error('UnknownVizError');
    return image;
  };
  await m.capture(ws.id, 'A', 1400, null, { x: 100, y: 250, width: 650, height: 750 });
  assert.deepEqual(rects[1], { x: 100, y: 200, width: 650, height: 600 });
  assert.equal(rects.length, 2);
  await assert.rejects(m.capture(ws.id, 'A', 1400, null, { x: -10, y: 0, width: 500, height: 500 }), /截图区域/);
  const tools = new WorkspaceTools(m, ws.id);
  await tools.execute('look', { tile: 'A', mode: 'image' });
  const click = { tile: 'A', action: 'click', x: 100, y: 200 };
  await m.input(ws.id, 'A', click);
  await assert.rejects(tools.execute('act', click), /变化/);
  assert.equal(events.filter(event => event.type === 'mouseDown').length, 1);
});

test('cancelled initial web load never dispatches a click', async () => {
  const { m, ws, tile } = setup(), { events } = webView(tile), controller = new AbortController();
  tile.status = 'loading';
  const pending = m.input(ws.id, 'A', { action: 'click', x: 100, y: 200 }, controller.signal);
  controller.abort();
  await assert.rejects(pending);
  assert.equal(events.length, 0);
});

test('session round trip keeps stable ids and assignments, never credentials, queued work, local files or HWNDs', async () => {
  const { m, ws, tile, agent } = setup();
  const clone = m.addAgent(ws.id, { near: agent.id, dir: 'right' });
  m.configureAgent(ws.id, clone, { tileLabel: 'A', profileId: 'second' });
  Object.assign(tile, { kind: 'web', url: 'https://example.org/items?p=2#private' });
  Object.assign(m.addTile(ws.id), { kind: 'web', url: 'https://example.org/login?access_token=private' });
  Object.assign(m.addTile(ws.id), { kind: 'web', url: 'file:///C:/private' });
  Object.assign(m.addTile(ws.id), { kind: 'app', hwnd: 'private' });
  agent.queue.push({ id: '1', prompt: 'private' });
  const snapshot = m.serializableState();
  assert.equal(JSON.stringify(snapshot).includes('private'), false);
  const restored = manager(), opened = [];
  restored.loadWeb = async (_ws, _tile, url) => opened.push(url);
  assert.equal(await restored.restoreState(null), false);
  assert.equal(await restored.restoreState(snapshot), true);
  assert.equal(restored.activeId, ws.id);
  assert.deepEqual(opened, ['https://example.org/items?p=2']);
  assert.equal(restored.agent(ws.id, clone).tileLabel, 'A');
  assert.equal(restored.agent(ws.id, clone).profileId, 'second');
  assert.deepEqual(restored.agent(ws.id).queue, []);
  assert.deepEqual([...restored.get(ws.id).tiles.keys()], [...ws.tiles.keys()]);
  assert.equal(restored.tileByLabel(restored.get(ws.id), 'D').kind, 'empty');
});

test('recycling a workspace name does not regrant the old folder, including on restart', async () => {
  const { m, ws } = setup();
  const survivor = m.createWorkspace();
  const folders = { get: name => name === ws.name ? process.cwd() : null };
  m.folders = folders;
  await m.closeWorkspace(ws.id);
  const fresh = m.createWorkspace();
  assert.equal(fresh.name, ws.name);
  assert.equal(fresh.folder, null);
  const restored = manager();
  restored.folders = folders;
  assert.ok(await restored.restoreState(m.serializableState()));
  assert.equal(restored.get(fresh.id).folder, null);
  assert.equal(restored.get(survivor.id).folder, null);
});

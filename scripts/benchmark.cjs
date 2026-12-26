// Reproducible on a checkout containing the 0.6.1 base commit. Only fixture data
// enters the stateless Responses client. fetchImpl captures the payload locally.
const { app, BrowserWindow } = require('electron');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = path.join(__dirname, '..');
const artifactDir = path.join(root, 'artifacts');
fs.mkdirSync(artifactDir, { recursive: true });
const output = fs.mkdtempSync(path.join(artifactDir, 'bench-'));
app.setPath('userData', path.join(output, 'profile'));
app.disableHardwareAcceleration();
const base = 'e61ca782f1f84f4fe849a450f9af55a0bbc9952a';
const current = path.join(root, 'electron');
const old = path.join(output, 'baseline');
const names = ['项目名称', '申请部门', '负责人', '城市', '计划日期', '地点', '参与人数', '备注'];
const data = ['新产品试用', '研发部', '小林', '苏州', '2026-12-28', '1号楼', '6', '需要投影仪'];
const goal = '将这些信息填入 A 中的表单，不要提交。' + names.map((name, i) => name + '=' + data[i]).join('，');
const settings = { apiKey: 'mock-key', baseUrl: 'https://example.invalid/v1', model: 'fixture', requestTimeout: 30, maxSteps: 20 };
const plan = status => ['update_plan', { steps: [{ title: '核对并填写登记表，不提交', status }], explanation: '' }];
const html = n => '<!doctype html><meta charset="utf-8"><title>活动登记表</title><body style="font:12px sans-serif">' +
  '<form onsubmit="event.preventDefault();window.submitted=true">' +
  names.map(name => '<input type="text" aria-label="' + name + '"><br>').join('') +
  '<button>提交</button></form><p>活动信息</p><p>请检查所填信息，未确认前请勿提交。</p><p>' +
  '填表说明文字。'.repeat(n) + '</p>';
function baseline() {
  fs.mkdirSync(old);
  for (const name of ['agent', 'tools', 'context', 'ocr', 'provider', 'config', 'workspaces', 'folder', 'native']) {
    const file = name + '.cjs';
    fs.writeFileSync(path.join(old, file), execFileSync('git', ['show', base + ':electron/' + file], { cwd: root, windowsHide: true }));
  }
}
async function trial(win, version, size) {
  const dir = version === '0.6.1' ? old : current;
  const { AgentEngine } = require(path.join(dir, 'agent.cjs'));
  const { WorkspaceManager } = require(path.join(dir, 'workspaces.cjs'));
  const { WorkspaceTools } = require(path.join(dir, 'tools.cjs'));
  const { requestResponse } = require(path.join(dir, 'provider.cjs'));
  const wc = win.webContents, packets = [];
  const manager = Object.assign(Object.create(WorkspaceManager.prototype), {
    workspaces: new Map(), inputLock: Promise.resolve(), emit() {}, createEngine: () => ({ active: () => false }),
    capture: () => assert.fail('unexpected capture'),
  });
  const ws = manager.createWorkspace(), tile = manager.tileByLabel(ws, 'A');
  Object.assign(tile, { view: { webContents: wc, getBounds: () => win.getContentBounds() }, status: 'ready', kind: 'web',
    title: '活动登记表', url: 'https://example.invalid/form' });
  await wc.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html(size)));
  let reads = 0;
  const web = manager.web.bind(manager);
  manager.web = (...args) => { if (args[2].action === 'read') reads++; return web(...args); };
  const tools = new WorkspaceTools(manager, ws.id);
  const batch = version === 'batch';
  const fields = data.map((text, element) => ({ element, text }));
  const steps = [plan('in_progress'), ['look', { tile: 'A' }]];
  if (batch) steps.push(['ui', { action: 'fill_form', tile: 'A', fields }]);
  else for (const field of fields) steps.push(['web', { action: 'fill', tile: 'A', ...field }]);
  steps.push(plan('completed'));
  const request = async (config, input, options) => requestResponse(config, input, { ...options,
    fetchImpl: async (_url, { body }) => {
      const parsed = JSON.parse(body);
      packets.push(parsed);
      if (packets.length === 3) for (const name of names) assert.ok(parsed.input.at(-1).output.includes(name));
      const pair = steps.shift();
      const item = pair ? { type: 'function_call', name: pair[0], call_id: 'call-' + packets.length, arguments: JSON.stringify(pair[1]) }
        : { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '已填写八项，未提交。' }] };
      return { status: 200, ok: true, text: async () => JSON.stringify({ status: 'completed', output: [item] }) };
    },
  });
  const engine = new AgentEngine({ tools, request, emit() {}, config: { secret: () => settings }, history: { upsert: async () => {} } });
  await engine.send(goal);
  await engine.runningPromise;
  assert.equal(engine.task.status, 'completed', engine.task.error);
  const errors = engine.task.events.filter(e => e.kind === 'error');
  assert.deepEqual(errors, []);
  assert.ok(!await wc.executeJavaScript('window.submitted'));
  assert.deepEqual(await wc.executeJavaScript('Array.from(document.querySelectorAll("input"), el => el.value)'), data);
  const requests = packets.length;
  const bytes = packets.reduce((sum, body) => sum + Buffer.byteLength(JSON.stringify(body)), 0);
  const inputs = packets.flatMap(packet => packet.input);
  const copies = inputs.filter(item => item.output?.includes('请检查所填信息')).length;
  const images = inputs.flatMap(item => item.content || []).filter(item => item.type === 'input_image').length;
  fs.writeFileSync(path.join(output, version + '-' + size + '.json'), JSON.stringify(packets));
  assert.equal(images, 0);
  if (batch) {
    assert.equal(engine.task.usage.verifiedFields, 8);
    assert.equal(reads, 1);
    assert.equal(copies, 1);
  }
  return { version, size, requests, reads, copies, images, bytes, elapsedMs: engine.task.usage.elapsedMs };
}
app.whenReady().then(async () => {
  baseline();
  const win = new BrowserWindow({ show: false, width: 1120, height: 780, webPreferences: { sandbox: true, backgroundThrottling: false } });
  const summary = [];
  for (const size of [0, 220]) {
    const before = await trial(win, '0.6.1', size);
    const single = await trial(win, 'single', size);
    const batch = await trial(win, 'batch', size);
    assert.ok(batch.bytes < single.bytes && single.bytes < before.bytes);
    summary.push(before, single, batch);
  }
  win.destroy();
  fs.writeFileSync(path.join(output, 'summary.json'), JSON.stringify(summary, null, 2));
  console.table(summary);
  console.log('Local mock requests:', output);
}).then(() => app.exit(0), error => { console.error(error); app.exit(1); });

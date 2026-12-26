import { waitForTile } from './tile-ready.mjs';
// End-to-end check using only a local mock model, a web tile and disposable WinForms windows.
import { _electron as electron } from 'playwright-core';
import electronPath from 'electron';
import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const root = process.cwd();
const artifacts = path.join(root, 'artifacts');
await fs.mkdir(artifacts, { recursive: true });
const directory = await fs.mkdtemp(path.join(artifacts, 'smoke-'));
const requests = [];
let script = [];
const fixture = `<!doctype html><html><head><title>coco fixture</title><style>
body{margin:0;font:22px "Segoe UI",sans-serif;height:3000px;background:#fff}
#task-input{position:fixed;left:0;top:0;width:100%;height:38%;font-size:26px;box-sizing:border-box;border:0;background:#f4efe9;padding:16px}
#save{position:fixed;left:0;top:42%;width:100%;height:18%;font-size:26px}
#result{position:fixed;top:66%;left:20px;margin:0}</style></head>
<body><textarea id="task-input" aria-label="报告标题"></textarea><button id="save" onclick="document.getElementById('result').textContent=document.getElementById('task-input').value">保存</button><p id="result">等待测试</p></body></html>`;
const message = text => ({ id: 'mock', status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }] });
let turn = 0;
const server = http.createServer(async (req, res) => {
  if (req.method === 'GET') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(fixture); return; }
  let body = '';
  for await (const chunk of req) body += chunk;
  const data = JSON.parse(body);
  requests.push(data);
  res.writeHead(200, { 'Content-Type': 'application/json' });
  if (!data.tools) { res.end(JSON.stringify(message('OK · 测试成功'))); return; }
  const step = script.shift();
  const next = typeof step === 'function' ? step(data.input.at(-1)?.output || '') : step;
  if (typeof next === 'string') res.end(JSON.stringify(message(next)));
  else res.end(JSON.stringify({ id: `mock-${++turn}`, status: 'completed', output: [{ type: 'function_call', call_id: `call-${turn}`, name: next[0], arguments: JSON.stringify(next[1]) }] }));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const outputs = () => requests.flatMap(r => r.input).filter(item => item.type === 'function_call_output').map(item => item.output);
const images = request => request.input.filter(item => Array.isArray(item.content)).flatMap(item => item.content).filter(part => part.type === 'input_image').length;

// Run native input only against this test's own WinForms window. A new Notepad
// window can restore personal tabs, so it is unsuitable for destructive key tests.
let app, page, fixtureProcess;
const inputLog = path.join(directory, 'input.log');
async function openFixture(controls = false) {
  if (!controls) await fs.writeFile(inputLog, '');
  fixtureProcess = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, controls ? 'scripts/fixtures/controls.ps1' : 'scripts/fixtures/native-input.ps1')], {
    windowsHide: true, env: { ...process.env, COCO_SMOKE_TARGET_ONLY: '1', COCO_INPUT_FIXTURE_LOG: inputLog }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  fixtureProcess.stderr.on('data', bytes => { stderr = (stderr + bytes).slice(-2000); });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Fixture timeout. ' + stderr)), 15000);
    fixtureProcess.once('error', reject);
    fixtureProcess.once('exit', () => { clearTimeout(timer); reject(new Error('Fixture exited. ' + stderr)); });
    createInterface({ input: fixtureProcess.stdout }).on('line', line => {
      try {
        const result = JSON.parse(line);
        if (controls && Number.isSafeInteger(result)) { clearTimeout(timer); resolve(String(result)); }
        if (result.target) { clearTimeout(timer); resolve(result.target); }
      } catch { /* Wait for the fixture JSON. */ }
    });
  });
}
const errors = [];
const env = { ...process.env, COCO_USER_DATA: path.join(directory, 'user-data') };
delete env.ELECTRON_RUN_AS_NODE;
delete env.COCO_DEV_URL;
try {
  app = await electron.launch({ executablePath: process.env.COCO_SMOKE_EXECUTABLE || electronPath, args: process.env.COCO_SMOKE_EXECUTABLE ? [] : ['.'], cwd: root, env, timeout: 30000 });
  page = await app.firstWindow();
  page.on('pageerror', error => errors.push(error.message));
  await page.getByText('在右边的工作区里，我替你动手。').waitFor();
  await app.evaluate(({ BrowserWindow, screen }) => {
    const win = BrowserWindow.getAllWindows()[0];
    const { x, y, width, height } = screen.getPrimaryDisplay().workArea;
    win.setBounds({ x, y, width: Math.min(width, 1480), height: Math.min(height, 900) });
    win.show(); win.focus();
  });

  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByLabel('API 地址').fill(`${origin}/v1`);
  await page.getByLabel(/API Key/).fill('smoke-key');
  await page.getByLabel('模型').fill('mock-vision');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await page.getByText('设置已保存').waitFor();
  await page.getByRole('button', { name: '测试连接' }).click();
  await page.getByText(/连接成功/).waitFor();
  await page.getByRole('button', { name: '测试视觉' }).click();
  await page.getByText(/视觉可用/).waitFor();
  assert.ok(requests.at(-1).input[0].content.some(part => part.type === 'input_image'));
  await page.getByRole('button', { name: '返回', exact: true }).click();
  console.log('PASS: settings, encrypted key, connection and vision tests');

  await page.getByLabel('网址').fill(origin);
  await page.getByLabel('网址').press('Enter');
  await page.locator('.tile .url').waitFor();
  await page.waitForFunction(() => document.querySelector('.tile .url')?.value.includes('127.0.0.1'));
  await waitForTile(page, null, tile => tile.url.startsWith(origin) && tile.title === 'coco fixture');
  console.log('PASS: launcher opens a web tile');

  script = [
    ['look', { mode: 'image' }],
    ['act', { tile: 'A', action: 'click', x: 500, y: 180 }],
    ['act', { tile: 'A', action: 'type', observe: 'image', text: 'coco 视觉验证' }],
    ['web', { tile: 'A', action: 'read' }],
    ['web', { tile: 'A', action: 'click_element', element: 1 }],
    ['act', { tile: 'A', action: 'scroll', amount: 3, observe: 'image' }],
    ['request_user_input', { question: '继续吗？' }],
    '网页拼贴验证完成。',
  ];
  await page.getByLabel('给 coco 的消息').fill('SMOKE：验证网页拼贴');
  await page.getByLabel('给 coco 的消息').press('Enter');
  await page.getByPlaceholder('回答 coco…').waitFor({ timeout: 60000 });
  await page.getByLabel('给 coco 的消息').fill('继续');
  await page.getByLabel('给 coco 的消息').press('Enter');
  await page.getByText('网页拼贴验证完成。').waitFor({ timeout: 30000 });
  const pageState = await app.evaluate(async ({ webContents }, url) => {
    const wc = webContents.getAllWebContents().find(item => item.getURL().startsWith(url));
    return wc.executeJavaScript('({ result: document.getElementById("result").textContent, scroll: window.scrollY })');
  }, origin);
  assert.equal(pageState.result, 'coco 视觉验证');
  assert.ok(pageState.scroll > 0, 'scrolling down moves the page down');
  assert.ok(outputs().some(text => text.includes('"tag":"button"') && text.includes('保存')));
  assert.ok(outputs().includes('继续'));
  const webRequests = requests.filter(r => r.tools);
  assert.deepEqual(webRequests.map(images), [0, 1, 0, 1, 0, 0, 1, 0], 'only explicit images, never replayed');
  assert.match(webRequests[2].input.at(-1).output, /#1 button 保存/);
  assert.match(webRequests[5].input.at(-1).output, /coco 视觉验证/);
  assert.ok(await page.locator('.shot').count() >= 3, 'thumbnails show in the agent panel');
  console.log('PASS: agent sees the web tile, clicks, types Chinese, reads, clicks an element, scrolls, asks the user');

  const startStructured = requests.length;
  script = [
    ['ui', { tile: 'A', action: 'read' }],
    ['ui', { tile: 'A', action: 'fill_form', fields: [{ element: 0, text: '结构化验证' }] }],
    ['ui', { tile: 'A', action: 'click', element: 1 }],
    ['ui', { tile: 'A', action: 'wait_until', query: '结构化验证', seconds: 3 }],
    '控件操作验证完成。',
  ];
  await page.getByLabel('给 coco 的消息').fill('SMOKE：通过控件核验网页');
  await page.getByLabel('给 coco 的消息').press('Enter');
  await page.getByText('控件操作验证完成。').waitFor({ timeout: 30000 });
  const structured = requests.slice(startStructured);
  assert.ok(structured.every(r => images(r) === 0 && r.tools.some(tool => tool.name === 'ui')));
  assert.match(structured[2].input.at(-1).output, /1\/1 verified/);
  assert.match(structured[4].input.at(-1).output, /结构化验证/);
  assert.equal(structured.length, 5);
  console.log('PASS: structured web operation through renderer, agent, tool, native web view and model payload');

  if (process.platform === 'win32' && !process.argv.includes('--web-only')) {
    const wsId = await page.evaluate(async () => (await window.coco.bootstrap()).data.activeId);
    const target = await openFixture();
    const tileId = await page.evaluate(async id => (await window.coco.addTile(id, { dir: 'right' })).data, wsId);
    const opened = await page.evaluate(async ([id, tile, target]) => window.coco.openTile(id, tile, target), [wsId, tileId, { kind: 'window', hwnd: target }]);
    assert.ok(opened.ok, opened.error);
    await waitForTile(page, wsId, t => t.id === tileId, 30000);
    const body = await page.evaluate(id => { const el = [...document.querySelectorAll('.tile')].find(t => t.querySelector('.tile-label')?.textContent === 'B'); const r = el.querySelector('.tile-body').getBoundingClientRect(); return { width: r.width * devicePixelRatio, height: r.height * devicePixelRatio }; }, tileId);
    script = [
      ['look', { tile: 'B', mode: 'image' }],
      ['look', { tile: 'B' }],
      ['act', { tile: 'B', action: 'click', x: 500, y: 500 }],
      ['act', { tile: 'B', action: 'type', text: 'coco 原生输入' }],
      ['act', { tile: 'B', action: 'key', key: 'CTRL+A' }],
      '原生拼贴验证完成。',
    ];
    await page.getByLabel('给 coco 的消息').fill('SMOKE：验证原生拼贴');
    await page.getByLabel('给 coco 的消息').press('Enter');
    await page.getByText('原生拼贴验证完成。').waitFor({ timeout: 60000 });
    const ocr = requests.find(r => r.input.at(-1)?.output?.includes('B (app)') && r.input.at(-1).output.includes(' OCR '));
    assert.ok(ocr, JSON.stringify(outputs().slice(-6)));
    assert.match(ocr.input.at(-1).output, /\d+,\d+ .*保存文件.*823/);
    assert.equal(images(ocr), 0);
    const nativeTask = await page.evaluate(async () => Object.values((await window.coco.bootstrap()).data.sessions).flat().at(-1));
    assert.equal(nativeTask.usage.captures, 2, 'one explicit image and one local OCR. No per-key captures');
    assert.equal(nativeTask.usage.ocrReads, 1);
    assert.equal(nativeTask.usage.sentImages, 1);
    assert.ok(nativeTask.usage.uiaReads >= 1, 'try Windows controls before falling back on painted text');
    console.log('PASS: desktop OCR returned Chinese and digits once, with no per-action capture or image payload');
    const look = outputs().find(text => text.startsWith('Screenshot of B'));
    const [w, h] = look.match(/(\d+)×(\d+)/).slice(1).map(Number);
    assert.ok(Math.abs(w - body.width) <= 3 && Math.abs(h - body.height) <= 3, `window ${w}×${h} fills the tile body ${body.width}×${body.height}`);
    const log = await fs.readFile(inputLog, 'utf8');
    const typed = log.split('\n').filter(row => row.startsWith('key|input-target|')).map(row => row.split('|')[2].trimEnd() || ' ').join('');
    assert.ok(typed.includes('coco 原生输入'), 'Expected Chinese text on the dedicated input target');
    assert.ok(log.includes('mouse|input-target|'));
    assert.ok(!outputs().some(text => text.includes('"error"')), 'no tool errors');
    await page.evaluate(async ([id, tile]) => window.coco.closeTile(id, tile), [wsId, tileId]);
    console.log('PASS: Dedicated Windows fixture embedded in tile B, placed to the pixel, captured, clicked, typed Chinese, closed');
    fixtureProcess?.kill();
    const targetControls = await openFixture(true);
    const controlsId = await page.evaluate(async id => (await window.coco.addTile(id, { dir: 'right' })).data, wsId);
    const attached = await page.evaluate(async ([id, tile, hwnd]) => window.coco.openTile(id, tile, { kind: 'window', hwnd }),
      [wsId, controlsId, targetControls]);
    assert.ok(attached.ok, attached.error);
    await waitForTile(page, wsId, t => t.id === controlsId, 30000);
    let preview, check;
    const startControls = requests.length;
    script = [
      ['look', { tile: 'B' }],
      text => {
        const find = name => Number(text.split('\n').find(row => row.startsWith('#') && row.includes(name))?.match(/^#(\d+)/)?.[1]);
        preview = find('preview'); check = find('Check');
        return ['ui', { tile: 'B', action: 'fill_form', fields: [{ element: find('项目'), text: '项目818' }, { element: find('Team'), text: 'QA' }] }];
      },
      () => ['ui', { tile: 'B', action: 'toggle', element: preview }],
      () => ['ui', { tile: 'B', action: 'click', element: check }],
      ['ui', { tile: 'B', action: 'wait_until', query: 'Verified 818', seconds: 2 }],
      'Windows 控件验证完成。',
    ];
    await page.getByLabel('给 coco 的消息').fill('SMOKE：使用 Windows 控件');
    await page.getByLabel('给 coco 的消息').press('Enter');
    await page.getByText('Windows 控件验证完成。').waitFor({ timeout: 30000 });
    const windows = requests.slice(startControls);
    const usage = await page.evaluate(async () => Object.values((await window.coco.bootstrap()).data.sessions).flat().at(-1).usage);
    assert.match(windows[1].input.at(-1).output, /UIA ready/);
    assert.match(windows.at(-1).input.at(-1).output, /Verified 818/);
    assert.doesNotMatch(JSON.stringify(windows), /private-edit|secret-password/);
    assert.equal(usage.captures, 0);
    assert.equal(usage.sentImages, 0);
    assert.equal(usage.verifiedFields, 2);
    assert.ok(usage.uiaReads >= 1);
    await page.evaluate(async ([id, tile]) => window.coco.closeTile(id, tile), [wsId, controlsId]);
    console.log('PASS: embedded Windows control tree, form, toggle and button with zero captures');
  }

  await page.screenshot({ path: path.join(directory, 'coco-renderer.png') });
  assert.deepEqual(errors, []);
  console.log(`PASS: no renderer errors. Screenshots in ${directory}`);
} catch (error) {
  if (page && !page.isClosed()) await page.screenshot({ path: path.join(directory, 'smoke-failure.png') }).catch(() => {});
  console.error('Model requests:', requests.length, 'Last outputs:', outputs().slice(-4));
  throw error;
} finally {
  await app?.close();
  fixtureProcess?.kill();
  await new Promise(resolve => server.close(resolve));
}

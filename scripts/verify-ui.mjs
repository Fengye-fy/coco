// Real Electron renderer with an isolated local profile and a loopback model.
// No desktop input, external requests, workspace folders or real credentials.
import { _electron as electron } from 'playwright-core';
import electronPath from 'electron';
import { strict as assert } from 'node:assert';
import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';

const artifacts = path.join(process.cwd(), 'artifacts');
await fs.mkdir(artifacts, { recursive: true });
const folder = await fs.mkdtemp(path.join(artifacts, 'ui-'));
const userData = path.join(folder, 'user-data');
const env = { ...process.env, COCO_USER_DATA: userData };
delete env.ELECTRON_RUN_AS_NODE;
delete env.COCO_DEV_URL;
const requests = [], errors = [];
let held;
function respond(res, text) {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({
    status: 'completed', usage: { input_tokens: 100, output_tokens: 50 },
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }],
  }));
}
const server = http.createServer(async (req, res) => {
  if (req.method !== 'POST') { res.writeHead(404); res.end(); return; }
  let raw = '';
  for await (const chunk of req) raw += chunk;
  requests.push({ model: JSON.parse(raw).model, auth: req.headers.authorization });
  if (requests.length === 1) held = res;
  else respond(res, '队列任务完成');
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const endpoint = 'http://127.0.0.1:' + server.address().port + '/v1';
let app, page;
const button = name => page.getByRole('button', { name, exact: true });
const field = name => page.getByLabel(name, { exact: true });
const editor = () => field('给 coco 的消息');
const state = () => page.evaluate(async () => (await window.coco.bootstrap()).data);
const agent = async () => (await state()).workspaces[0].agents[0];
async function until(test, what) {
  const deadline = Date.now() + 15000;
  while (!(await test())) {
    if (Date.now() > deadline) throw Error('Timed out waiting for ' + what);
    await new Promise(resolve => setTimeout(resolve, 40));
  }
}
async function start() {
  app = await electron.launch({
    executablePath: process.env.COCO_SMOKE_EXECUTABLE || electronPath,
    args: process.env.COCO_SMOKE_EXECUTABLE ? [] : ['.'], cwd: process.cwd(), env,
  });
  page = await app.firstWindow();
  page.setDefaultTimeout(15000);
  page.on('pageerror', e => errors.push(e.message));
  await editor().waitFor();
}
async function saveProfile(name, model, key) {
  await field('配置名称').fill(name);
  await field('API 地址').fill(endpoint);
  await page.getByLabel(/API Key/).fill(key);
  await field('模型').fill(model);
  await field('输入单价').fill('1');
  await field('输出单价').fill('2');
  await button('保存').click();
  await until(async () => (await state()).settings.model === model && await button('保存').isEnabled(), 'profile ' + name);
}
async function send(text) {
  await editor().fill(text);
  await editor().press('Enter');
  await until(async () => (await editor().inputValue()) === '' && await editor().isEnabled(), 'composer to reset');
}

try {
  await start();
  await button('设置').click();
  assert.equal(await field('观察方式').inputValue(), 'smart');
  assert.match(await page.locator('.mode-hint').innerText(), /优先读取/);
  const android = page.locator('.android-settings summary');
  await android.click();
  assert.equal(await field('已授权的本机 ADB 地址').inputValue(), '');
  await page.locator('.settings-section').evaluate(node => node.scrollIntoView({ block: 'start' }));
  assert.ok(await page.locator('.form').evaluate(node => node.scrollWidth <= node.clientWidth + 1));
  await page.locator('.side-page').screenshot({ path: path.join(folder, 'observation-settings.png') });
  await android.click();
  await field('观察方式').selectOption('vision');
  assert.match(await page.locator('.mode-hint').innerText(), /默认发送/);
  await field('观察方式').selectOption('text');
  assert.match(await page.locator('.mode-hint').innerText(), /禁止截屏/);
  assert.ok(await button('测试视觉').isDisabled());
  await saveProfile('配置一', 'mock-1', 'key-one');
  assert.equal((await state()).settings.observationMode, 'text');
  const blocked = await page.evaluate(async () => window.coco.testConnection({ observationMode: 'vision' }, true));
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /纯文字/);
  assert.equal(requests.length, 0);
  console.log('PASS: observation modes, including a pure-text transport guard before any network access');
  const first = (await state()).settings.profileId;
  await button('新增配置').click();
  await saveProfile('配置二', 'mock-2', 'key-two');
  const second = (await state()).settings.profileId;
  assert.notEqual(first, second);
  await field('切换配置').selectOption(first);
  await until(async () => await field('模型').inputValue() === 'mock-1', 'first profile loaded');
  await button('保存').click();
  await until(async () => (await state()).settings.profileId === first && await button('保存').isEnabled(), 'default changed');
  await button('返回').click();
  await field('分身配置').selectOption(second);
  await until(async () => (await agent()).profileId === second, 'agent profile');
  await field('分配拼贴').selectOption('A');
  await until(async () => (await agent()).tileLabel === 'A', 'agent tile');
  console.log('PASS: configurable default and independent agent model and tile');

  const prompt = '测试任务模板';
  await editor().fill(prompt);
  await button('任务模板').click();
  await button('将当前草稿存为模板').click();
  await button('收起列表').click();
  await editor().fill('');
  await button('任务模板').click();
  await button(prompt).click();
  assert.equal(await editor().inputValue(), prompt);
  assert.equal(requests.length, 0, 'template selection never runs a task');
  await button('发送').click();
  await until(() => !!held, 'held request');
  assert.deepEqual(requests[0], { model: 'mock-2', auth: 'Bearer key-two' });
  await send('排队任务一');
  await send('排队任务二');
  await button('查看队列').click();
  await button('移出队列 2').click();
  await until(async () => (await agent()).queue.length === 1, 'cancel pending item');
  await button('收起列表').click();
  respond(held, '第一个任务完成');
  await page.getByText('队列任务完成', { exact: true }).waitFor();
  assert.equal(requests.length, 2);
  assert.equal((await agent()).queue.length, 0);
  const usage = page.locator('.task-usage summary').first();
  assert.match(await usage.innerText(), /150 Token.*0 张截图.*0\.00020/);
  await usage.click();
  assert.match(await page.locator('.task-usage').first().innerText(), /模型请求 1 次/);
  assert.match(await page.locator('.task-usage').first().innerText(), /Windows 控件读取 0 次.*安卓读取 0 次.*OCR 0 次/);
  await page.locator('.task-usage').first().screenshot({ path: path.join(folder, 'task-usage.png') });
  await usage.click();
  console.log('PASS: templates, queue execution and cancellation, usage and price estimate');

  const draft = '重启后保留草稿';
  await editor().fill(draft);
  const id = (await agent()).id;
  await until(async () => (await state()).drafts[id] === draft, 'draft reached session store');
  const closing = app.waitForEvent('close', { timeout: 15000 });
  await button('关闭').click();
  await closing;
  app = null;
  await start();
  assert.equal((await state()).settings.observationMode, 'text');
  await until(async () => (await editor().inputValue()) === draft, 'recovered draft');
  assert.equal((await agent()).id, id);
  assert.equal(await field('分配拼贴').inputValue(), 'A');
  assert.equal(await field('分身配置').inputValue(), second);
  await page.getByText('队列任务完成', { exact: true }).waitFor();
  assert.equal(requests.length, 2);
  console.log('PASS: real restart restores assignments, draft and completed tasks without replay');

  await editor().fill('');
  await button('历史').click();
  await page.locator('.h-head').filter({ hasText: prompt }).click();
  await button('填入输入框').click();
  assert.equal(await editor().inputValue(), prompt);
  assert.equal(requests.length, 2, 'history reuse requires explicit send');
  await button('历史').click();
  const exported = path.join(folder, 'export.json');
  await app.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath });
  }, exported);
  await page.locator('.h-head').first().waitFor();
  await button('导出全部').click();
  await until(async () => (await fs.stat(exported).catch(() => null))?.size > 0 && await button('导出全部').isEnabled(), 'history export');
  assert.equal(JSON.parse(await fs.readFile(exported, 'utf8')).length, 2);
  await page.locator('.h-head').first().click();
  page.once('dialog', dialog => dialog.accept());
  await button('删除').click();
  await until(async () => await page.locator('.h-head').count() === 1, 'delete one item');
  page.once('dialog', dialog => dialog.accept());
  await button('清空历史').click();
  await page.getByText('还没有任务记录', { exact: true }).waitFor();
  await button('返回').click();
  assert.equal(await page.locator('.turn').count(), 0);
  await button('设置').click();
  await field('切换配置').selectOption(second);
  await until(async () => await field('模型').inputValue() === 'mock-2', 'second profile loaded');
  page.once('dialog', dialog => dialog.accept());
  await button('删除配置').click();
  await until(async () => (await state()).settings.profiles.length === 1, 'remove profile');
  assert.equal((await agent()).profileId, '');
  assert.deepEqual(errors, []);
  console.log('PASS: reuse, export, delete, clear history and remove profile. Artifacts:', folder);
} catch (error) {
  if (page && !page.isClosed()) await page.screenshot({ path: path.join(folder, 'failure.png') }).catch(() => {});
  console.error('Artifacts:', folder, 'Page errors:', errors);
  throw error;
} finally {
  await app?.close().catch(() => {});
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}

// No network, model, user profile or desktop input. Exercise Chromium's real DOM,
// accessibility API and the same workspace boundary used by packaged coco.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { WorkspaceManager } = require('../electron/workspaces.cjs');
const { WorkspaceTools } = require('../electron/tools.cjs');
const artifacts = path.join(__dirname, '..', 'artifacts');
fs.mkdirSync(artifacts, { recursive: true });
const profile = fs.mkdtempSync(path.join(artifacts, 'controls-'));
app.setPath('userData', profile);
app.disableHardwareAcceleration();

const html = String.raw`<!doctype html><meta charset="UTF-8"><title>登记表</title>
<style>body{font:16px sans-serif} input{width:130px} label{display:block} #icon:before{content:'返回'}</style>
<form id="signup" onsubmit="event.preventDefault();window.sent++">
  <label>项目名称<input></label>
  <label for="department">部门</label><input id="department">
  <label>城市<select><option>杭州</option><option>苏州</option></select></label>
  <button id="save" type="button" onclick="document.querySelector('[role=status]').textContent='已保存'">保存</button>
  <input type="password" value="hidden-password" aria-label="密码">
  <button id="icon" type="button"></button>
</form>
<p role="status">等待</p>
<table aria-label="人员"><tr><th>姓名</th><th>课程</th></tr><tr><td>小林</td><td>物理<textarea>hidden-note</textarea></td></tr></table>
<ul><li>第一条</li><li>第二条</li></ul>
<div role="search"><input type="search" aria-label="查找"><button onclick="document.querySelector('li').textContent='匹配结果'">搜索</button></div>
<div id="shadow"></div>
<script>
  window.sent=0;
  document.querySelector('#shadow').attachShadow({mode:'open'}).innerHTML='<button aria-label="内部操作"></button>';
</script>`;

async function run() {
  const win = new BrowserWindow({ show: false, width: 980, height: 820, webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false } });
  const wc = win.webContents;
  const manager = Object.assign(Object.create(WorkspaceManager.prototype), {
    workspaces: new Map(), inputLock: Promise.resolve(), emit() {},
    createEngine: () => ({ active: () => false }), capture: async () => assert.fail('unexpected capture'),
  });
  const ws = manager.createWorkspace(), tile = manager.tileByLabel(ws, 'A');
  Object.assign(tile, { view: { webContents: wc, getBounds: () => win.getContentBounds() }, status: 'ready', kind: 'web' });
  const load = () => wc.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
  const read = () => manager.web(ws.id, 'A', { action: 'read' });
  const evaluate = code => wc.executeJavaScript(code);
  const tools = new WorkspaceTools(manager, ws.id);
  await load();
  const first = await read();
  assert.equal(first.controls[0].text, '项目名称');
  assert.equal(first.controls[1].text, '部门');
  assert.equal(first.controls[3].text, '保存');
  assert.ok(first.controls.some(c => c.text === '内部操作'));
  assert.ok(first.controls.some(c => c.text === '返回'), JSON.stringify(first.controls));
  assert.equal(first.ax, 1);
  assert.equal(wc.debugger.isAttached(), false);
  const repeated = await read();
  assert.ok(repeated.controls.some(c => c.text === '返回'));
  assert.ok(!repeated.ax, 'reuse cached accessible names until the DOM changes');
  assert.ok(!JSON.stringify(first).includes('hidden-'));
  await evaluate("document.body.insertAdjacentHTML('afterbegin','<button>新按钮</button>')");
  const second = await read();
  assert.equal(second.controls.find(c => c.text === '保存').element, 3);
  assert.equal(await evaluate("document.querySelectorAll('[data-coco-id]').length"), 0);
  await evaluate("document.querySelector('#save').textContent = '删除'");
  assert.notEqual((await read()).controls.find(c => c.text === '删除').element, 3);
  await assert.rejects(manager.web(ws.id, 'A', { action: 'click_element', element: 3 }), /变化|消失/);
  assert.equal(await evaluate('window.sent'), 0);
  console.log('PASS: DOM + Chromium AX, shadow tree, no field values, stable and invalidated IDs');
  await load();
  tools.invalidate();
  tools.usage = {};
  const ui = (action, args = {}) => tools.execute('ui', { tile: 'A', action, ...args });
  const look = () => tools.execute('look', { tile: 'A' });
  const snapshot = await look();
  assert.match(snapshot.text, /#3 button 保存/);
  assert.match(snapshot.text, /#2 combobox 城市/);
  const fields = [{ element: 0, text: '新项目' }, { element: 1, text: '研发' }, { element: 2, text: '苏州' }];
  await assert.rejects(ui('fill_form', { fields: [...fields, { element: 3, text: 'x' }] }), /填写/);
  await assert.rejects(ui('batch', { fields: [{ action: 'click', element: 3, text: 'x' }] }), /仅支持/);
  await assert.rejects(ui('fill', { element: 4, text: 'x' }), /保护/);
  assert.equal(await evaluate('document.querySelector("input").value'), '');
  const filled = await ui('fill_form', { fields });
  assert.match(filled.text, /3\/3 verified/);
  assert.ok(!JSON.stringify(filled).includes('新项目'));
  assert.deepEqual(await evaluate('[...document.forms[0].elements].slice(0,3).map(el=>el.value)'), ['新项目', '研发', '苏州']);
  assert.equal(await evaluate('window.sent'), 0);
  const click = await ui('click', { element: 3 });
  assert.match(click.text, /已保存/);
  assert.doesNotMatch(click.text, /项目名称/);
  assert.match((await ui('read_table')).text, /小林 \| 物理/);
  assert.doesNotMatch((await ui('read_table')).text, /hidden-/);
  assert.equal((await ui('read_list', { offset: 1 })).text, '第二条');
  assert.equal(tools.usage.verifiedFields, 3);
  assert.ok(!tools.usage.captures);
  const search = await ui('search', { text: '物理' });
  assert.match(search.text, /匹配结果/);
  const timer = evaluate('setTimeout(()=>document.querySelector("p").textContent="任务完成",250); true');
  await timer;
  assert.match((await ui('wait_until', { query: '任务完成', seconds: 3 })).text, /任务完成/);
  const found = await ui('find', { query: '城市' });
  assert.match(found.text, /#2 combobox/);
  assert.doesNotMatch(found.text, /小林/);
  await assert.rejects(ui('click', { element: 3 }), /编号/);
  console.log('PASS: local form verification, no submit, search, table/list, changes only, wait for text and targeted reads');
  await look();
  await evaluate("document.querySelector('input').oninput=()=>document.querySelector('#department').replaceWith(document.createElement('input')); true");
  const partial = await ui('fill_form', { fields });
  assert.ok(partial.isError, partial.text);
  assert.match(partial.text, /1\/3/);
  await assert.rejects(ui('fill', { element: 0, text: 'retry' }), /读取/);
  console.log('PASS: stopped on replacement without replay or stale writes');
  // srcdoc inherits the parent origin unless sandboxed. Check nested-frame
  // offsets, border, padding, outer occlusion and child-document replacement.
  await load();
  tools.invalidate();
  tools.policy = 'text';
  await evaluate('document.body.replaceChildren(); true');
  const embed = async (id, markup, sandbox = false) => evaluate('(' + ((id, markup, sandbox) =>
    new Promise(resolve => {
      const frame = document.createElement('iframe');
      frame.id = id;
      frame.style.cssText = 'width:600px;height:230px;margin-left:51px;padding:9px;border:4px solid gray';
      if (sandbox) frame.setAttribute('sandbox', '');
      frame.onload = () => resolve(true);
      frame.srcdoc = markup;
      document.body.append(frame);
    })).toString() + ')(' + JSON.stringify(id) + ',' + JSON.stringify(markup) + ',' + sandbox + ')');
  await embed('main', '<label>课程编号<input></label><button onclick="document.querySelector(\'p\').textContent=\'已调整\'">调整课程</button>' +
    '<p>待调整</p><table><tr><td>编程</td><td>101</td></tr></table><input type="password" value="internal-secret">');
  await embed('hidden', '<button>不可读取的子文档</button>', true);
  const frameView = await look();
  assert.match(frameView.text, /#0 textbox 课程编号/);
  assert.match(frameView.text, /#1 button 调整课程/);
  assert.doesNotMatch(frameView.text, /internal-secret|不可读取的子文档/);
  assert.match((await ui('read_table')).text, /编程 \| 101/);
  assert.match((await ui('fill', { element: 0, text: 'A104' })).text, /1\/1 verified/);
  assert.match((await ui('click', { element: 1 })).text, /已调整/);
  const inside = 'document.querySelector("#main").contentDocument';
  assert.equal(await evaluate(inside + '.querySelector("input").value'), 'A104');
  await evaluate(inside + '.querySelector("p").textContent="blocked";document.body.insertAdjacentHTML("beforeend",\'<div id="mask" style="position:fixed;inset:0;z-index:9"></div>\'); true');
  const blocked = await ui('click', { element: 1 });
  assert.ok(blocked.isError && blocked.text.includes('遮挡'), blocked.text);
  assert.equal(await evaluate(inside + '.querySelector("p").textContent'), 'blocked');
  await evaluate('document.querySelector("#mask").remove(); true');
  await look();
  await evaluate('new Promise(resolve=>{ const frame=document.querySelector("#main"); frame.onload=()=>resolve(true); frame.srcdoc="<button>调整课程</button>"; })');
  await assert.rejects(manager.web(ws.id, 'A', { action: 'click_element', element: 1 }), /变化|消失/);
  assert.ok(!tools.usage.captures);
  console.log('PASS: same-origin iframe controls, tables, real click, occlusion, navigation, sandbox and password isolation');
  win.destroy();
}
app.whenReady().then(run).then(() => app.exit(0), error => { console.error(error); app.exit(1); });

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { WorkspaceTools } = require('../electron/tools.cjs');
const { AgentEngine } = require('../electron/agent.cjs');
const { readAndroid } = require('../electron/automation/android.cjs');
const { requestResponse } = require('../electron/provider.cjs');
const { DEFAULTS, validateSettings } = require('../electron/config.cjs');
const { connectQueue } = require('../electron/sessions.cjs');
const ocr = require('../electron/ocr.cjs');
const call = (n, name, args) => ({ output: [{ type: 'function_call', name, call_id: 'test-' + n, arguments: JSON.stringify(args) }] });
const reply = text => ({ output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }] });
const settings = { ...DEFAULTS, apiKey: 'mock-key', model: 'mock', maxSteps: 30 };
const tick = () => new Promise(resolve => setImmediate(resolve));
const makeEngine = (request, tools, opts) => new AgentEngine({
  request, config: { secret: () => ({ ...settings, ...opts }) }, emit() {}, history: { upsert: async () => {} }, tools,
});
async function run(engine) { await engine.send('填写资料，不要提交'); await engine.runningPromise; }

function setup(kind = 'web') {
  const calls = [], stats = {}, data = ['first', 'second', 'third'];
  const manager = {
    version: 1, revision() { return this.version; },
    describe: () => [{ tile: 'A', kind, title: 'Form', url: 'https://user:pw@example.org/search?token=secret#secret' }],
    capture: async () => {
      calls.push('capture');
      return { dataUrl: 'image', title: '', tile: { kind }, width: 100, height: 100 };
    },
    nativeControls: async () => null,
    web: async (_ws, _tile, args) => {
      calls.push(args.action);
      return { title: 'Form', text: 'Long body '.repeat(100), controls: data.map((text, element) => ({ element, text, role: 'textbox', tag: 'input' })) };
    },
    webControl: async (_ws, _tile, { element, op, text }) => {
      calls.push(op);
      if (op === 'set') { manager.version++; data[element] = text; }
      return op !== 'verify' || data[element] === text;
    },
  };
  const tools = new WorkspaceTools(manager, 'ws');
  tools.usage = stats;
  return { tools, manager, stats, calls, data };
}

test('smart observations use UIA or DOM, visual mode defaults to images, and fallback OCR stays on device', async t => {
  const { tools, manager, stats, calls } = setup('app');
  t.mock.method(ocr, 'recognize', async () => ['10,20 Example']);
  const look = args => tools.execute('look', { tile: 'A', ...args });
  manager.nativeControls = async () => ({ source: 'uia', text: 'ready', controls: [] });
  assert.equal((await look()).source, 'uia');
  assert.deepEqual(calls, []);
  manager.nativeControls = async () => null;
  const fallback = await look();
  assert.equal(fallback.source, 'ocr');
  assert.equal(fallback.images, undefined);
  assert.equal(stats.captures, 1);
  assert.equal(stats.ocrReads, 1);
  tools.policy = 'vision';
  assert.equal((await look()).images.length, 1);
  assert.equal(stats.captures, 2);
  assert.equal(stats.uiaReads, 2);
});

test('strict text mode prevents capture, OCR and image requests before an action or network access', async () => {
  const { tools, calls } = setup('app');
  tools.policy = 'text';
  assert.ok((await tools.execute('look', { tile: 'A' })).isError);
  for (const mode of ['ocr', 'image']) {
    await assert.rejects(tools.execute('look', { mode }), /纯文字/);
    await assert.rejects(tools.execute('act', { tile: 'A', action: 'key', key: 'ENTER', observe: mode }), /纯文字/);
    await assert.rejects(tools.execute('web', { tile: 'A', action: 'navigate', observe: mode }), /纯文字/);
    await assert.rejects(tools.execute('ui', { tile: 'A', action: 'click', element: 0, observe: mode }), /只支持控件/);
  }
  await assert.rejects(tools.execute('look', { tile: 'A', region: { x: 0, y: 0, width: 50, height: 50 } }), /纯文字/);
  await assert.rejects(tools.execute('ui', { tile: 'A', action: 'wait_until', query: 'ok' }), /未发现/);
  await assert.rejects(requestResponse({ ...settings, observationMode: 'text' },
    [{ role: 'user', content: [{ type: 'input_image', image_url: 'x' }] }], { fetchImpl: assert.fail }), /纯文字/);
  assert.deepEqual(calls, []);
  assert.doesNotMatch(JSON.stringify(tools.schemas()), /"image"|"ocr"/);
});

test('scoped opening respects a named tile, rejects stale batches and strips URL secrets', async () => {
  const { tools, manager, data } = setup();
  manager.agentOpenWeb = async (id, url, signal, label) => ({ label, url });
  assert.match((await tools.execute('tiles', { action: 'open_web', tile: 'a', url: 'https://example.org/?token=secret' })).text, /tile A: https:\/\/example.org\./);
  const original = manager.describe()[0];
  manager.describe = () => [{ ...original, title: original.url, error: 'Failed to load file:///C:/secret/info' }];
  assert.doesNotMatch(await tools.summary(), /secret|pw|token=/);
  assert.doesNotMatch((await tools.execute('tiles', { action: 'list' })).text, /secret|pw|token=/);
  await tools.execute('look', { tile: 'A' });
  manager.version++;
  await assert.rejects(tools.execute('ui', { tile: 'A', action: 'batch', fields: [{ element: 0, text: 'bad' }] }), /变化/);
  assert.equal(data[0], 'first');
});

test('automatic observation bodies are delivered once, retries keep evidence, and a verified form requires just one read', async () => {
  const { tools, calls } = setup();
  const inputs = [];
  const engine = makeEngine(async (_s, input, options) => {
    inputs.push(JSON.stringify(input));
    assert.ok(options.tools.some(t => t.name === 'ui'));
    if (inputs.length === 1) return call(1, 'look', { tile: 'A' });
    if (inputs.length === 2) throw Object.assign(Error('offline'), { retryable: true });
    if (inputs.length === 3) return call(2, 'look', { tile: 'A' });
    if (inputs.length === 4) return call(3, 'ui', { action: 'fill_form', tile: 'A', fields: [{ element: 0, text: 'abc' }, { element: 1, text: 'def' }] });
    return reply('Done');
  }, tools);
  engine.sleep = async () => {};
  await run(engine);
  assert.equal(engine.task.status, 'completed', engine.task.error);
  assert.match(inputs[1], /Long body/);
  assert.match(inputs[2], /Long body/);
  assert.equal(inputs[3].split('Long body').length, 101);
  assert.doesNotMatch(inputs[4], /Long body/);
  assert.match(inputs[4], /2\/2 verified/);
  assert.equal(calls.filter(op => op === 'read').length, 2, 'one read plus the mandatory reconnect read');
  assert.equal(engine.task.usage.requests, 5);
  assert.equal(engine.task.usage.captures, 0);
  assert.equal(engine.task.usage.sentImages, 0);
  assert.equal(engine.task.usage.verifiedFields, 2);
});

test('human restrictions and the current plan survive many compactions', async () => {
  const { tools } = setup();
  let n = 0, last;
  const engine = makeEngine(async (_s, input) => {
    n++;
    if (n === 1) return call(n, 'request_user_input', { question: '限制？' });
    if (n === 2) return call(n, 'update_plan', { steps: [{ title: '本地核对', status: 'in_progress' }] });
    if (n < 26) return call(n, 'look', { tile: 'A' });
    last = JSON.stringify(input);
    return reply('ok');
  }, tools);
  await engine.send('整理');
  await tick();
  engine.answer('只填写测试环境，不发送。');
  await engine.runningPromise;
  assert.equal(engine.task.status, 'completed');
  assert.match(last, /只填写测试环境，不发送/);
  assert.match(last, /本地核对/);
  assert.equal(last.split('只填写测试环境').length, 2);
  await engine.send('继续');
  await engine.runningPromise;
  assert.match(last, /只填写测试环境，不发送/);
  assert.doesNotMatch(last, /Long body|Earlier plan/);
});

test('follow-ups preserve recent replies and old plans do not displace a completed answer under memory pressure', () => {
  const { compactTurns, requestInput } = require('../electron/context.cjs');
  const first = [{ role: 'user', content: '登记\n\n[Long-wait observation interval: 30]\nold inventory' },
    ...call(1, 'request_user_input', { question: '要提交吗？' }).output,
    { type: 'function_call_output', call_id: 'test-1', output: '不允许提交' },
    ...call(2, 'look', { tile: 'A' }).output,
    { type: 'function_call_output', call_id: 'test-2', output: 'old page '.repeat(6500) },
    ...reply('填写已核验').output];
  const turns = [first, [{ role: 'user', content: '下一步' }]];
  for (let i = 0; i < 3; i++) {
    const input = JSON.stringify(requestInput(turns));
    assert.match(input, /不允许提交/);
    assert.match(input, /填写已核验/);
    assert.doesNotMatch(input, /old page|old inventory/);
    compactTurns(turns, []);
  }
  assert.equal(first.length, 2);
});

test('a verified large write keeps IDs without replaying field contents, failed writes retain evidence', () => {
  const { delivered } = require('../electron/context.cjs');
  const args = { action: 'fill_form', tile: 'A', fields: [{ element: 42, text: 'long-text'.repeat(100) }] };
  const turn = [...call(1, 'ui', args).output, { type: 'function_call_output', call_id: 'test-1', output: '1/1 verified locally. No submit action.' },
    ...call(2, 'ui', args).output, { type: 'function_call_output', call_id: 'test-2', output: 'Stopped. Changes may remain.' }];
  const sent = turn.slice();
  delivered([turn]);
  assert.match(sent[0].arguments, /long-text/);
  assert.doesNotMatch(turn[0].arguments, /long-text/);
  assert.equal(JSON.parse(turn[0].arguments).fields[0].element, 42);
  assert.match(turn[2].arguments, /long-text/);
});

test('pause on the last step is resumable, interrupted writes are not described as unexecuted', async () => {
  const { tools } = setup();
  const entered = Promise.withResolvers();
  tools.execute = async (_name, _args, signal) => {
    entered.resolve();
    await new Promise((_, reject) => signal.addEventListener('abort', () => reject(Error('paused'))));
  };
  const engine = makeEngine(async () => call(1, 'ui', { action: 'fill_form', tile: 'A' }), tools, { maxSteps: 1 });
  await engine.send('填写');
  await entered.promise;
  engine.pause();
  await tick();
  assert.ok(engine.runningPromise);
  engine.resume();
  await engine.runningPromise;
  assert.equal(engine.task.status, 'limited');
  assert.match(engine.turns[0].at(-1).output, /may already have been dispatched/);
  assert.equal(engine.active(), false);
});

test('model refusal fails the task and cancels the pending queue', async () => {
  const { tools } = setup();
  const gate = Promise.withResolvers();
  let n = 0;
  const engine = makeEngine(async () => {
    n++;
    await gate.promise;
    return { output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'example refusal' }] }] };
  }, tools);
  engine.agent.engine = engine;
  const scheduler = connectQueue(engine.agent, () => {}, () => {});
  await engine.send('first');
  scheduler.enqueue('unwanted');
  gate.resolve();
  await engine.runningPromise;
  assert.equal(engine.task.status, 'failed');
  assert.match(engine.task.error, /拒绝/);
  assert.equal(engine.agent.queue.length, 0);
  assert.equal(n, 1);
});

test('Android reading is opt-in, bounded to a local serial and foreground package, and excludes edits', async () => {
  const params = { pkg: 'com.example.app', serial: '127.0.0.1:58526' };
  const xml = '<hierarchy><node package="com.example.app" class="android.widget.FrameLayout">' +
    '<node package="com.example.app" class="android.widget.Button" text="保存" clickable="true"/>' +
    '<node package="com.example.app" class="android.widget.EditText" text="private-edit"/>' +
    '<node package="com.example.app" password="true" text="private-pass"/>' +
    '<node package="com.other.app" text="private-other"/>' +
    '</node></hierarchy>UI hierarchy dumped to: /dev/tty';
  const responses = ['device', 'mCurrentFocus=Window{0000 u0 com.example.app/.Test}', xml,
    'mCurrentFocus=Window{0000 u0 com.example.app/.Test}'];
  const calls = [];
  const result = await readAndroid(params, args => { calls.push(args.join(' ')); return responses.shift(); });
  assert.equal(result.controls[0].text, '保存');
  assert.doesNotMatch(JSON.stringify(result), /private/);
  assert.deepEqual(calls, ['get-state', 'exec-out dumpsys window windows', 'exec-out uiautomator dump /dev/tty', 'exec-out dumpsys window windows']);
  for (const serial of ['', '192.168.1.1:5555', '127.0.0.1:123456', 'localhost:58526', '127.0.0.1:5555 x']) {
    assert.equal(await readAndroid({ ...params, serial }, assert.fail), null);
  }
  assert.equal(await readAndroid(params, args => args[0] === 'get-state' ? 'unauthorized' : assert.fail()), null);
  const mismatch = ['device', 'mCurrentFocus=Window{00 u0 com.example.app/.X}', xml, 'mCurrentFocus=Window{00 u0 com.other.app/.X}'];
  assert.equal(await readAndroid(params, () => mismatch.shift()), null);
  for (const patch of [{ androidSerial: 'remote:5555' }, { observationMode: 'bad-mode' }])
    assert.throws(() => validateSettings({ ...settings, ...patch }));
  assert.equal(validateSettings({ ...settings, androidSerial: params.serial }).androidSerial, params.serial);
});

test('waiting on a condition releases the tile and notices a sibling change without capture or model polling', async () => {
  const { tools, manager, calls } = setup();
  let locked = false, changed = false;
  const change = Promise.withResolvers(), waiting = Promise.withResolvers();
  manager.withTileLock = async (_id, label, _signal, work) => {
    assert.equal(label, 'A');
    assert.equal(locked, false);
    locked = true;
    try { return await work(); } finally { locked = false; }
  };
  manager.web = async () => ({ title: 'Demo', text: changed ? 'done' : 'loading', controls: [], version: 1 });
  manager.waitForMutation = async () => { waiting.resolve(); await change.promise; };
  const result = tools.execute('ui', { action: 'wait_until', tile: 'A', query: 'done', seconds: 2 });
  await waiting.promise;
  await manager.withTileLock('ws', 'A', null, () => { changed = true; manager.version++; });
  change.resolve();
  assert.match((await result).text, /done/);
  assert.ok(!calls.includes('capture'));
});

test('a cancelled condition wait cannot read a replacement with the same label', async () => {
  const { tools, manager, stats } = setup();
  const life = new AbortController(), waiting = Promise.withResolvers();
  manager.tileLifetime = () => life.signal;
  manager.web = async () => ({ title: 'A', text: 'loading', controls: [], version: 1 });
  manager.waitForMutation = async () => { waiting.resolve(); };
  const result = tools.execute('ui', { action: 'wait_until', tile: 'A', query: 'done' });
  await waiting.promise;
  life.abort();
  await assert.rejects(result, /abort|取消|停止/i);
  assert.equal(stats.domReads, 1);
});

test('repeated looks emit changes, overview does not truncate the next full read, duplicate removal is noticed', async () => {
  const { tools, manager } = setup();
  let body = 'start\n' + 'z'.repeat(740) + '\nend\nsame\nsame';
  manager.web = async () => ({ title: 'example', text: body, controls: [] });
  const look = () => tools.execute('look', { tile: 'A' });
  assert.doesNotMatch((await tools.execute('look', {})).text, /\nend/);
  assert.match((await look()).text, /\nend/);
  assert.match((await look()).text, /unchanged/);
  body = body.slice(0, -5);
  assert.match((await look()).text, /Removed\/changed 1/);
  assert.match((await tools.execute('ui', { tile: 'A', action: 'read' })).text, /start/);
});

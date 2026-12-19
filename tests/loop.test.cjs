const { test } = require('node:test');
const assert = require('node:assert/strict');
const { WorkspaceTools } = require('../electron/tools.cjs');
const { AgentEngine } = require('../electron/agent.cjs');
const { connectQueue } = require('../electron/sessions.cjs');
const { trimImages } = require('../electron/context.cjs');

const reply = text => ({ output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }] });
const call = (name, args, id) => ({ output: [{ type: 'function_call', name, arguments: JSON.stringify(args), call_id: 'id' + id }] });
const countImages = items => items.flatMap(i => i.content || []).filter(p => p.type === 'input_image').length;
const tick = () => new Promise(resolve => setImmediate(resolve));
const fixture = (request, overrides = {}) => new AgentEngine({
  request, emit() {}, history: { upsert: async () => {} }, tools: { schemas: () => [] },
  config: { secret: () => ({ apiKey: 'test-key', model: 'mock', maxSteps: 6, inputPrice: 5, outputPrice: 10 }) },
  ...overrides,
});
async function send(engine, prompt = 'start') { await engine.send(prompt); await engine.runningPromise; }

test('500 rounds bound retained text and frames and preserve paired outputs and the initial goal', async () => {
  let step = 0, peak = 0;
  const engine = fixture(async (_s, input) => {
    step++;
    assert.match(input[1].content, /keep-this-task/);
    for (const call of input.filter(i => i.type === 'function_call')) {
      assert.equal(input.filter(x => x.type === 'function_call_output' && x.call_id === call.call_id).length, 1);
    }
    peak = Math.max(peak, JSON.stringify(input).length);
    assert.equal(countImages(input), step === 1 ? 0 : 1);
    return call('look', { tile: 'A' }, step);
  }, {
    tools: { schemas: () => [], execute: async () => ({ text: 'text'.repeat(1000), images: [{ dataUrl: 'image-' + step, tile: 'A' }] }) },
    config: { secret: () => ({ apiKey: 'test-key', model: 'mock', maxSteps: 500 }) },
  });
  await send(engine, 'keep-this-task');
  assert.equal(engine.task.status, 'limited', engine.task.error);
  assert.equal(step, 500);
  assert.ok(peak < 80000, String(peak));
  assert.equal(countImages(engine.turns.flat()), 1, 'only the last undelivered frame remains');
  assert.equal(engine.task.usage.screenshots, 500);
  assert.ok(engine.turns[0][1].content.includes('summarized'));
});

test('identical screenshot payloads appear only once', () => {
  const frame = { role: 'user', content: [{ type: 'input_image', image_url: 'identical' }] };
  assert.equal(countImages(trimImages([frame, frame, frame])), 1);
});

test('usage totals are per task, cost uses configured rates and an endpoint switch isolates content', async () => {
  let target = 'one';
  const inputs = [];
  const engine = fixture(async (_s, input) => {
    inputs.push(JSON.stringify(input));
    return { ...reply('result'), usage: { input_tokens: 200, output_tokens: 50 } };
  });
  const prev = engine.config.secret;
  engine.config.secret = () => ({ ...prev(), baseUrl: target });
  await send(engine, 'first-document');
  assert.equal(engine.task.usage.estimatedCost, 0.0015);
  target = 'two';
  await send(engine, 'second');
  assert.equal(engine.tasks.length, 1);
  assert.ok(!inputs[1].includes('first-document'));
});

test('paging, agent assignment, crop and changed tile revision guard all input', async () => {
  const calls = [];
  let revision = 'one';
  const manager = {
    describe: () => [...'ABCDEF'].map(tile => ({ tile, kind: 'web', status: 'ready' })),
    capture: async (id, label, max, signal, region) => {
      calls.push([label, region]);
      return { tile: { label, kind: 'web' }, dataUrl: 'image-' + label, width: 30, height: 20 };
    },
    revision: () => revision, input: async () => calls.push('click'), waitStable: async () => {},
  };
  const tools = new WorkspaceTools(manager, 'w');
  assert.deepEqual((await tools.execute('look', { mode: 'image' })).images.map(i => i.tile), [...'ABCD']);
  assert.deepEqual((await tools.execute('look', { mode: 'image', page: 2 })).images.map(i => i.tile), [...'EF']);
  const agent = new WorkspaceTools(manager, 'w', { tileLabel: 'B' });
  assert.equal((await agent.execute('look', { mode: 'image' })).images.length, 1);
  assert.deepEqual(JSON.parse((await agent.execute('tiles', { action: 'list' })).text).map(t => t.tile), ['B']);
  await assert.rejects(agent.execute('look', { tile: 'A' }), /只能/);
  await assert.rejects(agent.execute('tiles', { action: 'close', tile: 'A' }), /只能/);
  await assert.rejects(agent.execute('look', { mode: 'image', tile: 'B', region: { x: 900, y: 10, width: 200, height: 20 } }), /区域/);
  await agent.execute('look', { mode: 'image', tile: 'B', region: { x: 10, y: 0, width: 300, height: 200 } });
  assert.equal(calls.at(-1)[1].width, 300);
  revision = 'changed';
  const click = () => agent.execute('act', { observe: 'image', tile: 'B', action: 'click', x: 10, y: 10 });
  await assert.rejects(click(), /变化/);
  await agent.execute('look', { mode: 'image', tile: 'B' });
  await click();
  assert.equal(calls.filter(item => item === 'click').length, 1);
});

test('a failed overview or a successful observation of A cannot authorize B after reconnect', async () => {
  let turn = 0;
  const actions = [];
  const engine = fixture(async () => {
    if (++turn === 1) throw Object.assign(Error('offline'), { retryable: true });
    if (turn === 2) return call('look', {}, turn);
    if (turn === 3 || turn === 5) return call('act', { action: 'click', tile: 'B' }, turn);
    if (turn === 4) return call('look', { tile: 'A' }, turn);
    return reply('ok');
  }, {
    sleep: async () => {}, tools: { schemas: () => [], execute: async (name, args) => {
      actions.push(name);
      return args.tile ? { text: 'image', images: [{ dataUrl: 'frame', tile: args.tile }] } : { text: 'failed', isError: true };
    } },
  });
  await send(engine);
  assert.deepEqual(actions, ['look', 'look']);
  assert.equal(engine.task.status, 'completed');
});

test('per-agent queue runs FIFO, supports removing a single item, and cancels pending work on stop', async () => {
  const seen = [], release = Promise.withResolvers();
  const engine = fixture(async (_s, input) => {
    seen.push(input.at(-1).content.split('\n')[0]);
    if (seen.length === 1) await release.promise;
    return reply('ok');
  });
  engine.agent.engine = engine;
  const q = connectQueue(engine.agent, () => {}, assert.fail);
  await engine.send('first');
  q.enqueue('second'); q.enqueue('skip'); q.enqueue('third');
  q.cancel(engine.agent.queue[1].id);
  release.resolve();
  for (let i = 0; i < 20 && engine.runningPromise; i++) await tick();
  assert.deepEqual(seen, ['first', 'second', 'third']);
  await engine.send('last');
  q.enqueue('never');
  engine.stop();
  await engine.runningPromise;
  assert.equal(engine.agent.queue.length, 0);
  assert.ok(!seen.includes('never'));
});

test('pause cancels a queued tool and requires a fresh observation on manual resume', async () => {
  let n = 0;
  const entered = Promise.withResolvers(), actions = [];
  const engine = fixture(async () => ++n <= 2 ? call('act', { tile: 'A', action: 'click' }, n) : reply('ok'), {
    tools: { schemas: () => [], execute: async (_name, _args, signal) => {
      actions.push(n);
      entered.resolve();
      await new Promise((_, reject) => signal.addEventListener('abort', () => reject(Error('paused')), { once: true }));
    } },
  });
  await engine.send('go');
  await entered.promise;
  engine.pause(); engine.resume();
  await engine.runningPromise;
  assert.deepEqual(actions, [1]);
  assert.equal(engine.task.status, 'completed');
});

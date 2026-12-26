const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { ConfigStore, DEFAULTS, validateSettings } = require('../electron/config.cjs');
const { HistoryStore } = require('../electron/history.cjs');

async function temporary(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'coco-storage-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 4 }));
  return directory;
}
const secure = {
  isEncryptionAvailable: () => true,
  encryptString: value => Buffer.from('wrapped:' + value),
  decryptString: bytes => bytes.toString().slice(8),
};

test('editing or testing a profile never borrows secrets from another origin or profile', async t => {
  const directory = await temporary(t);
  const config = new ConfigStore(directory, secure);
  const initial = await config.load();
  assert.equal(initial.historyDays, 30);
  assert.equal(initial.restoreSession, true);
  assert.equal(initial.smartWait, true);
  const one = await config.save({ ...initial, baseUrl: 'https://a.test/v1', profileName: 'one', apiKey: 'one-key', inputPrice: 2.5, outputPrice: 10 });
  assert.equal(config.resolveTest({ ...one, baseUrl: 'https://A.test:443/v1/responses/' }).apiKey, 'one-key');
  for (const baseUrl of ['https://b.test/v1', 'https://a.test:8443/v1']) {
    assert.equal(config.resolveTest({ ...one, baseUrl }).apiKey, '');
    assert.equal(config.resolveTest({ ...one, baseUrl, apiKey: 'explicit' }).apiKey, 'explicit');
  }
  assert.equal(config.resolveTest({ ...one, profileId: 'new' }).apiKey, '');
  assert.equal(config.resolveTest({ ...one, clearApiKey: true, apiKey: 'provided' }).apiKey, '');
  const two = await config.save({ profileId: 'new', profileName: 'two', baseUrl: 'https://b.test/v1', model: 'model-b',
    apiKey: 'two-key', historyDays: 7, inputPrice: 0.8, smartWait: false, restoreSession: false });
  assert.equal(config.secret().apiKey, 'two-key');
  assert.equal(config.secret(one.profileId).apiKey, 'one-key');
  assert.equal(config.secret(one.profileId).outputPrice, 10);
  assert.equal(config.public(one.profileId).smartWait, false);
  assert.equal(config.public(one.profileId).historyDays, 7);
  assert.equal(config.public(one.profileId).restoreSession, false);
  assert.equal(two.profiles.length, 2);
  assert.doesNotMatch(JSON.stringify(two), /one-key|two-key|encryptedKey/);
  assert.doesNotMatch(await fs.readFile(config.file, 'utf8'), /one-key|two-key/);
  const restored = new ConfigStore(directory, secure);
  await restored.load();
  assert.equal(restored.secret().profileId, two.profileId);
  assert.equal(restored.secret().apiKey, 'two-key');
  assert.equal(restored.secret().inputPrice, 0.8);
  assert.equal(restored.secret(one.profileId).inputPrice, 2.5);
  await restored.save({ profileId: two.profileId, baseUrl: 'https://another.test/v1', apiKey: '' });
  assert.equal(restored.secret().apiKey, '');
  const last = await restored.removeProfile(two.profileId);
  assert.equal(last.profileId, one.profileId);
  assert.equal(restored.secret().apiKey, 'one-key');
  assert.throws(() => restored.secret(two.profileId), /不存在/);
  await assert.rejects(restored.removeProfile(one.profileId), /至少/);
});

test('legacy profiles keep their key, name, endpoint and non-expiring retention policy', async t => {
  const directory = await temporary(t);
  const config = new ConfigStore(directory, secure);
  const encryptedKey = secure.encryptString('original').toString('base64');
  await fs.writeFile(config.file, JSON.stringify({ model: 'legacy', baseUrl: 'https://legacy.test/v1', encryptedKey }));
  const old = await config.load();
  assert.equal(old.historyDays, 0);
  assert.equal(old.hasApiKey, true);
  await config.save({ ...old, profileName: 'migrated' });
  const restored = new ConfigStore(directory, secure);
  await restored.load();
  assert.equal(restored.secret().apiKey, 'original');
  assert.equal(restored.secret().model, 'legacy');
  assert.equal(restored.secret().profileName, 'migrated');
  assert.equal(restored.secret().baseUrl, 'https://legacy.test/v1');
  const offline = new ConfigStore(directory, { isEncryptionAvailable: () => false });
  const settings = await offline.load();
  assert.equal(settings.hasApiKey, false);
  await offline.save({ ...settings, maxSteps: 100 });
  const recovered = new ConfigStore(directory, secure);
  await recovered.load();
  assert.equal(recovered.secret().apiKey, 'original');
  assert.equal(recovered.secret().maxSteps, 100);
});

test('configuration rejects malformed prices, toggles and retention settings', () => {
  for (const patch of [{ historyDays: -1 }, { historyDays: 1.5 }, { historyDays: 3651 }, { inputPrice: NaN },
    { outputPrice: Infinity }, { inputPrice: -1 }, { smartWait: 'no' }, { restoreSession: 1 }]) {
    assert.throws(() => validateSettings({ ...DEFAULTS, ...patch }));
  }
});

function task(id, extra = {}) {
  return { id, prompt: 'sample', status: 'completed', events: [], createdAt: new Date().toISOString(), ...extra };
}

test('history migration writes redacted task files, lightweight index and stable interrupted status', async t => {
  const directory = await temporary(t);
  const history = new HistoryStore(directory);
  const original = task('legacy', {
    status: 'waiting_input', prompt: 'password=USER_SECRET', question: 'HIDDEN_QUESTION',
    result: 'Bearer PRIVATE_KEY', usage: { inputTokens: 100 }, plan: [{ title: 'read', status: 'in_progress' }],
    events: [
      { id: '1', kind: 'user', title: '你的回答', detail: 'HIDDEN_REPLY' },
      { id: '2', kind: 'tool', title: 'A · 输入「HIDDEN_INPUT」', detail: 'PRIVATE_ARGUMENTS' },
      { id: '3', kind: 'observation', detail: 'PRIVATE_FILE', image: 'data:image/jpeg;base64,AAAA' },
    ],
  });
  await fs.writeFile(history.file, JSON.stringify([original]));
  await history.load();
  const cached = await history.read(original.id);
  assert.equal(cached.status, 'interrupted');
  assert.equal(cached.events.length, 3);
  assert.equal(cached.events[1].title, 'A · 输入');
  assert.equal(cached.usage.inputTokens, 100);
  const index = JSON.parse(await fs.readFile(history.file, 'utf8'));
  assert.equal(index[0].events, undefined);
  assert.equal(index[0].result, undefined);
  assert.equal(index[0].plan[0].title, 'read');
  for (const file of [history.file, history.taskFile(original.id)]) {
    assert.doesNotMatch(await fs.readFile(file, 'utf8'), /USER_SECRET|PRIVATE_|HIDDEN_|base64/);
  }
  const restored = new HistoryStore(directory);
  await restored.load();
  assert.deepEqual(restored.get(original.id), cached);
});

test('running progress updates coalesce and flush without rewriting unrelated task details', async t => {
  const directory = await temporary(t);
  const history = new HistoryStore(directory);
  await history.upsert(task('untouched'));
  const unchanged = await fs.stat(history.taskFile('untouched'), { bigint: true });
  const job = task('busy', { status: 'running', steps: 0 });
  await history.upsert(job);
  for (let steps = 1; steps <= 5; steps++) await history.upsert({ ...job, steps });
  assert.equal(history.get(job.id).steps, 5);
  assert.equal(JSON.parse(await fs.readFile(history.taskFile(job.id), 'utf8')).steps, 0);
  await history.flush();
  assert.equal(JSON.parse(await fs.readFile(history.taskFile(job.id), 'utf8')).steps, 5);
  await history.upsert({ ...job, status: 'paused', steps: 6 });
  assert.equal(JSON.parse(await fs.readFile(history.taskFile(job.id), 'utf8')).steps, 6);
  const after = await fs.stat(history.taskFile('untouched'), { bigint: true });
  assert.equal(after.mtimeNs, unchanged.mtimeNs);
  assert.equal(after.ino, unchanged.ino);
});

test('history expiry, removal and clearing delete detail files, preserving active tasks', async t => {
  const directory = await temporary(t);
  const history = new HistoryStore(directory);
  const old = new Date(Date.now() - 365 * 86400000).toISOString();
  await Promise.all([
    history.upsert(task('expired', { finishedAt: old })),
    history.upsert(task('busy', { createdAt: old, status: 'paused' })),
    history.upsert(task('recent')),
    history.upsert(task('remove-me')),
  ]);
  assert.equal(await history.prune(0), 0);
  assert.equal(await history.prune(30), 1);
  assert.equal(await history.read('expired'), null);
  assert.equal(await history.remove('remove-me'), 1);
  assert.equal(await history.remove('busy'), 0);
  assert.equal(await history.clear(), 1);
  assert.deepEqual(history.summaries().map(t => t.id), ['busy']);
  assert.deepEqual(await fs.readdir(history.directory), [path.basename(history.taskFile('busy'))]);
  const restored = new HistoryStore(directory);
  await restored.load();
  assert.equal(restored.get('busy').status, 'interrupted');
  await restored.clear();
  assert.deepEqual(await fs.readdir(history.directory), []);
});

test('a damaged index is backed up, then recovered from individual task files', async t => {
  const directory = await temporary(t);
  const history = new HistoryStore(directory);
  await history.upsert(task('one', { result: 'finished' }));
  await fs.writeFile(history.file, '{');
  const restored = new HistoryStore(directory);
  await restored.load();
  assert.equal((await restored.read('one')).result, 'finished');
  assert.equal((await fs.readdir(directory)).filter(name => name.startsWith('history.json.invalid-')).length, 1);
});

test('automatic history eviction removes an inactive task from live conversation state', async t => {
  const { AgentEngine } = require('../electron/agent.cjs');
  const history = new HistoryStore(await temporary(t));
  const engine = new AgentEngine({ config: {}, history, emit() {}, tools: {} });
  const expired = { id: 'expired', status: 'completed', prompt: 'old', result: 'old answer' };
  engine.tasks = [expired];
  engine.task = expired;
  engine.turns = [Object.assign([{ role: 'user', content: 'old' }], { taskId: expired.id })];
  history.onEvict = ids => engine.forget(ids);
  history.items = [...Array.from({ length: 99 }, (_, i) => ({ id: 'new' + i, status: 'completed' })), expired];
  await history.upsert({ id: 'newest', status: 'completed' });
  assert.equal(history.summaries().length, 100);
  assert.equal(engine.turns.length, 0);
  assert.equal(engine.task, null);
  assert.deepEqual(engine.tasks, []);
});

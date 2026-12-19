import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boundSession, elapsed, mergeTask, retainKeys, sameOrigin, validLayout } from '../src/session.ts';
import { reconcile, resize, compute, tilesOf } from '../src/layout.ts';

test('streamed task events release thumbnails across tasks without mutating old state', () => {
  const first = { id: 'task-1', events: [] };
  let tasks = [];
  for (let n = 0; n < 8; n++) tasks = mergeTask(tasks, first, { id: 'shot' + n, image: 'image' + n });
  const previous = tasks;
  const second = { id: 'task-2', events: [] };
  for (let n = 8; n < 12; n++) tasks = mergeTask(tasks, second, { id: 'shot' + n, image: 'image' + n });
  assert.equal(previous[0].events[0].image, 'image0');
  assert.equal(tasks[0].events[0].image, undefined);
  assert.deepEqual(tasks.flatMap(t => t.events).filter(e => e.image).map(e => e.id),
    ['shot4', 'shot5', 'shot6', 'shot7', 'shot8', 'shot9', 'shot10', 'shot11']);
  const completed = mergeTask(tasks, { ...second, status: 'completed' }, { id: 'shot11', image: 'duplicate' });
  assert.equal(completed[1].events.length, 4);
  assert.equal(completed[1].status, 'completed');
});

test('bootstrap and event streams share task and step limits', () => {
  const many = Array.from({ length: 40 }, (_, t) => ({
    id: String(t), events: Array.from({ length: 420 }, (_, e) => ({ id: String(e), image: 'dummy' })),
  }));
  const restored = boundSession(many);
  assert.equal(restored.length, 30);
  assert.equal(restored[0].id, '10');
  assert.equal(restored[0].events.length, 400);
  assert.equal(restored.flatMap(t => t.events).filter(e => e.image).length, 8);
  let streamed = [];
  for (const { id, events } of many) for (const e of events) {
    streamed = mergeTask(streamed, { id, events: [] }, { id: e.id });
  }
  assert.equal(streamed.length, 30);
  assert.equal(streamed[29].events.length, 400);
  assert.equal(streamed[29].events[0].id, '20');
});

test('closed panes release drafts and sessions, unrelated updates keep object identities', () => {
  const map = { first: 'A draft', other: 'B draft' };
  assert.equal(retainKeys(map, new Set(['first','other'])), map);
  const remaining = retainKeys(map, new Set(['other']));
  assert.deepEqual(remaining, { other: 'B draft' });
  assert.deepEqual(retainKeys(remaining, new Set()), {});
});

test('restoring saved split weights ignores invalid or duplicate entries', () => {
  const area = { width: 980, height: 600 };
  const layout = reconcile([], [{ id: 'a' }, { id: 'b', hint: { near: 'a', dir: 'right' } }], area);
  const resized = resize(layout, compute(layout, 980, 600).handles[0], 0.32);
  const saved = JSON.parse(JSON.stringify(resized));
  assert.deepEqual(validLayout(saved), resized);
  assert.deepEqual(tilesOf(reconcile(validLayout(saved), [{ id: 'b' }], area)), ['b']);
  for (const malformed of [undefined, null, {}, [null], [saved[0], saved[0]], [{ ...saved[0], size: 0 }],
      [{ ...saved[0], sizes: [NaN] }], [{ ...saved[0], sizes: [] }]]) {
    assert.deepEqual(validLayout(malformed), []);
  }
});

test('profile editor compares full service origins before offering saved credentials', () => {
  assert.equal(sameOrigin('https://A.example:443/v1', 'https://a.example/api'), true);
  assert.equal(sameOrigin('http://127.0.0.1:8000/v1', 'http://127.0.0.1:9000/v1'), false);
  assert.equal(sameOrigin('https://a.example/v1', 'https://b.example/v1'), false);
  assert.equal(sameOrigin('https://a.example/v1', 'unfinished'), false);
});

test('duration labels cover short actions and long observations', () => {
  assert.equal(elapsed(-1), '0 秒');
  assert.equal(elapsed(61500), '1 分 1 秒');
  assert.equal(elapsed(7320000), '2 小时 2 分');
});

import type { Layout } from './layout';
import type { Task, TaskEvent } from './types';

const MAX_TASKS = 30;
const MAX_EVENTS = 400;
const MAX_THUMBS = 8;

// A task event sent over IPC is a new object. Dropping the original in the
// main process cannot release any thumbnail already in the renderer.
export function boundSession(list: Task[]): Task[] {
  let remaining = MAX_THUMBS;
  const result = list.slice(-MAX_TASKS);
  for (let i = result.length - 1; i >= 0; i--) {
    const task = result[i];
    const previous = task.events || [];
    let events = previous.length > MAX_EVENTS ? previous.slice(-MAX_EVENTS) : previous;
    for (let j = events.length - 1; j >= 0; j--) {
      if (!events[j].image || remaining-- > 0) continue;
      if (previous === events) events = events.slice();
      const { image, ...event } = events[j];
      events[j] = event;
    }
    if (events !== task.events) result[i] = { ...task, events };
  }
  return result;
}

export function mergeTask(list: Task[] = [], task: Task, event?: TaskEvent): Task[] {
  const index = list.findIndex(item => item.id === task.id);
  const events = index >= 0 ? list[index].events : task.events || [];
  const append = event && !events.some(e => e.id === event.id);
  const merged = { ...task, events: append ? [...events, event] : events };
  const next = index >= 0 ? list.map((item, i) => i === index ? merged : item) : [...list, merged].slice(-MAX_TASKS);
  if (append && event.image) return boundSession(next);
  if (merged.events.length > MAX_EVENTS) merged.events = merged.events.slice(-MAX_EVENTS);
  return next;
}

export function retainKeys<T>(record: Record<string, T>, ids: Set<string>): Record<string, T> {
  const removed = Object.keys(record).filter(key => !ids.has(key));
  if (!removed.length) return record;
  const next = { ...record };
  for (const key of removed) delete next[key];
  return next;
}

// Ignore malformed local settings. The caller reconciles the surviving layout
// against current workspace IDs before displaying anything.
export function validLayout(value: unknown): Layout {
  const weight = (size: unknown) => typeof size === 'number' && Number.isFinite(size) && size > 0 && size <= 12;
  if (!Array.isArray(value) || value.length > 12) return [];
  const seen = new Set<string>();
  for (const column of value) {
    if (typeof column?.id !== 'string' || !weight(column.size) || !Array.isArray(column.tiles)
        || !column.tiles.length || !Array.isArray(column.sizes) || column.tiles.length !== column.sizes.length
        || !column.sizes.every(weight)) return [];
    for (const tile of column.tiles) {
      if (!tile || typeof tile !== 'string' || seen.has(tile) || seen.size === 12) return [];
      seen.add(tile);
    }
  }
  return value;
}

export function sameOrigin(a: string, b: string): boolean {
  try { return new URL(a).origin === new URL(b).origin; } catch { return false; }
}

export function elapsed(ms: number) {
  const seconds = Math.floor(Math.max(0, ms || 0) / 1000);
  if (seconds < 60) return seconds + ' 秒';
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? minutes + ' 分 ' + seconds % 60 + ' 秒' : Math.floor(minutes / 60) + ' 小时 ' + minutes % 60 + ' 分';
}

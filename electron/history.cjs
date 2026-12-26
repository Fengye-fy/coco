const fs = require('node:fs/promises');
const { readFileSync } = require('node:fs');
const path = require('node:path');

const ACTIVE = new Set(['running', 'paused', 'waiting_input', 'stopping']);
const LIMIT = 100;
const WRITE_INTERVAL = 250;

// Tool arguments, observations, questions and user replies can include documents,
// form values or credentials. Retain only the action for those events. Mask common
// credential formats even in free-form prompts and final answers.
function mask(value) {
  return String(value ?? '')
    .replace(/\bBearer\s+[^\s"',;]+/gi, 'Bearer [REDACTED]')
    .replace(/\bsk-[a-z0-9_-]{12,}/gi, '[REDACTED]')
    .replace(/((?:\b(?:api[_ -]?key|password|secret|access[_ -]?token|refresh[_ -]?token|token|passwd)|密码|密钥|验证码)["']?\s*[=:：]\s*["']?)[^&\s"',;]+/gi, '$1[REDACTED]')
    .replace(/data:image\/[\w.+-]+;base64,[a-z0-9=+/]+/gi, '[图片已省略]');
}

function safeEvent({ id, at, kind, title, detail }) {
  let label = String(title || '').slice(0, 160);
  if (kind === 'tool') {
    // Also cover titles created by older versions, such as A · 输入「...」.
    label = label.replace(/(?:「|https?:\/\/).*$/i, '').replace(/(按键|填写元素|查找文件|读取文件|新建文件|打开文件|打开网页|查找应用)(?:\s.*)?$/, '$1').trim();
  }
  return { id, at, kind, title: mask(label), detail: kind === 'success' ? mask(detail) : '' };
}

function snapshot(task) {
  // Select fields explicitly. Never carry engine-only state or image data to disk.
  const { id, workspaceId, workspace, agentId, agentName, status, model, steps, toolCalls, createdAt, finishedAt, profileId } = task;
  const usage = task.usage && Object.fromEntries(Object.entries(task.usage).filter(([, value]) => Number.isFinite(value)));
  return {
    id, workspaceId, workspace, agentId, agentName, status, model, steps, toolCalls, createdAt, finishedAt, profileId, usage,
    prompt: mask(task.prompt), result: mask(task.result), error: mask(task.error),
    plan: Array.isArray(task.plan) ? task.plan.map(step => ({ title: mask(step.title), status: step.status })) : [],
    planNote: mask(task.planNote),
    events: Array.isArray(task.events) ? task.events.slice(-400).map(safeEvent) : [],
  };
}

function summary({ events, result, planNote, ...rest }) {
  return { ...rest, prompt: rest.prompt.slice(0, 2000) };
}

async function atomicJSON(file, data) {
  const temp = file + '.tmp';
  try {
    await fs.writeFile(temp, JSON.stringify(data), { encoding: 'utf8', flush: true });
    await fs.rename(temp, file);
  } catch (error) {
    await fs.unlink(temp).catch(() => {});
    throw error;
  }
}

class HistoryStore {
  constructor(directory) {
    this.file = path.join(directory, 'history.json');
    this.directory = path.join(directory, 'history-tasks');
    this.items = [];
    this.pending = new Map();
    this.removed = new Set();
    this.queue = Promise.resolve();
    this.timer = null;
  }
  taskFile(id) {
    if (typeof id !== 'string' || !id || Buffer.byteLength(id) > 96) throw new Error('任务编号无效。');
    return path.join(this.directory, 'task-' + Buffer.from(id).toString('hex') + '.json');
  }
  async load() {
    let entries;
    try {
      entries = JSON.parse(await fs.readFile(this.file, 'utf8'));
      if (!Array.isArray(entries)) throw new Error('历史索引格式错误。');
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      // Keep a corrupt index intact while attempting recovery of individual records.
      await fs.copyFile(this.file, this.file + '.invalid-' + Date.now());
      entries = [];
      for (const name of await fs.readdir(this.directory).catch(() => [])) {
        if (!/^task-[0-9a-f]+\.json$/.test(name)) continue;
        try {
          const row = JSON.parse(await fs.readFile(path.join(this.directory, name), 'utf8'));
          if (path.basename(this.taskFile(row.id)) === name) entries.push(row);
        } catch { console.warn('跳过损坏的任务记录。'); }
      }
      entries.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
      console.warn('历史索引损坏，已备份并尝试从任务文件恢复。');
    }
    this.items = [];
    const seen = new Set();
    for (const row of entries) {
      if (typeof row?.id !== 'string' || !row.id || Buffer.byteLength(row.id) > 96 || seen.has(row.id)) continue;
      seen.add(row.id);
      // Previous versions stored full tasks in history.json. Migrate only after
      // creating every detail file, so interruption leaves the old index usable.
      const legacy = Array.isArray(row.events);
      const active = ACTIVE.has(row.status);
      let task = row;
      if (active && !legacy) task = await this.readDetail(row);
      if (ACTIVE.has(task.status)) task = { ...task, status: 'interrupted', finishedAt: new Date().toISOString(), error: '客户端上次退出时任务尚未完成。' };
      const copy = snapshot(task);
      this.items.push(summary(copy));
      if (legacy || active) this.pending.set(copy.id, copy);
    }
    if (this.pending.size) await this.flush();
    return this.summaries();
  }
  summaries() { return structuredClone(this.items); }
  async readDetail(row) {
    try {
      const detail = JSON.parse(await fs.readFile(this.taskFile(row.id), 'utf8'));
      if (detail.id === row.id) return detail;
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    }
    return { ...row, events: [], result: '' };
  }
  async read(id) {
    const row = this.items.find(task => task.id === id);
    if (!row) return null;
    if (this.pending.has(id)) return structuredClone(this.pending.get(id));
    const task = await this.readDetail(row);
    if (!this.items.some(item => item.id === id)) return null;
    return this.pending.has(id) ? structuredClone(this.pending.get(id)) : snapshot(task);
  }
  // Compatibility helpers for synchronous callers. IPC uses read() and summaries().
  get(id) {
    const row = this.items.find(task => task.id === id);
    if (!row) return null;
    if (this.pending.has(id)) return structuredClone(this.pending.get(id));
    try {
      const detail = JSON.parse(readFileSync(this.taskFile(id), 'utf8'));
      if (detail.id === id) return snapshot(detail);
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    }
    return { ...structuredClone(row), events: [], result: '' };
  }
  list() { return this.items.map(row => this.get(row.id)); }

  async upsert(task) {
    this.taskFile(task.id);
    const copy = snapshot(task);
    const index = this.items.findIndex(row => row.id === task.id);
    const first = index < 0;
    const immediate = first || copy.status !== 'running' || this.items[index].status !== 'running';
    if (first) this.items.unshift(summary(copy));
    else this.items[index] = summary(copy);
    this.pending.set(copy.id, copy);
    this.removed.delete(copy.id);
    // Avoid evicting long-running tasks when other agents finish many short ones.
    const evicted = [];
    while (this.items.length > LIMIT) {
      const last = this.items.findLastIndex(row => !ACTIVE.has(row.status));
      if (last < 0) break;
      const id = this.items.splice(last, 1)[0].id;
      this.discard(id);
      evicted.push(id);
    }
    if (evicted.length) this.onEvict?.(new Set(evicted));
    if (immediate) return this.flush();
    if (this.timer === null) {
      this.timer = setTimeout(() => {
        this.flush().catch(error => console.warn('任务记录待重新保存。', error.code));
      }, WRITE_INTERVAL);
    }
  }
  discard(id) { this.pending.delete(id); this.removed.add(id); }
  async removeWhere(predicate) {
    const before = this.items.length;
    this.items = this.items.filter(row => {
      if (ACTIVE.has(row.status) || !predicate(row)) return true;
      this.discard(row.id);
      return false;
    });
    const count = before - this.items.length;
    if (count || this.removed.size) await this.flush();
    return count;
  }
  remove(id) { return this.removeWhere(row => row.id === id); }
  clear() { return this.removeWhere(() => true); }
  async prune(days) {
    if (!Number.isInteger(days) || days <= 0) return 0;
    const cutoff = Date.now() - days * 86400000;
    return this.removeWhere(row => Date.parse(row.finishedAt || row.createdAt) < cutoff);
  }
  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    const job = this.queue.then(() => this.commit());
    this.queue = job.catch(() => {});
    return job;
  }
  async commit() {
    if (!this.pending.size && !this.removed.size) return;
    const changes = new Map(this.pending), removed = [...this.removed], index = this.items.slice();
    await fs.mkdir(this.directory, { recursive: true });
    for (const [id, task] of changes) await atomicJSON(this.taskFile(id), task);
    await atomicJSON(this.file, index);
    // Updates queued during I/O must survive this commit. Delete details only
    // after the new index no longer references them.
    for (const [id, task] of changes) if (this.pending.get(id) === task) this.pending.delete(id);
    for (const id of removed) {
      if (!this.removed.has(id)) continue;
      await fs.rm(this.taskFile(id), { force: true });
      this.removed.delete(id);
    }
  }
}

module.exports = { HistoryStore };

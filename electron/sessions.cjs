const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

// A single encrypted snapshot references sanitized history by id. No tool arguments,
// screenshots, pending questions or queued operations are restored from it.
class SessionStore {
  constructor(directory, crypto, report) {
    this.file = path.join(directory, 'session.bin');
    this.crypto = crypto;
    this.report = report;
    this.drafts = new Map();
    this.queue = Promise.resolve();
    this.timer = null;
    this.enabled = false;
  }
  async load(enabled) {
    this.enabled = enabled;
    if (!enabled || !this.crypto.isEncryptionAvailable()) return null;
    try {
      const snapshot = JSON.parse(this.crypto.decryptString(await fs.readFile(this.file)));
      return snapshot?.state?.version === 1 ? snapshot : null;
    } catch (error) {
      if (error.code !== 'ENOENT') this.report('上次会话无法读取，已打开新工作区。');
      return null;
    }
  }
  async restore(snapshot, manager, history) {
    if (!snapshot || !await manager.restoreState(snapshot.state)) return false;
    for (const ws of manager.workspaces.values()) {
      for (const agent of ws.agents.values()) {
        const row = snapshot.sessions?.[agent.id], engine = agent.engine;
        if (!row || row.scope !== engine.scopeFor()) continue;
        if (typeof row.draft === 'string' && row.draft) this.drafts.set(agent.id, row.draft.slice(0, 20000));
        const ids = Array.isArray(row.tasks) ? row.tasks.slice(-30) : [];
        const tasks = await Promise.all(ids.map(id => history.read(id)));
        engine.tasks = tasks.filter(task => task && task.agentId === agent.id && task.workspaceId === ws.id);
        engine.task = engine.tasks.at(-1) || null;
        engine.scope = row.scope;
        // For continuity, only replay completed user/assistant pairs as bounded text.
        engine.turns = engine.tasks.filter(t => t.status === 'completed' && t.result).slice(-3).map(t => {
          const turn = [{ role: 'user', content: t.prompt.slice(0, 2000) }, { role: 'assistant', content: t.result.slice(0, 3000) }];
          Object.defineProperty(turn, 'taskId', { value: t.id });
          return turn;
        });
      }
    }
    return true;
  }
  draft(id, text) {
    if (typeof text !== 'string' || text.length > 20000) throw new Error('草稿长度无效。');
    if (text && this.enabled) this.drafts.set(id, text);
    else this.drafts.delete(id);
    this.schedule();
  }
  schedule() {
    if (!this.enabled || !this.manager || this.timer) return;
    this.timer = setTimeout(() => this.flush().catch(() => this.report('无法保存本地会话。')), 450);
  }
  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    const job = this.queue.then(async () => {
      if (!this.enabled) {
        this.drafts.clear();
        return fs.rm(this.file, { force: true });
      }
      if (!this.crypto.isEncryptionAvailable() || !this.manager) return;
      const sessions = {};
      for (const ws of this.manager.workspaces.values()) {
        for (const { id, engine, closing } of ws.agents.values()) {
          if (closing) continue;
          sessions[id] = { draft: this.drafts.get(id), tasks: engine.tasks.map(t => t.id), scope: engine.scopeFor() };
        }
      }
      for (const id of this.drafts.keys()) if (!sessions[id]) this.drafts.delete(id);
      const snapshot = { state: this.manager.serializableState(), sessions };
      const temp = this.file + '.tmp';
      await fs.writeFile(temp, this.crypto.encryptString(JSON.stringify(snapshot)));
      await fs.rename(temp, this.file);
    });
    this.queue = job.catch(() => {});
    return job;
  }
}

function connectQueue(agent, publish, report) {
  const { engine, queue } = agent;
  const next = () => {
    if (!queue.length || agent.closing || engine.runningPromise || engine.active()) return;
    const { prompt } = queue.shift();
    publish();
    engine.send(prompt).catch(error => {
      queue.length = 0;
      publish();
      report('队列已停止，' + error.message);
    });
  };
  engine.onIdle = () => {
    if (engine.task?.status === 'completed') next();
    else if (queue.length) {
      queue.length = 0;
      publish();
      report('上一任务未完成，已取消后续排队任务。');
    }
  };
  return {
    enqueue(prompt) {
      if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 20000) throw new Error('任务内容长度应在 1–20000 字之间。');
      if (queue.length >= 20) throw new Error('每个分身最多排队 20 条任务。');
      queue.push({ id: randomUUID(), prompt: prompt.trim() });
      publish();
      next();
    },
    cancel(id) {
      const index = queue.findIndex(item => item.id === id);
      if (index < 0) throw new Error('该任务已经开始或取消。');
      queue.splice(index, 1);
      publish();
    },
  };
}
module.exports = { SessionStore, connectQueue };

import { useState } from 'react';
import { BookmarkPlus, Trash2, X } from 'lucide-react';
import { api, load, save, unwrap } from '../api';
import type { AgentState } from '../types';

interface Props {
  mode: 'templates' | 'queue'; wsId: string; agent: AgentState; draft: string;
  onClose(): void; onUse(text: string): void; notify(message: string, error?: boolean): void;
}

function getTemplates() {
  const saved = load<unknown>('templates', []);
  return Array.isArray(saved) ? saved.filter((s): s is string => typeof s === 'string' && !!s.trim() && s.length <= 20000) : [];
}

export function TaskDrawer({ mode, wsId, agent, draft, onClose, onUse, notify }: Props) {
  const [templates, setTemplates] = useState(getTemplates);
  const queue = agent.queue || [];
  const title = mode === 'templates' ? '任务模板' : '等待执行';
  const value = draft.trim();

  function write(next: string[]) {
    if (!save('templates', next)) { notify('无法保存模板，请检查本地存储空间。', true); return; }
    setTemplates(next);
  }
  async function cancel(id: string) {
    try { await unwrap(api().cancelQueuedTask(wsId, agent.id, id)); }
    catch (error) { notify((error as Error).message, true); }
  }

  return <section className="task-drawer" aria-label={title} onKeyDown={e => { if (e.key === 'Escape') onClose(); }}>
    <header>
      <strong>{title}</strong>
      <button autoFocus className="icon-btn small" aria-label="收起列表" onClick={onClose}><X size={14} /></button>
    </header>
    {mode === 'templates' ? <>
      <p className="hint">模板保存在本机，所有分身都可使用。点击模板填入输入框，检查后发送。请勿保存敏感信息。</p>
      <button className="ghost" disabled={!value || templates.includes(value)} onClick={() => write([value, ...getTemplates().filter(item => item !== value)])}>
        <BookmarkPlus size={14} />{templates.includes(value) ? '已保存为模板' : '将当前草稿存为模板'}
      </button>
      {templates.length ? <ul>{templates.map(item => <li key={item}>
        <button className="drawer-prompt" title={item} onClick={() => {
          if (!value || value === item || window.confirm('用这条模板替换当前草稿？')) onUse(item);
        }}>{item}</button>
        <button className="icon-btn small" aria-label="删除模板" onClick={() => {
          if (window.confirm('删除这条任务模板？')) write(getTemplates().filter(text => text !== item));
        }}><Trash2 size={13} /></button>
      </li>)}</ul> : <p className="empty-note">先在输入框写一条经常使用的任务，再打开这里保存。</p>}
    </> : <>
      <p className="hint">当前任务完成后按顺序执行。停止当前任务、关闭分身或退出客户端会清空等待队列。</p>
      {queue.length ? <ol>{queue.map((item, index) => <li key={item.id}>
        <span>{index + 1}</span><span className="drawer-prompt" title={item.prompt}>{item.prompt}</span>
        <button className="icon-btn small" aria-label={'移出队列 ' + (index + 1)} onClick={() => cancel(item.id)}><X size={14} /></button>
      </li>)}</ol> : <p className="empty-note">没有等待执行的任务。</p>}
    </>}
  </section>;
}

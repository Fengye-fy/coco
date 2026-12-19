import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowUp, Bookmark, Boxes, FolderOpen, FolderPlus, LayoutGrid, ListOrdered, ListPlus, LoaderCircle, Pause, Play, Settings2, Square, SquarePen, X } from 'lucide-react';
import { api, isLive, statusText, unwrap } from '../api';
import type { AgentState, Settings, Task, WorkspaceState } from '../types';
import { TaskView } from './Feed';
import { TaskDrawer } from './TaskDrawer';

const IDEAS = ['打开 bing.com，搜索今天的科技新闻，挑三条告诉我', '打开记事本，写下今天的三件待办', '打开安卓版微信，看看有没有未读消息'];
const FOLDER_IDEAS = ['看看文件夹里有什么，按里面的说明一步步操作', '把文件夹里的文档打开放进拼贴，告诉我写了什么', '把 A 里看到的要点整理成一个新文件，存进文件夹'];
const baseName = (folder: string) => folder.split(/[\\/]/).filter(Boolean).pop() || folder;
const PAGE_SIZE = 5;

interface Props { ws: WorkspaceState; agent: AgentState; focused: boolean; workspaceBusy: boolean; controls: ReactNode; tasks: Task[]; settings: Settings; draft: string; onDraft(text: string): void; onSettings(): void; notify(message: string, error?: boolean): void }

export function AgentPanel({ ws, agent, focused, workspaceBusy, controls, tasks, settings, draft, onDraft, onSettings, notify }: Props) {
  const [answer, setAnswer] = useState('');
  const [drawer, setDrawer] = useState<'templates' | 'queue' | null>(null);
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const [configuring, setConfiguring] = useState(false);
  const [busy, setBusy] = useState(false);
  const feedRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const follow = useRef(true);
  const task = tasks.at(-1);
  const live = isLive(task);
  const waiting = task?.status === 'waiting_input';
  const text = waiting ? answer : draft;
  const queueLength = agent.queue?.length || 0;
  const profile = settings.profiles?.find(item => item.id === agent.profileId);
  const selected = profile || settings;
  const blocked = busy || configuring || task?.status === 'stopping';
  const lastEvent = task?.events.at(-1)?.id;
  const copy = useCallback(async (value: string) => {
    try { await navigator.clipboard.writeText(value); notify('已复制'); }
    catch { notify('复制失败', true); }
  }, [notify]);

  useEffect(() => {
    if (!waiting) setAnswer('');
    else setDrawer(null);
  }, [waiting]);
  useEffect(() => { if (!focused) setDrawer(null); }, [focused]);
  useEffect(() => { if (!tasks.length) { setVisibleCount(PAGE_SIZE); follow.current = true; } }, [tasks.length]);
  useEffect(() => {
    const feed = feedRef.current;
    if (feed && follow.current) feed.scrollTop = feed.scrollHeight;
  }, [lastEvent, tasks.length, focused, task?.activity?.kind]);
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
  }, [text, focused]);
  useEffect(() => {
    if (!focused) return;
    const focus = (event: KeyboardEvent) => { if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') { event.preventDefault(); inputRef.current?.focus(); } };
    window.addEventListener('keydown', focus);
    return () => window.removeEventListener('keydown', focus);
  }, [focused]);

  async function run<T>(work: () => Promise<T>) {
    try { return await work(); } catch (error) { notify((error as Error).message, true); }
  }
  async function submit() {
    const value = text.trim();
    if (!value || blocked) return;
    if (!waiting && !selected.hasApiKey) { onSettings(); notify('请先为当前配置填写 API Key。'); return; }
    setBusy(true);
    follow.current = true;
    const done = await run(async () => {
      if (waiting) await unwrap(api().answer(ws.id, value, agent.id));
      else if (live) await unwrap(api().enqueueTask(ws.id, agent.id, value));
      else await unwrap(api().send(ws.id, value, agent.id));
      return true;
    });
    if (done) {
      if (waiting) setAnswer('');
      else onDraft('');
      if (live && !waiting) notify('已加入「' + agent.name + '」的队列。');
    }
    setBusy(false);
  }

  async function configure(profileId: string, tileLabel: string) {
    if (configuring || live) return;
    if ((draft.trim() || tasks.length) && !window.confirm('更改分配后将开始新对话，当前草稿会清除。继续吗？')) return;
    setConfiguring(true);
    try { await unwrap(api().configureAgent(ws.id, agent.id, { profileId, tileLabel })); }
    catch (error) { notify((error as Error).message, true); }
    finally { setConfiguring(false); }
  }
  function usePrompt(value: string) {
    onDraft(value);
    setDrawer(null);
    inputRef.current?.focus();
  }
  const chooseFolder = () => run(async () => { const root = await unwrap(api().chooseFolder(ws.id)); if (root) notify(`已绑定 ${baseName(root)}`); });

  return <section className="agent" aria-label={`${ws.name} 的 ${agent.name}`}>
    <header className="panel-head">
      <div className="panel-title" title={`${ws.name} · ${agent.name}`}><strong>{agent.name}</strong>{task && <span className={`state ${task.status}`}>{statusText[task.status]}</span>}</div>
      <div className="agent-actions">
        {tasks.length > 0 && !live && <button className="tile-btn" title="新对话" aria-label="新对话" onClick={() => run(() => unwrap(api().reset(ws.id, agent.id)))}><SquarePen size={14} /></button>}
        {controls}
      </div>
    </header>
    <div className="agent-scope">
      <label title={agent.tileLabel ? '只操作拼贴 ' + agent.tileLabel : '使用工作区的全部拼贴'}>
        <LayoutGrid size={13} />
        <select aria-label="分配拼贴" value={agent.tileLabel || ''} disabled={blocked || live || !!queueLength}
          onChange={e => configure(agent.profileId || '', e.target.value)}>
          <option value="">全部拼贴</option>
          {agent.tileLabel && !ws.tiles.some(t => t.label === agent.tileLabel) && <option value={agent.tileLabel}>拼贴 {agent.tileLabel} 已关闭</option>}
          {ws.tiles.map(t => <option key={t.id} value={t.label}>拼贴 {t.label} · {t.title}</option>)}
        </select>
      </label>
      <label title={selected.model + ' · ' + selected.baseUrl}>
        <Boxes size={13} />
        <select aria-label="分身配置" value={agent.profileId || ''} disabled={blocked || live || !!queueLength}
          onChange={e => configure(e.target.value, agent.tileLabel || '')}>
          <option value="">默认 · {settings.model}</option>
          {settings.profiles?.map(p => <option key={p.id} value={p.id}>{p.name} · {p.model}</option>)}
        </select>
      </label>
      <button className="icon-btn small" title="管理配置" aria-label="管理配置" onClick={onSettings}><Settings2 size={14} /></button>
    </div>
    {ws.folder
      ? <div className="folder-bar">
          <FolderOpen size={14} />
          <button className="folder-name" title={`${ws.folder}\n点击在资源管理器中打开`} onClick={() => run(() => unwrap(api().revealFolder(ws.id)))}>{baseName(ws.folder)}</button>
          <span className="grow" />
          <button className="folder-action" disabled={workspaceBusy} onClick={chooseFolder}>更换</button>
          <button className="icon-btn small" title="解除绑定" aria-label="解除绑定文件夹" disabled={workspaceBusy} onClick={() => run(() => unwrap(api().clearFolder(ws.id)))}><X size={13} /></button>
        </div>
      : <button className="folder-bar empty" disabled={workspaceBusy} onClick={chooseFolder}>
          <FolderPlus size={14} /><span>绑定本地文件夹</span><small>coco 会按里面的内容操作窗口</small>
        </button>}
    <div className="feed" ref={feedRef}
      onLoad={() => { const el = feedRef.current; if (el && follow.current) el.scrollTop = el.scrollHeight; }}
      onScroll={() => { const el = feedRef.current; if (el) follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80; }}>
      {tasks.length > visibleCount && <button className="show-more" onClick={() => {
        follow.current = false;
        setVisibleCount(value => value + PAGE_SIZE);
      }}>加载更早的对话 · 剩余 {tasks.length - visibleCount} 条</button>}
      {tasks.length ? tasks.slice(-visibleCount).map(item => <TaskView key={item.id} task={item} onCopy={copy} />) : <div className="welcome">
        <span className="mark lg" />
        <h2>在右边的工作区里，我替你动手。</h2>
        <p>{ws.folder
          ? <>我会先读「{baseName(ws.folder)}」里的文件，再按内容操作右边的拼贴。文件夹外的东西我碰不到，里面已有的文件我只读不改。</>
          : '打开网页、桌面应用或安卓应用，然后告诉我要做什么。我只看得到、也只会操作这个工作区里的拼贴。'}</p>
        <div className="ideas">{(ws.folder ? FOLDER_IDEAS : IDEAS).map(idea => {
          const value = agent.tileLabel ? idea.replace('在 A ', '在 ' + agent.tileLabel + ' ').replace('把 A ', '把 ' + agent.tileLabel + ' ') : idea;
          return <button key={idea} onClick={() => usePrompt(value)}>{value}</button>;
        })}</div>
      </div>}
    </div>
    <div className="composer">
      {waiting && task?.question && <div className="composer-q">{task.question}</div>}
      <textarea ref={inputRef} rows={1} value={text} maxLength={20000} aria-label="给 coco 的消息"
        placeholder={waiting ? '回答 coco…' : live ? '输入下一项任务，回车排队…' : '让 coco 做点什么…'}
        disabled={blocked}
        onChange={event => waiting ? setAnswer(event.target.value) : onDraft(event.target.value)}
        onKeyDown={event => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void submit(); } }} />
      <div className="composer-row">
        {!waiting && <button className="icon-btn small" onClick={() => setDrawer('templates')} title="任务模板" aria-label="任务模板"><Bookmark size={15} /></button>}
        {queueLength > 0 && <button className="queue-toggle" onClick={() => setDrawer('queue')} title="查看队列" aria-label="查看队列"><ListOrdered size={14} />{queueLength}</button>}
        {!live && !selected.hasApiKey && <button className="model" onClick={onSettings}>未设置 API Key</button>}
        <span className="grow" />
        {live && task && <>
          {task.status === 'paused'
            ? <button className="ghost" onClick={() => run(() => unwrap(api().resume(ws.id, agent.id)))}><Play size={13} />继续</button>
            : !waiting && <button className="ghost" disabled={task.status !== 'running'} onClick={() => run(() => unwrap(api().pause(ws.id, agent.id)))}><Pause size={13} />暂停</button>}
          <button className="ghost danger" disabled={task.status === 'stopping'} title={queueLength ? '停止并清空队列' : '停止'}
            onClick={() => run(() => unwrap(api().stop(ws.id, agent.id)))}><Square size={11} />停止</button>
        </>}
        <button className="send" aria-label={waiting ? '回答' : live ? '加入队列' : '发送'} title={waiting ? '回答' : live ? '加入队列' : '发送'} disabled={!text.trim() || blocked} onClick={submit}>
          {busy ? <LoaderCircle size={15} className="spin" /> : live && !waiting ? <ListPlus size={16} /> : <ArrowUp size={16} />}
        </button>
      </div>
    </div>
    {drawer && <TaskDrawer mode={drawer} wsId={ws.id} agent={agent} draft={draft} onClose={() => setDrawer(null)} onUse={usePrompt} notify={notify} />}
  </section>;
}

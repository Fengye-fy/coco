import { useEffect, useState } from 'react';
import { ArrowLeft, Check, CircleAlert, Download, Eye, EyeOff, LoaderCircle, Plus, RotateCw, Search, Trash2, Zap } from 'lucide-react';
import { api, date, isLive, statusText, unwrap } from '../api';
import { sameOrigin } from '../session';
import type { ConnectionResult, Settings, SettingsInput, Task } from '../types';
import { TaskView } from './Feed';

function PanelHead({ title, onBack }: { title: string; onBack(): void }) {
  return <header className="panel-head">
    <div className="panel-title"><button className="icon-btn" title="返回" aria-label="返回" onClick={onBack}><ArrowLeft size={16} /></button><strong>{title}</strong></div>
  </header>;
}

export function SettingsPanel({ settings, busy, onSave, onBack, notify }: { settings: Settings; busy: boolean; onSave(settings: Settings): void; onBack(): void; notify(message: string, error?: boolean): void }) {
  const [form, setForm] = useState<SettingsInput>({ ...settings, apiKey: '' });
  const [showKey, setShowKey] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState<'text' | 'vision' | null>(null);
  const [result, setResult] = useState<ConnectionResult | null>(null);
  const [failure, setFailure] = useState('');
  const selected = settings.profiles.find(p => p.id === form.profileId);
  const newOrigin = !!selected && !sameOrigin(form.baseUrl, selected.baseUrl);
  const keepKey = selected?.hasApiKey && !newOrigin;
  function replace(next: Settings) {
    setForm({ ...next, apiKey: '' });
    setShowKey(false);
    setResult(null);
    setFailure('');
  }
  useEffect(() => { replace(settings); }, [settings]);
  async function select(id: string) {
    if (id === 'new') {
      replace({ ...settings, profileId: 'new', profileName: '', model: '', baseUrl: '', inputPrice: 0, outputPrice: 0, hasApiKey: false });
      return;
    }
    setSaving(true);
    try { replace(await unwrap(api().getSettings(id))); }
    catch (error) { notify((error as Error).message, true); }
    finally { setSaving(false); }
  }
  async function remove() {
    if (!selected || !window.confirm('删除「' + selected.name + '」和它保存的密钥？')) return;
    setSaving(true);
    try { onSave(await unwrap(api().removeProfile(selected.id))); notify('配置已删除'); }
    catch (error) { notify((error as Error).message, true); }
    finally { setSaving(false); }
  }
  function update<K extends keyof SettingsInput>(key: K, value: SettingsInput[K]) { setForm(prev => ({ ...prev, [key]: value })); setResult(null); setFailure(''); }
  async function save() {
    if (form.historyDays > 0 && (settings.historyDays === 0 || settings.historyDays > form.historyDays)
        && !window.confirm('将自动删除超过 ' + form.historyDays + ' 天的历史记录，确认保存？')) return;
    if (newOrigin && selected?.hasApiKey && !form.apiKey?.trim() && !window.confirm('当前配置将移除原有密钥。确认保存？')) return;
    setSaving(true);
    try { onSave(await unwrap(api().saveSettings(form))); notify('设置已保存'); } catch (error) { notify((error as Error).message, true); } finally { setSaving(false); }
  }
  async function test(vision: boolean) {
    setTesting(vision ? 'vision' : 'text'); setResult(null); setFailure(''); setShowKey(false);
    try { setResult(await unwrap(api().testConnection(form, vision))); } catch (error) { setFailure((error as Error).message); } finally { setTesting(null); }
  }
  const locked = busy || saving || Boolean(testing);
  return <section className="side-page">
    <PanelHead title="设置" onBack={onBack} />
    <div className="form">
      <div className="profile-picker">
        <select aria-label="切换配置" disabled={locked} value={form.profileId} onChange={e => select(e.target.value)}>
          {settings.profiles.map(profile => <option value={profile.id} key={profile.id}>{profile.name}{profile.id === settings.profileId ? ' · 当前默认' : ''}</option>)}
          {form.profileId === 'new' && <option value="new">新配置</option>}
        </select>
        <button className="ghost" disabled={locked || !selected} onClick={() => select('new')}><Plus size={14} />新增配置</button>
        <button className="icon-btn" disabled={locked || !selected || settings.profiles.length < 2} title="删除配置" aria-label="删除配置" onClick={remove}><Trash2 size={14} /></button>
      </div>
      <p className="hint">保存后设为默认。切换服务会重置相关分身对话。模型需支持 Responses API 和工具调用。发送图片还需要视觉能力。</p>
      <label className="field"><span>配置名称</span><input value={form.profileName} maxLength={48} disabled={locked} onChange={e => update('profileName', e.target.value)} placeholder="例如：日常任务" /></label>
      <label className="field"><span>API 地址</span><input value={form.baseUrl} disabled={locked} onChange={e => {
        if (!sameOrigin(form.baseUrl, e.target.value)) { update('apiKey', ''); setShowKey(false); }
        update('baseUrl', e.target.value);
      }} placeholder="https://api.openai.com/v1" spellCheck={false} /></label>
      {newOrigin && selected?.hasApiKey && <p className="banner error">服务地址已变更。请为新服务填写密钥，留空会移除原有密钥。</p>}
      <label className="field"><span>API Key{keepKey && <em>已加密保存</em>}</span>
        <span className="with-btn">
          <input type={showKey ? 'text' : 'password'} value={form.apiKey || ''} disabled={locked} autoComplete="off" placeholder={keepKey ? '留空表示保持不变' : '粘贴你的 API Key'} onChange={e => { update('apiKey', e.target.value); update('clearApiKey', false); }} />
          <button type="button" className="icon-btn small" aria-label={showKey ? '隐藏密钥' : '显示密钥'} onClick={() => setShowKey(!showKey)}>{showKey ? <EyeOff size={14} /> : <Eye size={14} />}</button>
        </span>
      </label>
      {keepKey && <label className="check"><input type="checkbox" checked={Boolean(form.clearApiKey)} disabled={locked} onChange={e => { update('clearApiKey', e.target.checked); update('apiKey', ''); }} />保存时移除已保存的密钥</label>}
      <label className="field"><span>模型</span><input value={form.model} disabled={locked} onChange={e => update('model', e.target.value)} spellCheck={false} /></label>
      <div className="actions">
        <button className="ghost" disabled={locked} onClick={() => test(false)}>{testing === 'text' ? <LoaderCircle size={13} className="spin" /> : <Zap size={13} />}测试连接</button>
        <button className="ghost" disabled={locked || form.observationMode === 'text' || settings.observationMode === 'text'} onClick={() => test(true)}>{testing === 'vision' ? <LoaderCircle size={13} className="spin" /> : <Eye size={13} />}测试视觉</button>
      </div>
      {result && <div className="result"><Check size={14} /><div><strong>{result.vision ? '视觉可用' : '连接成功'} · {(result.latency / 1000).toFixed(1)} s</strong><p>{result.message}</p></div></div>}
      {failure && <div className="result error"><CircleAlert size={14} /><p>{failure}</p></div>}
      <p className="hint">密钥由 Windows 加密保存。视觉测试只发送应用图标。任务和工具返回的文字会发送给模型。</p>
      <div className="row2">
        <label className="field"><span>输入单价</span><input type="number" min={0} step="any" value={form.inputPrice} disabled={locked} onChange={e => update('inputPrice', Number(e.target.value))} /></label>
        <label className="field"><span>输出单价</span><input type="number" min={0} step="any" value={form.outputPrice} disabled={locked} onChange={e => update('outputPrice', Number(e.target.value))} /></label>
      </div>
      <p className="hint">每百万 Token 的美元价格。填写后可在任务中查看估算费用，设为 0 表示该项不计费。</p>
      <strong className="settings-section">所有分身共用</strong>
      <label className="field"><span>观察方式</span>
        <select aria-label="观察方式" value={form.observationMode} disabled={locked} onChange={e => update('observationMode', e.target.value as Settings['observationMode'])}>
          <option value="smart">智能节省模式（推荐）</option>
          <option value="text">纯文字模式</option>
          <option value="vision">视觉模式</option>
        </select>
      </label>
      <p className="hint mode-hint" aria-live="polite">{{
        smart: '优先读取网页和应用控件。没有可读内容时在本机截图识字。只有模型明确请求图片时才发送截图。',
        text: '只读取控件和文字。禁止截屏、OCR 和发送图片。遇到画布或扫描件时，可能需要你接手。',
        vision: '常规观察默认发送拼贴截图，适合画布、图表等视觉任务。图片可能包含敏感内容，并增加用量。',
      }[form.observationMode]}</p>
      <details className="android-settings">
        <summary>安卓控件读取（可选）</summary>
        <label className="field"><span>已授权的本机 ADB 地址</span>
          <input type="text" autoComplete="off" spellCheck={false} disabled={locked} placeholder="127.0.0.1:58526" value={form.androidSerial} onChange={e => update('androidSerial', e.target.value.trim())} />
        </label>
        <p className="hint">留空关闭。仅在 WSA 没有可读的 Windows 控件时读取同包名前台应用的文字。请确认地址属于该 WSA 实例。</p>
      </details>
      <div className="row2">
        <label className="field"><span>每个任务最多轮次</span><input type="number" min={1} max={500} value={form.maxSteps} disabled={locked} onChange={e => update('maxSteps', Number(e.target.value))} /></label>
        <label className="field"><span>请求超时（秒）</span><input type="number" min={10} max={600} value={form.requestTimeout} disabled={locked} onChange={e => update('requestTimeout', Number(e.target.value))} /></label>
      </div>
      <div className="row2">
        <label className="field"><span>长等待观察间隔（秒）</span><input type="number" min={10} max={3600} value={form.observationInterval} disabled={locked} onChange={e => update('observationInterval', Number(e.target.value))} /></label>
        <label className="field"><span>自动重连次数</span><input type="number" min={0} max={20} value={form.reconnectAttempts} disabled={locked} onChange={e => update('reconnectAttempts', Number(e.target.value))} /></label>
      </div>
      <p className="hint">长等待期间不会调用模型。自动重连次数设为 0 可关闭重连。</p>
      <label className="check"><input type="checkbox" disabled={locked} checked={form.smartWait} onChange={e => update('smartWait', e.target.checked)} />智能等待网页稳定后观察</label>
      <label className="check"><input type="checkbox" disabled={locked} checked={form.restoreSession} onChange={e => update('restoreSession', e.target.checked)} />重启时恢复工作区、布局和草稿</label>
      <p className="hint">重启后请检查拼贴，再手动继续未完成的任务。排队任务和待提交的回答不会自动恢复。</p>
      <label className="field"><span>历史保留天数</span><input type="number" min={0} max={3650} value={form.historyDays} disabled={locked} onChange={e => update('historyDays', Number(e.target.value))} /></label>
      <p className="hint">最多保留 100 条任务。填 0 关闭按天清理，缩短期限前建议导出重要记录。</p>
    </div>
    <footer className="side-foot">
      <span>{busy ? 'coco 工作时不能修改' : ''}</span>
      <button className="primary" disabled={locked} onClick={save}>{saving ? <LoaderCircle size={14} className="spin" /> : <Check size={14} />}保存</button>
    </footer>
  </section>;
}

interface HistoryProps {
  busy: boolean; days: number;
  onBack(): void; onDelete(ids: string[]): void; onReuse(prompt: string): void;
  notify(message: string, error?: boolean): void;
}
export function HistoryPanel({ busy, days, onBack, onDelete, onReuse, notify }: HistoryProps) {
  const [items, setItems] = useState<Task[] | null>(null);
  const [open, setOpen] = useState<Task | null>(null);
  const [search, setSearch] = useState('');
  const [pending, setPending] = useState(false);
  useEffect(() => {
    let disposed = false;
    const stop = api().onEvent(event => {
      if (event.type !== 'history-removed') return;
      const removed = new Set(event.ids);
      setItems(prev => prev?.filter(item => !removed.has(item.id)) || null);
      setOpen(prev => prev && removed.has(prev.id) ? null : prev);
    });
    unwrap(api().historyList()).then(list => { if (!disposed) setItems(list); }).catch(error => {
      if (!disposed) { setItems([]); notify((error as Error).message, true); }
    });
    return () => { disposed = true; stop(); };
  }, [busy, notify]);
  async function perform(work: () => Promise<void>) {
    setPending(true);
    try { await work(); } catch (error) { notify((error as Error).message, true); }
    finally { setPending(false); }
  }
  async function toggle(id: string) {
    if (open?.id === id) { setOpen(null); return; }
    await perform(async () => setOpen(await unwrap(api().historyGet(id))));
  }
  function exportItems(id?: string) {
    return perform(async () => {
      const file = await unwrap(api().exportHistory(id));
      if (file) notify('已导出到 ' + file);
    });
  }
  function remove(id?: string) {
    if (!items || !window.confirm(id ? '删除这条任务记录？' : '清空所有工作区的历史记录？此操作无法撤销。')) return;
    return perform(async () => {
      const ids = id ? [id] : items.map(item => item.id);
      if (id) await unwrap(api().deleteHistory(id));
      else await unwrap(api().clearHistory());
      onDelete(ids);
      setOpen(null);
      setItems(prev => prev?.filter(item => !ids.includes(item.id)) || []);
      notify(id ? '记录已删除' : '历史已清空');
    });
  }
  const filtered = (items || []).filter(task => task.prompt.toLowerCase().includes(search.trim().toLowerCase()));
  return <section className="side-page">
    <PanelHead title="历史" onBack={onBack} />
    <label className="search slim"><Search size={14} /><input value={search} onChange={e => setSearch(e.target.value)} placeholder="搜索任务" aria-label="搜索任务" /></label>
    <div className="history">
      {!items && <div className="launcher-note"><LoaderCircle size={15} className="spin" />读取中…</div>}
      {items && !filtered.length && <div className="launcher-note">{search ? '没有匹配的任务' : '还没有任务记录'}</div>}
      {filtered.map(task => <div key={task.id} className={`h-item${open?.id === task.id ? ' open' : ''}`}>
        <button className="h-head" disabled={pending} aria-expanded={open?.id === task.id} onClick={() => toggle(task.id)}>
          <strong>{task.prompt}</strong>
          <small>{task.workspace}{task.agentName ? ` · ${task.agentName}` : ''} · {date(task.createdAt)} · <span className={`state ${task.status}`}>{statusText[task.status]}</span></small>
        </button>
        {open?.id === task.id && <div className="h-detail feed">
          <div className="actions">
            <button className="ghost" disabled={pending} onClick={() => onReuse(open.prompt)}><RotateCw size={13} />填入输入框</button>
            <button className="ghost" disabled={pending} onClick={() => exportItems(open.id)}><Download size={13} />导出</button>
            <button className="ghost danger" disabled={pending || isLive(open)} onClick={() => remove(open.id)}><Trash2 size={13} />删除</button>
          </div>
          <TaskView task={open} />
        </div>}
      </div>)}
    </div>
    <footer className="side-foot">
      <span>{days ? '保留 ' + days + ' 天' : '不按天清理'}</span>
      <div className="actions">
        <button className="ghost" disabled={pending || !items?.length} onClick={() => exportItems()}><Download size={13} />导出全部</button>
        <button className="ghost danger" disabled={pending || busy || !items?.length} onClick={() => remove()}>清空历史</button>
      </div>
    </footer>
  </section>;
}

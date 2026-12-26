const { app, Menu, WebContentsView, screen, session } = require('electron');
const { setTimeout: delay } = require('node:timers/promises');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL, fileURLToPath } = require('node:url');
const { NativeHost } = require('./native.cjs');
const { webOperation, supplementNames } = require('./automation/web.cjs');
const { readAndroid } = require('./automation/android.cjs');
const { WorkspaceFolder, inside, canOpen } = require('./folder.cjs');

const PARTITION = 'persist:coco-web';
const LABELS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const MAX_TILES = 12;
const JUNK_APP = /uninstall|卸载|readme|release notes|帮助|help|documentation|website|manual|license|许可|网站/i;
const sleep = (ms, signal) => delay(ms, undefined, { signal: signal ?? undefined });
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function check(signal, tile) {
  if (signal?.aborted) throw new Error('任务已停止。');
  if (tile?.closed) throw new Error('拼贴已关闭。');
}

function disconnected(ws, tile) {
  return tile.fileRoot && tile.fileRoot !== ws.folder?.root && (!tile.view || /^file:/i.test(tile.url));
}

function tileSignal(tile, signal) {
  return signal ? AbortSignal.any([signal, tile.lifetime.signal]) : tile.lifetime.signal;
}

// Cancel the caller's wait without releasing a lock that another operation still owns.
function interruptible(job, signal) {
  if (!signal) return job;
  return new Promise((resolve, reject) => {
    const abort = () => reject(new Error('任务已停止。'));
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    job.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

function savedWebUrl(value) {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return '';
    if ([...url.searchParams.keys()].some(key => /token|auth|key|pass|code|secret|signature|session/i.test(key))) return '';
    url.hash = '';
    return url.href;
  } catch { return ''; }
}

function validateRegion(region) {
  if (region == null) return;
  const { x, y, width, height } = region;
  if (![x, y, width, height].every(Number.isFinite) || x < 0 || y < 0 || width <= 0 || height <= 0 || x + width > 1000 || y + height > 1000) {
    throw new Error('截图区域必须在拼贴内，坐标范围为 0–1000，宽高必须大于零。');
  }
}

function cropRect(region, { width, height }) {
  if (!region) return undefined;
  const x = Math.floor(region.x * width / 1000), y = Math.floor(region.y * height / 1000);
  return {
    x, y,
    width: Math.min(width, Math.ceil((region.x + region.width) * width / 1000)) - x,
    height: Math.min(height, Math.ceil((region.y + region.height) * height / 1000)) - y,
  };
}

// A new HWND alone is never evidence that the requested app opened.
function matchesWindow(item, target) {
  if (!target) return false;
  if (target.android) return item.className === target.id && /^WsaClient$/i.test(item.process);
  if (target.file) {
    const title = item.title.trim().toLowerCase(), file = target.file.toLowerCase();
    return title === file || title.startsWith(file + ' - ') || title.startsWith(file + ' — ');
  }
  const processName = String(item.process || '').toLowerCase();
  if (!processName || /^(applicationframehost|explorer|wsaclient)$/.test(processName)) return false;
  const normalize = text => String(text || '').toLowerCase().replace(/\.exe$/, '').replace(/[\s_-]/g, '');
  const packageName = String(target.id || '').split(/[!_]/)[0].split('.').at(-1);
  const exe = path.win32.basename(String(target.id || ''));
  if (/^(notepad|记事本)$/i.test(target.name) || /^(?:Microsoft\.)?WindowsNotepad_/i.test(target.id)) return processName === 'notepad';
  return [target.name, exe, packageName].some(name => normalize(name) === normalize(processName));
}

function normalizeUrl(input) {
  const text = String(input || '').trim();
  if (!text) throw new Error('请输入网址或搜索内容。');
  if (/^https?:\/\//i.test(text)) return new URL(text).href;
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/.*)?$/i.test(text)) return new URL(`http://${text}`).href;
  if (!/\s/.test(text) && /^[\w-]+(\.[\w-]+)+(:\d+)?([/?#].*)?$/.test(text)) return new URL(`https://${text}`).href;
  return `https://www.bing.com/search?q=${encodeURIComponent(text)}`;
}

function cleanApps(list) {
  const seen = new Set();
  return list.filter(item => {
    const key = `${item.name}\n${item.id}`;
    if (!item.name || !item.id || seen.has(key) || JUNK_APP.test(item.name) || /\.(txt|chm|pdf|html?|url|rtf|md)$/i.test(item.id)) return false;
    seen.add(key);
    return true;
  }).sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
}

function findApp(apps, query, android) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return null;
  const pool = android === undefined ? apps : apps.filter(item => item.android === Boolean(android));
  return pool.find(item => item.name.toLowerCase() === q) || pool.find(item => item.name.toLowerCase().startsWith(q)) || pool.find(item => item.name.toLowerCase().includes(q)) || null;
}

const KEY_NAMES = { ENTER: 'Enter', RETURN: 'Enter', ESC: 'Escape', ESCAPE: 'Escape', TAB: 'Tab', SPACE: 'Space', BACKSPACE: 'Backspace', DELETE: 'Delete', DEL: 'Delete', UP: 'Up', DOWN: 'Down', LEFT: 'Left', RIGHT: 'Right', HOME: 'Home', END: 'End', PAGEUP: 'PageUp', PAGEDOWN: 'PageDown', INSERT: 'Insert', PLUS: 'Plus', MINUS: '-' };
const MODIFIERS = { CTRL: 'control', CONTROL: 'control', ALT: 'alt', SHIFT: 'shift', WIN: 'meta', META: 'meta', CMD: 'meta' };

function point(value, size) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0 || number > 1000) throw new Error('坐标必须在 0–1000 之间。');
  return Math.round(number / 1000 * (size - 1));
}

class WorkspaceManager {
  constructor({ win, emit, createEngine, folders }) {
    Object.assign(this, { win, emit, createEngine, folders });
    this.layoutHost = new NativeHost('layout');
    this.io = new NativeHost('io');
    this.uia = new NativeHost('uia');
    this.workspaces = new Map();
    this.activeId = null;
    this.catalog = null;
    this.inputLock = Promise.resolve();
    this.placing = false;
    this.placeAgain = false;
    this.placeWaiters = [];
    this.rectWaiters = new Set();
    const handle = win.getNativeWindowHandle();
    this.owner = (handle.length >= 8 ? handle.readBigUInt64LE() : BigInt(handle.readUInt32LE())).toString();
    this.setupSession();
    for (const event of ['move', 'resize', 'restore', 'maximize', 'unmaximize', 'show', 'enter-full-screen', 'leave-full-screen']) win.on(event, () => this.schedulePlace());
    this.timer = setInterval(() => { if (this.hasNative()) this.schedulePlace(); }, 800);
  }

  setupSession() {
    const ses = session.fromPartition(PARTITION);
    const name = app.getName().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    ses.setUserAgent(ses.getUserAgent().replace(new RegExp(`\\s(?:${name}|Electron)\\/\\S+`, 'g'), ''));
    ses.setPermissionRequestHandler((_contents, permission, callback) => callback(['fullscreen', 'clipboard-sanitized-write'].includes(permission)));
    ses.on('will-download', (_event, item) => {
      const directory = path.join(app.getPath('downloads'), 'coco');
      fs.mkdirSync(directory, { recursive: true });
      const parsed = path.parse(path.basename(item.getFilename()) || 'download');
      let target = path.join(directory, parsed.base);
      for (let i = 1; fs.existsSync(target); i++) target = path.join(directory, `${parsed.name} (${i})${parsed.ext}`);
      item.setSavePath(target);
      this.emit({ type: 'notice', message: `正在下载到 ${target}` });
    });
  }

  // ---- state ----
  get(id) {
    const ws = this.workspaces.get(id);
    if (!ws) throw new Error('工作区不存在。');
    return ws;
  }
  tile(ws, id) {
    const tile = ws.tiles.get(id);
    if (!tile) throw new Error('拼贴不存在。');
    return tile;
  }
  tileByLabel(ws, label) {
    const key = String(label || '').trim().toUpperCase();
    const tile = [...ws.tiles.values()].find(item => item.label === key);
    if (!tile) throw new Error(`没有拼贴 ${label || '（未指定）'}。先用 tiles 的 list 查看。`);
    return tile;
  }
  publicTile(tile) {
    const { id, label, kind, title, url, status, error, canBack, canForward, hint } = tile;
    return { id, label, kind, title, url, status, error, canBack: Boolean(canBack), canForward: Boolean(canForward), hint };
  }
  state() {
    return [...this.workspaces.values()].map(ws => ({
      id: ws.id, name: ws.name, folder: ws.folder?.root || null,
      agents: [...ws.agents.values()].map(({ id, name, hint, profileId, tileLabel, queue }) =>
        ({ id, name, hint, profileId, tileLabel, queue: [...(queue || [])] })),
      tiles: [...ws.tiles.values()].map(tile => this.publicTile(tile)),
    }));
  }
  // Store layout identifiers, never live tasks, pending prompts, file paths or OS window handles.
  serializableState() {
    const workspaces = [...this.workspaces.values()].filter(ws => !ws.closing).map(ws => ({
      id: ws.id, name: ws.name, focused: ws.focused, folderBound: Boolean(ws.folder || ws.restoreFolder),
      agents: [...ws.agents.values()].filter(agent => !agent.closing).map(({ id, name, hint, profileId, tileLabel }) =>
        ({ id, name, hint, profileId, tileLabel })),
      tiles: [...ws.tiles.values()].map(({ id, label, hint, kind, url }) =>
        ({ id, label, hint, url: kind === 'web' ? savedWebUrl(url) : '' })),
    }));
    return { version: 1, activeId: this.activeId, workspaces };
  }
  async restoreState(state) {
    if (this.workspaces.size || state?.version !== 1 || !Array.isArray(state.workspaces)) return false;
    const ids = new Set(), names = new Set(), pages = [];
    const valid = id => typeof id === 'string' && UUID.test(id) && !ids.has(id);
    const hint = value => ({
      near: UUID.test(value?.near) ? value.near : null,
      dir: ['down', 'right'].includes(value?.dir) ? value.dir : 'auto',
    });
    for (const row of state.workspaces) {
      const name = typeof row?.name === 'string' ? row.name.trim().slice(0, 24) : '';
      if (!name || names.has(name) || !valid(row.id) || !Array.isArray(row.tiles) || !Array.isArray(row.agents)) continue;
      const ws = this.newWorkspace(row.id, name);
      names.add(name);
      ids.add(ws.id);
      const labels = new Set();
      for (const item of row.tiles.slice(0, MAX_TILES)) {
        if (!valid(item?.id) || !/^[A-Z]$/.test(item.label) || labels.has(item.label)) continue;
        const tile = this.newTile(item.id, item.label, hint(item.hint));
        ids.add(tile.id);
        labels.add(tile.label);
        ws.tiles.set(tile.id, tile);
        const url = savedWebUrl(item.url);
        if (url) pages.push({ ws, tile, url });
      }
      ws.focused = ws.tiles.has(row.focused) ? row.focused : ws.tiles.keys().next().value || null;
      for (const item of row.agents.slice(0, 12)) {
        if ((item?.id !== ws.id && !valid(item?.id)) || ws.agents.has(item.id)) continue;
        if (item.tileLabel && !labels.has(item.tileLabel)) {
          if (!/^[A-Z]$/.test(item.tileLabel) || ws.tiles.size >= MAX_TILES) continue;
          const tile = this.newTile(randomUUID(), item.tileLabel, hint());
          ws.tiles.set(tile.id, tile);
          labels.add(tile.label);
        }
        ids.add(item.id);
        this.registerAgent(ws, {
          id: item.id, name: String(item.name || `分身 ${ws.agents.size + 1}`).slice(0, 24),
          hint: hint(item.hint), tileLabel: item.tileLabel || '',
          profileId: typeof item.profileId === 'string' ? item.profileId.slice(0, 128) : '',
        });
      }
      if (!ws.agents.size) this.addAgent(ws.id, {}, true);
      const root = row.folderBound !== false && this.folders?.get(ws.name);
      ws.restoreFolder = Boolean(root);
      if (root) ws.folder = await WorkspaceFolder.open(root).catch(() => null);
    }
    if (!this.workspaces.size) return false;
    this.activeId = this.workspaces.has(state.activeId) ? state.activeId : this.workspaces.keys().next().value;
    // Never block application startup on network requests. Readiness is enforced before capture/input.
    for (const { ws, tile, url } of pages) this.loadWeb(ws, tile, url).catch(error => {
      if (!tile.closed) this.reset(ws, tile, error.message);
    });
    return true;
  }
  configureAgent(wsId, agentId, settings) {
    const ws = this.get(wsId), agent = this.agent(wsId, agentId);
    if (agent.engine.active() || agent.queue?.length) throw new Error('请在分身任务和队列结束后再修改。');
    const { tileLabel = agent.tileLabel, profileId = agent.profileId } = settings || {};
    if (typeof tileLabel !== 'string' || typeof profileId !== 'string' || profileId.length > 128) throw new Error('无效的分身设置。');
    const label = tileLabel ? this.tileByLabel(ws, tileLabel).label : '';
    if (label !== agent.tileLabel || profileId !== agent.profileId) {
      agent.tileLabel = label;
      agent.profileId = profileId;
      this.publish();
    }
    return { profileId, tileLabel: label };
  }
  agent(wsId, agentId) {
    const ws = this.get(wsId);
    if (ws.changingFolder && !ws.renaming) throw new Error('正在更新文件夹，请稍后再试。');
    const agent = agentId === undefined ? ws.agents.values().next().value : ws.agents.get(agentId);
    if (ws.closing || !agent || agent.closing) throw new Error('Agent 分身不存在或正在关闭。');
    return agent;
  }
  addAgent(wsId, hint = {}, initial = false) {
    const ws = this.get(wsId);
    if (ws.closing) throw new Error('工作区正在关闭。');
    if (ws.agents.size >= 12) throw new Error('每个工作区最多 12 个 Agent 分身。');
    if (hint.near && !ws.agents.has(hint.near)) throw new Error('拆分来源不存在。');
    if (hint.dir && !['auto', 'right', 'down'].includes(hint.dir)) throw new Error('无效的拆分方向。');
    let n = 1;
    const names = new Set([...ws.agents.values()].map(agent => agent.name));
    while (names.has(`分身 ${n}`)) n++;
    const agent = this.registerAgent(ws, { id: initial ? ws.id : randomUUID(), name: `分身 ${n}`, hint: { near: hint.near || null, dir: hint.dir || 'auto' } });
    if (!initial) this.publish();
    return agent.id;
  }
  registerAgent(ws, fields) {
    const agent = { tileLabel: '', profileId: '', ...fields, queue: [], engine: null, closing: false };
    agent.engine = this.createEngine(ws, agent);
    ws.agents.set(agent.id, agent);
    ws.engine = ws.agents.values().next().value.engine;
    return agent;
  }
  async closeAgent(wsId, agentId) {
    const ws = this.get(wsId), agent = this.agent(wsId, agentId);
    if ([...ws.agents.values()].filter(item => !item.closing).length <= 1) throw new Error('至少保留一个 Agent 分身。');
    agent.closing = true;
    agent.queue.length = 0;
    agent.engine.stop();
    await agent.engine.runningPromise;
    ws.agents.delete(agent.id);
    ws.engine = ws.agents.values().next().value.engine;
    this.publish();
  }
  publish() { this.emit({ type: 'workspaces', workspaces: this.state() }); }
  hasNative() { for (const ws of this.workspaces.values()) for (const tile of ws.tiles.values()) if (tile.hwnd) return true; return false; }
  findByHwnd(hwnd) {
    for (const ws of this.workspaces.values()) for (const tile of ws.tiles.values()) if (tile.hwnd === hwnd) return { ws, tile };
    return null;
  }

  newWorkspace(id, name) {
    const ws = { id, name, tiles: new Map(), rects: new Map(), focused: null, engine: null, agents: new Map(), folder: null, closing: false };
    this.workspaces.set(id, ws);
    return ws;
  }
  createWorkspace() {
    const used = new Set([...this.workspaces.values()].map(ws => ws.name));
    let n = 1;
    while (used.has(`coco ${n}`)) n++;
    const ws = this.newWorkspace(randomUUID(), `coco ${n}`);
    this.addAgent(ws.id, {}, true);
    this.addTile(ws.id);
    if (!this.activeId) this.activeId = ws.id;
    // Legacy installs restore the first workspace by name on startup. Reusing
    // the name of a closed workspace must not grant a new workspace its folder.
    const saved = this.workspaces.size === 1 && this.folders?.get(ws.name);
    ws.restoreFolder = Boolean(saved);
    if (saved) WorkspaceFolder.open(saved).then(folder => {
      if (this.workspaces.has(ws.id) && !ws.folder && !ws.changingFolder && !ws.folderChanged && this.folders.get(ws.name) === saved && !this.busy(ws)) {
        ws.folder = folder;
        this.publish();
      }
    }).catch(() => {});
    return ws;
  }
  async closeWorkspace(id) {
    const ws = this.get(id);
    if (ws.closing || [...this.workspaces.values()].filter(item => !item.closing).length <= 1) throw new Error('至少保留一个工作区。');
    ws.closing = true;
    for (const agent of ws.agents.values()) { agent.queue.length = 0; agent.engine.stop(); }
    await Promise.allSettled([...ws.agents.values()].map(agent => agent.engine.runningPromise));
    await Promise.allSettled([...ws.tiles.keys()].map(tileId => this.closeTile(id, tileId, false)));
    this.workspaces.delete(id);
    if (this.activeId === id) this.activeId = [...this.workspaces.values()].find(item => !item.closing).id;
    this.publish();
    return this.activeId;
  }
  async renameWorkspace(id, name) {
    const text = String(name || '').trim().slice(0, 24);
    if (!text) throw new Error('名称不能为空。');
    if ([...this.workspaces.values()].some(item => item.id !== id && item.name === text)) throw new Error('已有同名工作区。');
    const ws = this.get(id);
    if (ws.changingFolder) throw new Error('正在更新文件夹。');
    const previous = ws.name;
    ws.name = text;
    if (ws.folder && text !== previous) {
      ws.changingFolder = ws.renaming = true;
      try { await this.folders?.rename(previous, text); }
      catch (error) { ws.name = previous; throw error; }
      finally { ws.changingFolder = ws.renaming = false; }
    }
    this.publish();
  }
  busy(ws) {
    return ws.closing || [...ws.agents.values()].some(agent => agent.engine.active() || agent.engine.runningPromise || agent.queue.length);
  }
  async changeFolder(id, directory) {
    const ws = this.get(id);
    if (ws.changingFolder || this.busy(ws)) throw new Error('coco 工作时不能更换文件夹。');
    ws.changingFolder = true;
    try {
      const folder = directory == null ? null : await WorkspaceFolder.open(directory);
      await this.folders?.set(ws.name, folder?.root || null);
      ws.folder = folder;
      ws.folderChanged = true;
      ws.restoreFolder = Boolean(folder);
    } finally { ws.changingFolder = false; }
    this.publish();
    return ws.folder?.root || null;
  }
  setFolder(id, directory) { return this.changeFolder(id, directory); }
  clearFolder(id) { return this.changeFolder(id, null); }
  async folderFiles(id, query) {
    const ws = this.get(id);
    return ws.folder ? ws.folder.find(query, 300, undefined, canOpen) : [];
  }
  activate(id) {
    this.get(id);
    this.activeId = id;
    this.schedulePlace();
  }
  focusTile(wsId, tileId) {
    const ws = this.get(wsId);
    if (ws.tiles.has(tileId)) ws.focused = tileId;
  }

  newTile(id, label, hint) {
    return { id, label, kind: 'empty', title: '新拼贴', url: '', status: 'idle', error: '', hint, revision: 0, lifetime: new AbortController() };
  }
  addTile(wsId, hint = {}) {
    const ws = this.get(wsId);
    if (ws.closing) throw new Error('工作区正在关闭。');
    if (ws.tiles.size >= MAX_TILES) throw new Error(`一个工作区最多 ${MAX_TILES} 个拼贴。`);
    const used = new Set([...ws.tiles.values()].map(tile => tile.label));
    const label = [...LABELS].find(letter => !used.has(letter));
    const near = hint.near && ws.tiles.has(hint.near) ? hint.near : ws.focused;
    const tile = this.newTile(randomUUID(), label, { near, dir: ['right', 'down'].includes(hint.dir) ? hint.dir : 'auto' });
    ws.tiles.set(tile.id, tile);
    ws.focused = tile.id;
    this.publish();
    return tile;
  }
  emptyTile(ws) {
    const focused = ws.tiles.get(ws.focused);
    const reserved = new Set([...ws.agents.values()].map(a => a.tileLabel));
    const available = tile => tile?.kind === 'empty' && !tile.opening && !reserved.has(tile.label);
    if (available(focused)) return focused;
    return [...ws.tiles.values()].find(available) || null;
  }
  async reserve(ws, tile, signal, work) {
    check(signal, tile);
    if (ws.closing || tile.opening || tile.kind !== 'empty') throw new Error(`拼贴 ${tile.label} 已有内容或正在打开。`);
    tile.opening = true;
    try {
      const result = await work();
      check(signal, tile);
      return result;
    } finally { tile.opening = false; }
  }
  async closeTile(wsId, tileId, publish = true, signal, callerId) {
    const ws = this.get(wsId);
    const tile = this.tile(ws, tileId);
    check(signal, tile);
    tile.closed = true;
    tile.lifetime.abort();
    const bound = [...ws.agents.values()].filter(agent => agent.tileLabel === tile.label);
    if (bound.length && !ws.closing) {
      // Preserve the assignment (and layout slot) without allowing old actions onto its replacement.
      for (const agent of bound) {
        if (agent.id === callerId) continue;
        agent.queue.length = 0;
        agent.engine.stop();
      }
      const empty = this.newTile(tileId, tile.label, tile.hint);
      empty.revision = tile.revision + 1;
      ws.tiles.set(tileId, empty);
    } else {
      ws.tiles.delete(tileId);
      ws.rects.delete(tileId);
      if (ws.focused === tileId) ws.focused = [...ws.tiles.keys()].at(-1) || null;
    }
    this.destroyView(tile);
    if (tile.hwnd) await this.layoutHost.call('close', { hwnd: tile.hwnd }).catch(() => {});
    if (publish) this.publish();
  }
  destroyView(tile) {
    if (!tile.view) return;
    const view = tile.view;
    tile.view = null;
    try { this.win.contentView.removeChildView(view); } catch {}
    if (!view.webContents.isDestroyed()) view.webContents.close();
  }
  reset(ws, tile, error = '') {
    tile.lifetime.abort();
    this.destroyView(tile);
    Object.assign(tile, this.newTile(tile.id, tile.label, tile.hint), {
      hwnd: null, pid: null, bounds: null, visible: null, launch: null, fileRoot: null, error,
      revision: tile.revision + 1, canBack: false, canForward: false,
    });
    this.publish();
  }

  async openTile(wsId, tileId, target = {}) {
    const ws = this.get(wsId);
    const tile = this.tile(ws, tileId);
    if (tile.opening || (tile.kind !== 'empty' && tile.status !== 'error')) throw new Error('这个拼贴已经打开了内容。');
    if (tile.kind !== 'empty') this.reset(ws, tile);
    ws.focused = tile.id;
    return this.reserve(ws, tile, null, () => {
      if (target.kind === 'web') return this.loadWeb(ws, tile, normalizeUrl(target.url));
      if (target.kind === 'app') return this.launch(ws, tile, { id: String(target.id || ''), name: String(target.name || '应用'), android: Boolean(target.android) }, tile.lifetime.signal);
      if (target.kind === 'window') return this.adoptExisting(ws, tile, String(target.hwnd || ''));
      if (target.kind === 'file') return this.openFile(ws, tile, String(target.path || ''), target.mode, tile.lifetime.signal);
      throw new Error('未知的打开方式。');
    });
  }

  // ---- files from the workspace folder ----
  async openFile(ws, tile, rel, mode, signal) {
    if (!ws.folder) throw new Error('这个工作区还没有绑定文件夹。');
    const source = ws.folder;
    const { file, kind, name } = await source.openable(rel, mode);
    check(signal, tile);
    if (source !== ws.folder) throw new Error('绑定的文件夹已更改。');
    return kind === 'web' ? this.loadLocal(ws, tile, file, name, signal) : this.launchFile(ws, tile, file, name, signal);
  }
  async loadLocal(ws, tile, file, name, signal) {
    if (!tile.view) tile.view = this.createView(ws, tile);
    tile.fileRoot = ws.folder.root;
    const url = pathToFileURL(file).href;
    Object.assign(tile, { kind: 'web', url, title: name, status: 'loading', error: '' });
    this.publish();
    this.schedulePlace();
    await this.loadUrl(tile, url, signal);
    return tile;
  }
  async launchFile(ws, tile, file, name, signal) {
    tile.fileRoot = ws.folder.root;
    Object.assign(tile, { kind: 'app', title: name, status: 'launching', error: '', launch: null });
    this.publish();
    try {
      const before = new Set((await this.windows()).map(item => item.hwnd));
      check(signal, tile);
      await this.io.call('openFile', { path: file }, 15000, signal);
      tile.launch = { before, target: { file: name } };
      const found = await this.waitWindow(tile, before, tile.launch.target, 30000, signal);
      await this.adopt(ws, tile, found, signal);
      return tile;
    } catch (error) {
      if (!tile.closed && !tile.hwnd) this.reset(ws, tile, error.message);
      throw error;
    }
  }

  // ---- web ----
  createView(ws, tile) {
    const view = new WebContentsView({ webPreferences: { partition: PARTITION, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false, spellcheck: false, plugins: true } });
    view.setBackgroundColor('#ffffffff');
    view.setVisible(false);
    this.win.contentView.addChildView(view);
    const wc = view.webContents;
    const sync = () => {
      if (tile.view !== view || wc.isDestroyed()) return;
      tile.url = wc.getURL();
      tile.title = wc.getTitle() || tile.url;
      tile.canBack = wc.navigationHistory.canGoBack();
      tile.canForward = wc.navigationHistory.canGoForward();
      this.publish();
    };
    // Local pages opened from the workspace folder may only link to files inside that folder.
    const allowed = url => {
      if (/^(https?|about|data|blob):/i.test(url)) return true;
      if (!/^file:/i.test(url) || !tile.fileRoot || tile.fileRoot !== ws.folder?.root) return false;
      try { return inside(tile.fileRoot, fs.realpathSync(fileURLToPath(url))); } catch { return false; }
    };
    wc.setWindowOpenHandler(({ url }) => {
      if (/^(https?|file):/i.test(url) && allowed(url)) setImmediate(() => wc.loadURL(url).catch(() => {}));
      return { action: 'deny' };
    });
    wc.on('will-navigate', (event, url) => { if (!allowed(url)) event.preventDefault(); });
    wc.on('did-start-loading', () => { tile.status = 'loading'; tile.error = ''; tile.revision++; this.publish(); this.schedulePlace(); });
    wc.on('did-stop-loading', () => { if (tile.status === 'loading') tile.status = 'ready'; sync(); });
    wc.on('did-navigate', () => { tile.revision++; sync(); });
    wc.on('did-navigate-in-page', () => { tile.revision++; sync(); });
    wc.on('page-title-updated', sync);
    wc.on('did-fail-load', (_event, code, description, _url, isMainFrame) => {
      if (!isMainFrame || code === -3) return;
      tile.status = 'error';
      tile.error = `${description || '页面加载失败'}（${code}）`;
      this.publish();
      this.schedulePlace();
    });
    wc.on('render-process-gone', () => { tile.status = 'error'; tile.error = '页面进程已退出，请刷新。'; this.publish(); });
    wc.on('focus', () => { ws.focused = tile.id; this.emit({ type: 'focus', wsId: ws.id, tileId: tile.id }); });
    wc.on('will-prevent-unload', event => event.preventDefault());
    wc.on('context-menu', (_event, params) => {
      const history = wc.navigationHistory;
      Menu.buildFromTemplate([
        { label: '后退', enabled: history.canGoBack(), click: () => history.goBack() },
        { label: '前进', enabled: history.canGoForward(), click: () => history.goForward() },
        { label: '刷新', click: () => wc.reload() },
        { type: 'separator' },
        { label: '剪切', role: 'cut', enabled: params.editFlags.canCut },
        { label: '复制', role: 'copy', enabled: params.editFlags.canCopy },
        { label: '粘贴', role: 'paste', enabled: params.editFlags.canPaste },
        { label: '全选', role: 'selectAll' },
      ]).popup({ window: this.win });
    });
    return view;
  }
  async loadWeb(ws, tile, url, signal) {
    check(signal, tile);
    if (!tile.view) tile.view = this.createView(ws, tile);
    Object.assign(tile, { kind: 'web', url, title: new URL(url).hostname || url, status: 'loading', error: '' });
    this.publish();
    this.schedulePlace();
    await this.loadUrl(tile, url, signal);
    return tile;
  }
  async loadUrl(tile, url, signal) {
    check(signal, tile);
    const wc = tile.view.webContents;
    const timer = new AbortController();
    try {
      await interruptible(Promise.race([
        wc.loadURL(url).catch(error => {
          if (error.code !== 'ERR_ABORTED' && !tile.closed) throw new Error(tile.error || error.message);
        }),
        sleep(20000, timer.signal),
      ]), signal);
    } finally { timer.abort(); }
  }
  async ready(tile, signal, timeout = 15000) {
    const deadline = Date.now() + timeout;
    const wc = tile.view?.webContents;
    for (;;) {
      check(signal, tile);
      if (!wc || wc.isDestroyed() || wc !== tile.view?.webContents) throw new Error('网页拼贴已改变，请重新观察。');
      if (tile.status === 'error') throw new Error(tile.error || '网页加载失败。');
      if (tile.status === 'ready' && !wc.isLoadingMainFrame() && wc.getURL() && tile.view.getBounds().width > 1 && tile.view.getBounds().height > 1) return wc;
      if (Date.now() >= deadline) throw new Error('网页尚未就绪，请等加载完成后重新观察。');
      await sleep(70, signal);
    }
  }
  // An explicit wait_after is handled by the caller. Default waits on web tiles can finish early
  // once DOM mutations and navigation have settled, without taking intermediate screenshots.
  async waitStable(wsId, label, ms, signal) {
    const tile = this.tileByLabel(this.get(wsId), label);
    check(signal, tile);
    if (!tile.view || ms <= 450) return sleep(ms, signal);
    const deadline = Date.now() + ms;
    await sleep(180, signal);
    const wc = await this.ready(tile, signal, Math.max(0, deadline - Date.now())).catch(() => null);
    check(signal, tile);
    if (!wc) return;
    const remaining = Math.max(0, deadline - Date.now());
    if (remaining < 300) return sleep(remaining, signal);
    const probe = `new Promise(resolve => {
      let quiet;
      const done = () => { observer.disconnect(); clearTimeout(quiet); clearTimeout(limit); resolve(true); };
      const observer = new MutationObserver(() => { clearTimeout(quiet); quiet = setTimeout(done, 300); });
      const limit = setTimeout(done, ${remaining});
      observer.observe(document, {childList:true, attributes:true, characterData:true, subtree:true});
      quiet = setTimeout(done, 300);
    })`;
    const timer = new AbortController();
    try {
      await interruptible(Promise.race([wc.executeJavaScript(probe).catch(() => false), sleep(remaining, timer.signal)]), signal);
    } finally { timer.abort(); }
  }
  navigate(wsId, tileId, action, url) {
    const tile = this.tile(this.get(wsId), tileId);
    if (!tile.view) throw new Error('只有网页拼贴可以导航。');
    const wc = tile.view.webContents;
    if (action === 'back' && wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
    else if (action === 'forward' && wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
    else if (action === 'reload') wc.reload();
    else if (action === 'url') wc.loadURL(normalizeUrl(url)).catch(() => {});
  }

  // ---- native windows ----
  async apps(refresh = false) {
    if (!this.catalog || refresh) {
      this.catalog = this.io.call('apps', {}, 90000).then(result => ({ client: result.client, apps: cleanApps(result.apps || []) }));
      this.catalog.catch(() => { this.catalog = null; });
    }
    return this.catalog;
  }
  windows() { return this.layoutHost.call('windows', { exclude: process.pid }); }
  async desktopWindows() {
    return (await this.windows()).filter(item => !this.findByHwnd(item.hwnd)).map(({ hwnd, title, process: name }) => ({ hwnd, title, process: name }));
  }
  async launch(ws, tile, entry, signal) {
    const catalog = await interruptible(this.apps(), signal);
    check(signal, tile);
    const listed = catalog.apps.find(app => app.id === entry.id && Boolean(app.android) === Boolean(entry.android));
    if (!listed) throw new Error('应用未找到，请刷新应用列表。');
    entry = listed;
    Object.assign(tile, { kind: entry.android ? 'android' : 'app', title: entry.name, status: 'launching', error: '', launch: null });
    this.publish();
    try {
      const existing = await this.windows();
      const before = new Set(existing.map(item => item.hwnd));
      if (entry.android && !catalog.client) throw new Error('没有找到 WSA（Windows 安卓子系统）。');
      check(signal, tile);
      await this.io.call('launch', { app: entry.id, android: entry.android, client: catalog.client }, 15000, signal);
      // WSA names each Android window's class after its package, so an app that is already running is found directly.
      const running = entry.android ? existing.filter(item => matchesWindow(item, entry) && !this.findByHwnd(item.hwnd)) : [];
      if (running.length > 1) throw new Error('找到多个候选窗口，请在「窗口」里选择。');
      tile.launch = running.length ? null : { before, target: entry };
      const found = running[0] || await this.waitWindow(tile, before, entry, entry.android ? 60000 : 25000, signal);
      await this.adopt(ws, tile, found, signal);
      return tile;
    } catch (error) {
      if (!tile.closed && !tile.hwnd) this.reset(ws, tile, error.message);
      throw error;
    }
  }
  // Launchers (explorer, WsaClient) rarely own the window they open, so the new window is found by diffing.
  async waitWindow(tile, before, target, timeout, signal) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      await sleep(Math.min(450, deadline - Date.now()), signal);
      check(signal, tile);
      const fresh = (await this.windows()).filter(item => !before.has(item.hwnd) && !this.findByHwnd(item.hwnd) && matchesWindow(item, target));
      check(signal, tile);
      if (fresh.length > 1) throw new Error('找到多个候选窗口，请在「窗口」里选择。');
      if (fresh.length === 1) return fresh[0];
    }
    throw new Error(target?.android ? '安卓应用窗口没有出现。WSA 首次启动较慢，可以稍后重试。' : '没有检测到匹配的新窗口。为避免接管无关应用，请在「窗口」里手动选择。');
  }
  async adoptExisting(ws, tile, hwnd) {
    const found = (await this.windows()).find(item => item.hwnd === hwnd);
    if (!found) throw new Error('窗口已关闭或不可接入。');
    tile.launch = null;
    return this.adopt(ws, tile, found);
  }
  async adopt(ws, tile, found, signal) {
    check(signal, tile);
    this.attaching ??= new Set();
    if (this.findByHwnd(found.hwnd) || this.attaching.has(found.hwnd)) throw new Error('该窗口已经在 coco 中。');
    this.attaching.add(found.hwnd);
    try {
      try {
        await this.layoutHost.call('attach', { hwnd: found.hwnd, pid: found.pid, owner: this.owner }, 15000, signal);
        if (this.disposing || tile.closed || ws.closing || signal?.aborted) throw new Error('拼贴已关闭或任务已停止。');
      } catch (error) {
        // A timed-out attach may still be executing in Win32. Queue its matching
        // release before allowing another reservation for this same handle.
        await this.layoutHost.call('release', { hwnd: found.hwnd, pid: found.pid }, 4000).catch(() => {});
        throw error;
      }
      if (tile.kind === 'empty') tile.kind = /^WsaClient$/i.test(found.process) ? 'android' : 'app';
      Object.assign(tile, { hwnd: found.hwnd, pid: found.pid, process: found.process, title: found.title, status: 'ready', error: '', adoptedAt: Date.now(),
        androidPackage: tile.kind === 'android' ? found.className : undefined, controlIDs: new Map(), nextControl: 0 });
      tile.revision++;
    } finally { this.attaching.delete(found.hwnd); }
    this.publish();
    await this.flushPlacement();
    return tile;
  }
  windowGone(ws, tile) {
    // A splash screen often closes right after launch; keep looking for the real window for a while.
    if (tile.launch?.before && Date.now() - tile.adoptedAt < 20000 && !tile.relaunching) {
      tile.relaunching = true;
      Object.assign(tile, { hwnd: null, status: 'launching' });
      this.publish();
      this.waitWindow(tile, tile.launch.before, tile.launch.target, 20000)
        .then(found => this.adopt(ws, tile, found))
        .catch(() => { if (!tile.closed) this.reset(ws, tile, '应用窗口已关闭。'); })
        .finally(() => { tile.relaunching = false; });
      return;
    }
    this.reset(ws, tile, '应用窗口已关闭。');
  }

  // ---- placement ----
  setRects(wsId, rects) {
    const ws = this.workspaces.get(wsId);
    if (!ws || !rects || typeof rects !== 'object') return;
    for (const [tileId, rect] of Object.entries(rects)) {
      if (!ws.tiles.has(tileId)) continue;
      const old = ws.rects.get(tileId);
      ws.rects.set(tileId, rect && [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) && rect.width > 8 && rect.height > 8
        ? { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) } : null);
      const next = ws.rects.get(tileId);
      if (old?.width !== next?.width || old?.height !== next?.height) ws.tiles.get(tileId).revision++;
    }
    for (const waiter of [...this.rectWaiters]) waiter();
    this.schedulePlace();
  }
  waitFor(predicate, timeout = 2500) {
    if (predicate()) return Promise.resolve(true);
    return new Promise(resolve => {
      const check = () => { if (predicate()) done(true); };
      const done = value => { clearTimeout(timer); this.rectWaiters.delete(check); resolve(value); };
      const timer = setTimeout(() => done(predicate()), timeout);
      this.rectWaiters.add(check);
    });
  }
  toScreen(rect) {
    const content = this.win.getContentBounds();
    const r = screen.dipToScreenRect(this.win, { x: content.x + rect.x, y: content.y + rect.y, width: rect.width, height: rect.height });
    return { x: r.x, y: r.y, w: r.width, h: r.height };
  }
  schedulePlace() {
    if (this.placing) { this.placeAgain = true; return; }
    this.placing = true;
    this.applyPlacement().catch(() => {}).finally(() => {
      this.placing = false;
      if (this.placeAgain) { this.placeAgain = false; this.schedulePlace(); return; }
      for (const resolve of this.placeWaiters.splice(0)) resolve();
    });
  }
  flushPlacement() { return new Promise(resolve => { this.placeWaiters.push(resolve); this.schedulePlace(); }); }
  async applyPlacement() {
    if (!this.win || this.win.isDestroyed()) return;
    const visibleWindow = this.win.isVisible() && !this.win.isMinimized();
    const items = [];
    for (const ws of this.workspaces.values()) {
      const shown = visibleWindow && ws.id === this.activeId;
      for (const tile of ws.tiles.values()) {
        const rect = ws.rects.get(tile.id);
        if (tile.view) {
          // Hidden views keep their size so background captures match what the agent will click.
          const key = rect ? `${rect.x},${rect.y},${rect.width},${rect.height}` : '';
          if (rect && key !== tile.bounds) { tile.view.setBounds(rect); tile.bounds = key; }
          const visible = Boolean(shown && rect && tile.status !== 'error');
          if (visible !== tile.visible) { tile.view.setVisible(visible); tile.visible = visible; }
        }
        if (tile.hwnd) items.push(shown && rect ? { hwnd: tile.hwnd, ...this.toScreen(rect), show: true } : { hwnd: tile.hwnd, x: 0, y: 0, w: 0, h: 0, show: false });
      }
    }
    if (!items.length) return;
    let changed = false;
    for (const result of await this.layoutHost.call('place', { items })) {
      const found = this.findByHwnd(result.hwnd);
      if (!found) continue;
      if (!result.alive) this.windowGone(found.ws, found.tile);
      else if (result.title && result.title !== found.tile.title) { found.tile.title = result.title; changed = true; }
    }
    if (changed) this.publish();
  }
  // Desktop and Android apps take real mouse and keyboard input, so their workspace must be on screen first.
  async reveal(ws, tile, signal) {
    check(signal, tile);
    if (this.activeId !== ws.id || !ws.rects.get(tile.id)) {
      this.activeId = ws.id;
      this.emit({ type: 'reveal', wsId: ws.id, tileId: tile.id });
      await interruptible(this.waitFor(() => Boolean(ws.rects.get(tile.id))), signal);
    }
    check(signal, tile);
    if (this.activeId !== ws.id || !ws.rects.get(tile.id)) throw new Error('拼贴不可见。');
    if (this.win.isMinimized()) this.win.restore();
    if (!this.win.isFocused()) { this.win.show(); this.win.focus(); }
    await interruptible(this.flushPlacement(), signal);
    await sleep(120, signal);
    check(signal, tile);
    if (this.activeId !== ws.id || !ws.rects.get(tile.id)) throw new Error('工作区画面已变化。');
  }
  lock(work, signal) {
    const run = this.inputLock.then(() => { check(signal); return work(); });
    this.inputLock = run.catch(() => {});
    return interruptible(run, signal);
  }
  revision(wsId, label) {
    const tile = this.tileByLabel(this.get(wsId), label);
    return `${tile.id}/${tile.revision}/${tile.hwnd || ''}`;
  }
  tileLifetime(wsId, label) {
    return this.tileByLabel(this.get(wsId), label).lifetime.signal;
  }
  async waitForMutation(wsId, label, version, ms, signal) {
    const tile = this.tileByLabel(this.get(wsId), label);
    check(signal, tile);
    if (!tile.view) throw new Error('网页拼贴已变化。');
    const timer = new AbortController();
    try {
      await interruptible(Promise.race([
        webOperation(tile.view.webContents, { op: 'wait', version, ms }).catch(() => false),
        sleep(ms, timer.signal),
      ]), signal);
    } finally { timer.abort(); }
    check(signal, tile);
  }
  // Acquired once by the tool layer, spanning action, local wait and observation.
  // Native input and capture take the global OS lock inside this lock, never in reverse.
  withTileLock(wsId, label, signal, work) {
    const ws = this.get(wsId);
    const tile = this.tileByLabel(ws, label);
    const run = (tile.sequence || Promise.resolve()).then(() => {
      check(signal, tile);
      if (ws.closing || this.disposing || ws.tiles.get(tile.id) !== tile) throw new Error('目标拼贴已更换。');
      if (disconnected(ws, tile)) throw new Error('此拼贴来自已解绑的文件夹，请重新绑定或手动关闭。');
      return work();
    });
    tile.sequence = run.then(() => {}, () => {});
    return interruptible(run, signal);
  }

  // ---- agent surface: everything here is scoped to one workspace ----
  describe(wsId) {
    const ws = this.get(wsId);
    return [...ws.tiles.values()].map(tile => {
      if (disconnected(ws, tile)) return { tile: tile.label, status: 'error', kind: tile.kind, title: '文件夹已解绑' };
      const rect = ws.rects.get(tile.id);
      return { tile: tile.label, kind: tile.kind, title: tile.title, url: tile.kind === 'web' ? tile.url : undefined, status: tile.status, error: tile.error || undefined, size: rect ? `${rect.width}×${rect.height}` : undefined, focused: ws.focused === tile.id || undefined };
    });
  }
  async agentOpen(ws, signal, label, open) {
    check(signal);
    if (ws.closing || this.disposing) throw new Error('工作区正在关闭。');
    const tile = label ? this.tileByLabel(ws, label) : this.emptyTile(ws) || this.addTile(ws.id);
    return this.reserve(ws, tile, signal, async () => {
      await interruptible(this.waitFor(() => ws.rects.has(tile.id)), signal);
      check(signal, tile);
      return open(tile, tileSignal(tile, signal));
    });
  }
  async agentOpenWeb(wsId, url, signal, label) {
    const ws = this.get(wsId), target = normalizeUrl(url);
    return this.agentOpen(ws, signal, label, (tile, live) => this.loadWeb(ws, tile, target, live));
  }
  async agentOpenApp(wsId, name, android, signal, label) {
    const ws = this.get(wsId);
    check(signal);
    const catalog = await interruptible(this.apps(), signal);
    const entry = findApp(catalog.apps, name, android);
    if (!entry) throw new Error(`没有找到应用「${name}」。用 tiles 的 apps 搜索准确名称。`);
    return this.agentOpen(ws, signal, label, (tile, live) => this.launch(ws, tile, entry, live));
  }
  async agentOpenFile(wsId, rel, mode, signal, label) {
    const ws = this.get(wsId);
    if (!ws.folder) throw new Error('这个工作区没有绑定文件夹。');
    check(signal);
    await interruptible(ws.folder.openable(rel, mode), signal);
    return this.agentOpen(ws, signal, label, (tile, live) => this.openFile(ws, tile, rel, mode, live));
  }
  folderOf(wsId) { return this.get(wsId).folder; }
  async agentClose(wsId, label, signal, callerId) {
    const tile = this.tileByLabel(this.get(wsId), label);
    return this.withTileLock(wsId, label, signal, () => this.closeTile(wsId, tile.id, true, signal, callerId));
  }
  async capture(wsId, label, max = 1400, signal, region, lossless = false) {
    const ws = this.get(wsId);
    const tile = this.tileByLabel(ws, label);
    check(signal, tile);
    validateRegion(region);
    if (tile.kind === 'empty') throw new Error(`拼贴 ${tile.label} 还是空的。`);
    if (tile.status === 'launching') throw new Error(`拼贴 ${tile.label} 的应用还在启动。`);
    if (tile.view) {
      // The compositor can still be preparing its first frame after did-stop-loading.
      // Only retry the capture, never the preceding input.
      let image;
      for (let attempt = 0; attempt < 4; attempt++) {
        const wc = await this.ready(tile, signal);
        const revision = tile.revision;
        const rect = cropRect(region, tile.view.getBounds());
        try {
          image = await interruptible(wc.capturePage(rect, { stayHidden: true, stayAwake: true }), signal);
          check(signal, tile);
          if (!image.isEmpty() && tile.status === 'ready' && tile.revision === revision) break;
        } catch (error) {
          check(signal, tile);
          if (attempt === 3) throw error;
        }
        if (attempt === 3) throw new Error('网页画面仍在变化，请稍后重新观察。');
        await sleep(100 * (attempt + 1), signal);
      }
      const size = image.getSize();
      const scale = Math.min(1, max / Math.max(size.width, size.height));
      const output = scale < 1 ? image.resize({ width: Math.max(1, Math.round(size.width * scale)), quality: 'good' }) : image;
      const { width, height } = output.getSize();
      const encoded = lossless ? output.toPNG() : output.toJPEG(80);
      return { tile, dataUrl: 'data:image/' + (lossless ? 'png' : 'jpeg') + ';base64,' + encoded.toString('base64'), width, height };
    }
    if (!tile.hwnd) throw new Error(`拼贴 ${tile.label} 没有可观察的内容。`);
    const hwnd = tile.hwnd;
    return this.lock(async () => {
      await this.reveal(ws, tile, signal);
      check(signal, tile);
      const revision = tile.revision;
      if (tile.hwnd !== hwnd) throw new Error('目标窗口已更换。');
      const shot = await this.io.call('capture', { hwnd, pid: tile.pid, max, lossless, region }, 20000, signal);
      check(signal, tile);
      if (tile.hwnd !== hwnd || revision !== tile.revision) throw new Error('目标窗口已变化，请重新观察。');
      if (!shot.pixels) throw new Error('窗口未返回画面。');
      return { tile, dataUrl: 'data:image/' + (lossless ? 'png' : 'jpeg') + ';base64,' + shot.pixels, width: shot.width, height: shot.height };
    }, signal);
  }
  async input(wsId, label, args, signal) {
    const ws = this.get(wsId);
    const tile = this.tileByLabel(ws, label);
    signal = tileSignal(tile, signal);
    check(signal, tile);
    const revision = tile.revision;
    if (tile.view) {
      await this.ready(tile, signal);
      check(signal, tile);
      if (tile.revision !== revision) throw new Error('网页已变化，请重新观察。');
      tile.revision++;
      return this.webInput(tile, args, signal);
    }
    if (!tile.hwnd) throw new Error(`拼贴 ${tile.label} 没有可操作的内容。`);
    const hwnd = tile.hwnd;
    return this.lock(async () => {
      check(signal, tile);
      if (tile.revision !== revision || tile.hwnd !== hwnd) throw new Error('窗口已变化，请重新观察。');
      if (args.requireCurrentFocus) {
        if (this.activeId !== ws.id || !ws.rects.get(tile.id)) throw new Error('窗口已不可见，请重新观察。');
      } else await this.reveal(ws, tile, signal);
      check(signal, tile);
      if (tile.revision !== revision || tile.hwnd !== hwnd) throw new Error('窗口已变化，请重新观察。');
      tile.revision++;
      await this.nativeInput(tile, args, signal);
    }, signal);
  }
  // No global keyboard or desktop coordinates are involved in UIA reads/writes.
  // Resolve the HWND again in the helper, including when a request was queued.
  async nativeRequest(wsId, label, command, signal) {
    const ws = this.get(wsId), tile = this.tileByLabel(ws, label);
    if (!tile.hwnd || !tile.pid || !['app', 'android'].includes(tile.kind)) throw new Error('请等待窗口就绪。');
    const { hwnd, pid } = tile;
    const revision = tile.revision;
    const write = ['set', 'perform'].includes(command.op);
    signal = tileSignal(tile, signal);
    const request = async () => {
      check(signal, tile);
      if (tile.revision !== revision || tile.hwnd !== hwnd || tile.pid !== pid || disconnected(ws, tile))
        throw new Error('窗口已变化，请重新读取。');
      if (write) tile.revision++;
      const data = await this.uia.call('ui', { ...command, hwnd, pid }, 4500, signal);
      check(signal, tile);
      if (tile.revision !== revision + Number(write) || tile.hwnd !== hwnd || tile.pid !== pid || disconnected(ws, tile))
        throw new Error('窗口已变化，请重新读取。');
      return data;
    };
    return write ? this.lock(request, signal) : request();
  }
  async nativeControls(wsId, label, options, signal, androidSerial) {
    const tile = this.tileByLabel(this.get(wsId), label);
    const revision = tile.revision;
    let data;
    try {
      data = await this.nativeRequest(wsId, label, { op: 'read', ...options }, signal);
    } catch (error) {
      check(signal, tile);
      if (revision !== tile.revision || !tile.hwnd || !tile.pid || /changed|变化|更换/.test(error.message)) throw error;
      // A custom-drawn surface or stalled provider may not expose controls.
      // Only look may choose a fallback. Never retry an input this way.
      data = { controls: [], lines: [], rows: [] };
    }
    const page = { source: 'uia', title: tile.title, truncated: data.truncated };
    if (tile.kind === 'android' && androidSerial && !data.controls.length && !data.lines.length && !data.rows.length) {
      const android = await readAndroid({ serial: androidSerial, pkg: tile.androidPackage, signal: tileSignal(tile, signal), options });
      check(signal, tile);
      if (revision !== tile.revision) throw new Error('安卓窗口已变化，请重新读取。');
      if (android) return { ...android, title: tile.title };
    }
    if (['read_list', 'read_table'].includes(options.kind)) return { ...page, rows: data.rows || [] };
    const ids = tile.controlIDs ??= new Map();
    tile.nextControl ??= 0;
    const controls = data.controls.map(({ token, ...item }) => {
      if (!ids.has(token)) ids.set(token, tile.nextControl++);
      return { ...item, element: ids.get(token), ref: token };
    });
    if (ids.size > 2000) {
      const live = new Set(controls.map(item => item.ref));
      for (const token of ids.keys()) if (!live.has(token)) ids.delete(token);
    }
    return { ...page, controls, text: data.lines.join('\n') };
  }
  async nativeControl(wsId, label, { op, method, text, amount, ref }, signal) {
    if (!['validate', 'set', 'verify', 'perform'].includes(op) || !ref) throw new Error('请重新读取窗口控件。');
    return this.nativeRequest(wsId, label, { op, method, text, amount, ref }, signal);
  }
  async nativeInput(tile, args, signal) {
    const hwnd = tile.hwnd;
    const dispatch = (action, data) => {
      check(signal, tile);
      if (tile.hwnd !== hwnd) throw new Error('目标窗口已更换。');
      return this.io.call(action, { hwnd, pid: tile.pid, ...data }, 15000, signal);
    };
    const amount = Math.max(-20, Math.min(20, Number(args.amount) || 3));
    if (['click', 'double_click', 'right_click', 'move', 'drag'].includes(args.action)) {
      point(args.x, 1001); point(args.y, 1001);
      if (args.action === 'drag') { point(args.to_x, 1001); point(args.to_y, 1001); }
    }
    switch (args.action) {
      case 'click': case 'double_click': case 'right_click':
        return dispatch('click', { x: args.x, y: args.y, button: args.action === 'right_click' ? 'right' : 'left', count: args.action === 'double_click' ? 2 : 1 });
      case 'move': return dispatch('move', { x: args.x, y: args.y });
      case 'drag': return dispatch('drag', { x: args.x, y: args.y, toX: args.to_x, toY: args.to_y });
      case 'scroll': return dispatch('scroll', { x: args.x ?? 500, y: args.y ?? 500, amount: Math.round(-120 * amount) });
      case 'type':
        if (typeof args.text !== 'string' || !args.text || args.text.length > 5000) throw new Error('输入内容需为 1–5000 字。');
        // Split by code point so stopping a long input never leaves half a surrogate pair.
        for (const [index, text] of args.text.match(/[\s\S]{1,16}/gu).entries()) {
          await dispatch('type', { text, continuation: index > 0 || !!args.requireCurrentFocus });
        }
        return;
      case 'key':
        if (!args.key) throw new Error('请指定按键。');
        return dispatch('key', { key: String(args.key), requireCurrentFocus: !!args.requireCurrentFocus });
      default: throw new Error('未知的操作。');
    }
  }
  async webInput(tile, args, signal) {
    const wc = tile.view.webContents;
    const bounds = tile.view.getBounds();
    const at = (x, y) => ({ x: point(x, bounds.width), y: point(y, bounds.height) });
    switch (args.action) {
      case 'click': case 'double_click': case 'right_click': {
        const p = at(args.x, args.y);
        const button = args.action === 'right_click' ? 'right' : 'left';
        wc.sendInputEvent({ type: 'mouseMove', ...p });
        for (let count = 1; count <= (args.action === 'double_click' ? 2 : 1); count++) {
          wc.sendInputEvent({ type: 'mouseDown', ...p, button, clickCount: count });
          wc.sendInputEvent({ type: 'mouseUp', ...p, button, clickCount: count });
        }
        return;
      }
      case 'move': wc.sendInputEvent({ type: 'mouseMove', ...at(args.x, args.y) }); return;
      case 'drag': {
        const a = at(args.x, args.y), b = at(args.to_x, args.to_y);
        wc.sendInputEvent({ type: 'mouseMove', ...a });
        wc.sendInputEvent({ type: 'mouseDown', ...a, button: 'left', clickCount: 1 });
        for (let i = 1; i <= 12; i++) wc.sendInputEvent({ type: 'mouseMove', x: Math.round(a.x + (b.x - a.x) * i / 12), y: Math.round(a.y + (b.y - a.y) * i / 12), modifiers: ['leftButtonDown'] });
        wc.sendInputEvent({ type: 'mouseUp', ...b, button: 'left', clickCount: 1 });
        return;
      }
      case 'scroll': {
        const p = at(args.x ?? 500, args.y ?? 500);
        const amount = Math.max(-20, Math.min(20, Number(args.amount) || 3));
        wc.sendInputEvent({ type: 'mouseMove', ...p });
        wc.sendInputEvent({ type: 'mouseWheel', ...p, deltaX: 0, deltaY: -100 * amount, canScroll: true });
        return;
      }
      case 'type':
        if (typeof args.text !== 'string' || !args.text || args.text.length > 5000) throw new Error('输入内容需为 1–5000 字。');
        await this.requireTextTarget(tile, signal);
        return wc.insertText(args.text);
      case 'key': return this.webKey(wc, String(args.key || ''));
      default: throw new Error('未知的操作。');
    }
  }
  webKey(wc, chord) {
    const parts = chord.split('+').map(part => part.trim()).filter(Boolean);
    if (!parts.length) throw new Error('请指定按键。');
    const modifiers = parts.slice(0, -1).map(part => MODIFIERS[part.toUpperCase()]).filter(Boolean);
    const last = parts.at(-1);
    const keyCode = KEY_NAMES[last.toUpperCase()] || (last.length === 1 ? last.toUpperCase() : last);
    const char = keyCode === 'Enter' ? '\r' : keyCode === 'Space' ? ' ' : last.length === 1 ? (modifiers.includes('shift') ? last.toUpperCase() : last.toLowerCase()) : null;
    wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
    if (char && !modifiers.some(m => ['control', 'alt', 'meta'].includes(m))) wc.sendInputEvent({ type: 'char', keyCode: char, modifiers });
    wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
  }
  async requireTextTarget(tile, signal, elementId = null) {
    const revision = tile.revision;
    const editable = await interruptible(webOperation(tile.view.webContents, { op: 'focused', element: elementId }), signal);
    check(signal, tile);
    if (!editable || tile.revision !== revision) throw new Error('网页输入框未获得焦点，请重新观察并点击输入框。');
  }
  // Private adapter used by the local executor. No operation names or scripts from
  // the model are passed through to the renderer.
  async webControl(wsId, label, command, signal) {
    const tile = this.tileByLabel(this.get(wsId), label);
    const revision = tile.revision;
    signal = tileSignal(tile, signal);
    const wc = await this.ready(tile, signal);
    check(signal, tile);
    if (revision !== tile.revision) throw new Error('网页已变化，请重新读取。');
    if (command.op === 'set') tile.revision++;
    const result = await interruptible(webOperation(wc, command), signal);
    check(signal, tile);
    if (tile.revision !== revision + (command.op === 'set' ? 1 : 0)) throw new Error('网页已变化，请重新读取。');
    return result;
  }
  async web(wsId, label, args, signal) {
    const ws = this.get(wsId);
    const tile = this.tileByLabel(ws, label);
    check(signal, tile);
    if (!tile.view) throw new Error(`拼贴 ${tile.label} 不是网页。`);
    signal = tileSignal(tile, signal);
    const wc = tile.view.webContents;
    const initial = tile.revision;
    if (['read', 'click_element', 'fill'].includes(args.action)) {
      await this.ready(tile, signal);
      check(signal, tile);
      if (args.action !== 'read' && tile.revision !== initial) throw new Error('网页已变化，请重新 read。');
    }
    const element = () => {
      const id = Number(args.element);
      if (!Number.isInteger(id) || id < 0) throw new Error('请提供 read 结果中的元素编号。');
      return id;
    };
    switch (args.action) {
      case 'navigate':
        await this.loadWeb(ws, tile, normalizeUrl(args.url), signal);
        return { url: wc.getURL(), title: wc.getTitle() };
      case 'back': case 'forward': case 'reload': {
        if (args.action === 'back' && !wc.navigationHistory.canGoBack()) throw new Error('没有上一页。');
        if (args.action === 'forward' && !wc.navigationHistory.canGoForward()) throw new Error('没有下一页。');
        tile.revision++;
        this.navigate(wsId, tile.id, args.action);
        await sleep(120, signal);
        await this.ready(tile, signal);
        return { url: wc.getURL(), title: wc.getTitle() };
      }
      case 'read': {
        const page = await interruptible(webOperation(wc, { op: 'read', visibleOnly: !!args.visibleOnly,
          kind: args.kind, query: args.query, limit: args.limit, offset: args.offset }), signal);
        const named = await interruptible(supplementNames(wc, page, signal), signal);
        delete page.missing;
        if (named) page.ax = named;
        check(signal, tile);
        if (tile.revision !== initial) throw new Error('网页已变化，请重新读取。');
        return page;
      }
      case 'click_element': {
        const id = element();
        const center = await interruptible(webOperation(wc, { op: 'center', element: id }), signal);
        check(signal, tile);
        if (!center || tile.revision !== initial) throw new Error('元素不存在、已变化或被遮挡，请重新 read。');
        const zoom = wc.getZoomFactor();
        const p = { x: Math.round(center.x * zoom), y: Math.round(center.y * zoom) };
        tile.revision++;
        wc.sendInputEvent({ type: 'mouseMove', ...p });
        wc.sendInputEvent({ type: 'mouseDown', ...p, button: 'left', clickCount: 1 });
        wc.sendInputEvent({ type: 'mouseUp', ...p, button: 'left', clickCount: 1 });
        return { clicked: id };
      }
      case 'fill': {
        const id = element();
        if (typeof args.text !== 'string' || args.text.length > 5000) throw new Error('请提供最多 5000 字的内容。');
        const ok = await interruptible(webOperation(wc, { op: 'focus', element: id }), signal);
        check(signal, tile);
        if (!ok || tile.revision !== initial) throw new Error('元素不可编辑或已变化，请重新 read。');
        await this.requireTextTarget(tile, signal, id);
        tile.revision++;
        if (args.text) await wc.insertText(args.text);
        else this.webKey(wc, 'Delete');
        return { filled: id };
      }
      default: throw new Error('未知的网页操作。');
    }
  }

  // Embedded windows go back to the desktop with their original frame; closing the owner would destroy them.
  async dispose() {
    this.disposing = true;
    clearInterval(this.timer);
    const releases = [];
    for (const hwnd of this.attaching || []) releases.push(this.layoutHost.call('release', { hwnd }, 4000).catch(() => {}));
    for (const ws of this.workspaces.values()) for (const tile of ws.tiles.values()) {
      tile.closed = true;
      tile.lifetime.abort();
      if (tile.hwnd) releases.push(this.layoutHost.call('release', { hwnd: tile.hwnd }, 4000).catch(() => {}));
    }
    await Promise.race([Promise.allSettled(releases), sleep(5000)]);
    this.layoutHost.close();
    this.io.close();
    this.uia?.close();
  }
}

module.exports = { WorkspaceManager, normalizeUrl, cleanApps, findApp };

const { app, BrowserWindow, ipcMain, safeStorage, dialog, nativeImage, nativeTheme, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs/promises');
const { SessionStore, connectQueue } = require('./sessions.cjs');
const { ConfigStore } = require('./config.cjs');
const { HistoryStore } = require('./history.cjs');
const { WorkspaceTools } = require('./tools.cjs');
const { WorkspaceManager } = require('./workspaces.cjs');
const { FolderStore } = require('./folder.cjs');
const { AgentEngine } = require('./agent.cjs');
const { requestResponse, responseText } = require('./provider.cjs');

app.setName('coco');
if (process.env.COCO_USER_DATA) app.setPath('userData', process.env.COCO_USER_DATA);
let win, config, history, manager, sessions;
let changingSettings = false;
let quitting = false, released = false;
const devUrl = process.env.COCO_DEV_URL;

function emit(event) {
  if (event.type === 'workspaces' || (event.type === 'task' && ['开始', '完成'].includes(event.event?.title))) sessions?.schedule();
  if (win && !win.isDestroyed()) win.webContents.send('coco:event', event);
}
function report(message) { emit({ type: 'notice', message, error: true }); }
function resetSessions(items) {
  if (!items.length) return;
  for (const item of items) {
    item.reset();
    sessions.drafts.delete(item.agent.id);
  }
  emit({ type: 'sessions-cleared', agentIds: items.map(item => item.agent.id) });
  sessions.schedule();
}
function assertReady() {
  if (changingSettings || quitting) throw new Error('正在保存设置或退出，请稍后再试。');
}
async function discardHistory(work) {
  const ids = new Set(history.summaries().map(t => t.id));
  await work();
  for (const t of history.summaries()) ids.delete(t.id);
  forgetHistory(ids);
}
function forgetHistory(ids) {
  if (ids.size) {
    for (const item of engines()) item.forget(ids);
    emit({ type: 'history-removed', ids: [...ids] });
    sessions.schedule();
  }
}
async function changeSettings(work) {
  assertReady();
  if (engines().some(item => item.active() || item.runningPromise || item.agent.queue.length)) throw new Error('请在所有任务和队列结束后再修改设置。');
  changingSettings = true;
  try {
    const before = new Map(engines().map(item => [item, item.scopeFor()]));
    const settings = await work();
    for (const item of engines()) {
      if (item.agent.profileId && !settings.profiles.some(p => p.id === item.agent.profileId)) item.agent.profileId = '';
    }
    resetSessions(engines().filter(item => before.has(item) && before.get(item) !== item.scopeFor()));
    sessions.enabled = settings.restoreSession;
    await discardHistory(() => history.prune(settings.historyDays));
    await sessions.flush().catch(() => report('无法更新会话文件。'));
    emit({ type: 'settings', settings });
    manager.publish();
    return settings;
  } finally { changingSettings = false; }
}
function thumb(dataUrl) {
  const image = nativeImage.createFromDataURL(dataUrl);
  const small = image.getSize().width > 480 ? image.resize({ width: 480, quality: 'good' }) : image;
  return `data:image/jpeg;base64,${small.toJPEG(70).toString('base64')}`;
}
function engines() { return [...(manager?.workspaces.values() || [])].flatMap(ws => [...ws.agents.values()].map(agent => agent.engine)); }
function engine(wsId, agentId) { return manager.agent(wsId, agentId).engine; }
function trusted(event) { return win && event.sender === win.webContents && event.senderFrame === win.webContents.mainFrame; }

function handle(channel, handler) {
  ipcMain.handle(channel, async (event, ...args) => {
    if (!trusted(event)) throw new Error('无效的客户端请求。');
    try { return { ok: true, data: await handler(...args) }; }
    catch (error) { return { ok: false, error: error.message || '操作失败。' }; }
  });
}

async function bootstrap() {
  const userData = app.getPath('userData');
  config = new ConfigStore(userData, safeStorage);
  history = new HistoryStore(userData);
  history.onEvict = forgetHistory;
  const folders = new FolderStore(userData);
  await config.load();
  await history.load();
  await history.prune(config.public().historyDays);
  sessions = new SessionStore(userData, safeStorage, report);
  const snapshot = await sessions.load(config.public().restoreSession);
  await folders.load();

  win = new BrowserWindow({
    width: 1480, height: 940, minWidth: 1040, minHeight: 640,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#161514' : '#f2f0ec', frame: false, show: false,
    icon: path.join(__dirname, '..', 'build', 'icon.png'),
    title: 'coco',
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true, devTools: !app.isPackaged },
  });
  manager = new WorkspaceManager({
    win, emit, folders,
    createEngine: (ws, agent) => {
      if (agent.profileId && !config.public().profiles.some(p => p.id === agent.profileId)) agent.profileId = '';
      agent.engine = new AgentEngine({
        config, history, tools: new WorkspaceTools(manager, ws.id, agent), workspace: ws, agent, thumb,
        emit: event => emit({ ...event, wsId: ws.id, agentId: agent.id }),
      });
      agent.scheduler = connectQueue(agent, () => manager.publish(), report);
      return agent.engine;
    },
  });
  if (!await sessions.restore(snapshot, manager, history)) manager.createWorkspace();
  sessions.manager = manager;
  const retention = setInterval(() => discardHistory(() => history.prune(config.public().historyDays))
    .catch(() => report('历史记录到期清理失败。')), 86400000);
  retention.unref();

  handle('app:bootstrap', () => ({
    drafts: Object.fromEntries(sessions.drafts),
    settings: config.public(), version: app.getVersion(), workspaces: manager.state(), activeId: manager.activeId,
    sessions: Object.fromEntries([...manager.workspaces.values()].flatMap(ws => [...ws.agents.values()].map(agent => [agent.id, structuredClone(agent.engine.tasks)]))),
  }));
  handle('settings:get', id => config.public(id));
  handle('settings:save', input => changeSettings(() => config.save(input)));
  handle('settings:remove', id => changeSettings(() => config.removeProfile(id)));
  handle('settings:test', async (input, vision = false) => {
    const settings = config.resolveTest(input);
    if (vision && (settings.observationMode === 'text' || config.public().observationMode === 'text'))
      throw new Error('纯文字模式不发送图片，请先保存其他观察方式。');
    const started = Date.now();
    const content = [{ type: 'input_text', text: vision ? 'Describe this app icon in one short Chinese sentence. This is a connection test.' : 'Reply with OK. This is an API connection test.' }];
    // The settings panel can contain a revealed key. Use bundled art for the test.
    if (vision) {
      const image = nativeImage.createFromPath(path.join(__dirname, '..', 'build', 'icon.png'));
      content.push({ type: 'input_image', image_url: image.toDataURL(), detail: 'low' });
    }
    const result = await requestResponse(settings, [{ role: 'user', content }]);
    const message = responseText(result);
    if (!message) throw new Error('模型未返回测试文本。');
    return { message, latency: Date.now() - started, vision };
  });
  handle('history:list', () => history.summaries());
  handle('history:get', id => history.read(String(id)));
  handle('history:delete', id => discardHistory(() => history.remove(String(id))));
  handle('history:clear', () => discardHistory(() => history.clear()));
  handle('history:export', async id => {
    const result = await dialog.showSaveDialog(win, {
      title: '导出任务记录', defaultPath: 'coco-' + (id ? 'task' : 'history') + '.json',
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    if (result.canceled || !result.filePath) return null;
    const rows = id ? [await history.read(String(id))] : await Promise.all(history.summaries().map(t => history.read(t.id)));
    if (id && !rows[0]) throw new Error('任务记录不存在。');
    await fs.writeFile(result.filePath, JSON.stringify(rows.filter(Boolean), null, 2), 'utf8');
    return result.filePath;
  });

  handle('workspace:create', () => { const ws = manager.createWorkspace(); manager.publish(); return ws.id; });
  handle('workspace:close', id => manager.closeWorkspace(id));
  handle('workspace:rename', (id, name) => manager.renameWorkspace(id, name));
  handle('workspace:activate', id => { manager.activate(id); sessions.schedule(); });
  ipcMain.on('tiles:layout', (event, wsId, rects) => { if (trusted(event)) manager.setRects(wsId, rects); });
  handle('tile:add', (wsId, hint) => manager.addTile(wsId, hint || {}).id);
  handle('tile:open', async (wsId, tileId, target) => { await manager.openTile(wsId, tileId, target); });
  handle('tile:close', (wsId, tileId) => manager.closeTile(wsId, tileId));
  handle('tile:nav', (wsId, tileId, action, url) => manager.navigate(wsId, tileId, action, url));
  handle('tile:focus', (wsId, tileId) => manager.focusTile(wsId, tileId));
  handle('folder:choose', async wsId => {
    const ws = manager.get(wsId);
    const result = await dialog.showOpenDialog(win, { title: `选择「${ws.name}」的工作区文件夹`, defaultPath: ws.folder?.root, properties: ['openDirectory'] });
    if (result.canceled) return null;
    const previous = ws.folder?.root;
    const root = await manager.setFolder(wsId, result.filePaths[0]);
    if (previous !== root) resetSessions([...ws.agents.values()].map(agent => agent.engine));
    return root;
  });
  handle('folder:clear', async wsId => {
    await manager.clearFolder(wsId);
    resetSessions([...manager.get(wsId).agents.values()].map(agent => agent.engine));
  });
  handle('folder:files', (wsId, query) => manager.folderFiles(wsId, query));
  handle('folder:reveal', async wsId => {
    const folder = manager.folderOf(wsId);
    if (!folder) throw new Error('这个工作区没有绑定文件夹。');
    const error = await shell.openPath(folder.root);
    if (error) throw new Error(error);
  });
  handle('apps:list', async refresh => (await manager.apps(Boolean(refresh))).apps);
  handle('windows:list', () => manager.desktopWindows());

  handle('agent:add', (wsId, hint) => manager.addAgent(wsId, hint || {}));
  handle('agent:close', (wsId, agentId) => manager.closeAgent(wsId, agentId));
  handle('agent:configure', (wsId, agentId, input) => {
    assertReady();
    const item = engine(wsId, agentId);
    const { tileLabel, profileId } = item.agent;
    if (input?.profileId) config.public(input.profileId);
    if (item.runningPromise) throw new Error('请等任务结束。');
    manager.configureAgent(wsId, agentId, input);
    if (item.agent.tileLabel !== tileLabel || item.agent.profileId !== profileId) resetSessions([item]);
  });
  handle('agent:draft', (agentId, text) => {
    const item = engines().find(e => e.agent.id === agentId);
    if (item && !item.agent.closing && !item.workspace.closing && (!text || item.task?.status !== 'waiting_input')) sessions.draft(agentId, text);
  });
  handle('agent:enqueue', (wsId, agentId, prompt) => {
    assertReady();
    if (manager.get(wsId).changingFolder) throw new Error('请等文件夹切换完成。');
    manager.agent(wsId, agentId).scheduler.enqueue(prompt);
  });
  handle('agent:cancel-queued', (wsId, agentId, id) => manager.agent(wsId, agentId).scheduler.cancel(id));
  handle('agent:send', (wsId, text, agentId) => {
    assertReady();
    if (manager.get(wsId).changingFolder) throw new Error('请等文件夹切换完成。');
    return engine(wsId, agentId).send(text);
  });
  handle('agent:pause', (wsId, agentId) => engine(wsId, agentId).pause());
  handle('agent:resume', (wsId, agentId) => engine(wsId, agentId).resume());
  handle('agent:stop', (wsId, agentId) => {
    const task = engine(wsId, agentId).stop();
    manager.publish();
    return task;
  });
  handle('agent:answer', (wsId, text, agentId) => engine(wsId, agentId).answer(text));
  handle('agent:reset', (wsId, agentId) => {
    const agent = manager.agent(wsId, agentId);
    agent.engine.reset();
    sessions.draft(agent.id, '');
    emit({ type: 'agent-reset', wsId, agentId: agent.id });
  });
  handle('window:action', action => {
    if (action === 'minimize') win.minimize();
    else if (action === 'maximize') win.isMaximized() ? win.unmaximize() : win.maximize();
    else if (action === 'close') win.close();
    else throw new Error('未知的窗口操作。');
  });

  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', event => event.preventDefault());
  win.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  win.once('ready-to-show', () => win.show());
  // Embedded apps are owned by this window; hand them back to the desktop before it is destroyed.
  win.on('close', event => {
    if (released) return;
    event.preventDefault();
    if (quitting) return;
    quitting = true;
    clearInterval(retention);
    for (const item of engines()) item.stop();
    Promise.race([Promise.allSettled(engines().map(item => item.runningPromise)), new Promise(resolve => setTimeout(resolve, 3000))])
      .then(async () => {
        await Promise.allSettled([history.flush(), sessions.flush()]);
        await manager.dispose();
      })
      .finally(() => { released = true; win.close(); });
  });
  win.on('closed', () => { win = null; });
  if (devUrl) {
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(devUrl)) throw new Error('开发地址必须为本机服务。');
    await win.loadURL(devUrl);
  } else await win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
  app.whenReady().then(bootstrap).catch(error => { dialog.showErrorBox('coco 无法启动', error.message); app.exit(1); });
  app.on('window-all-closed', () => app.quit());
  app.on('will-quit', () => require('./ocr.cjs').shutdown());
}

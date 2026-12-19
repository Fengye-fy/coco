const ocr = require('./ocr.cjs');
const string = description => ({ type: 'string', description });
const number = description => ({ type: 'number', description });
const boolean = description => ({ type: 'boolean', description });
const action = values => ({ type: 'string', enum: values });
const schema = (name, description, properties, required = ['action']) => ({
  type: 'function', name, description,
  parameters: { type: 'object', properties, required, additionalProperties: false }, strict: false,
});
const tile = string('Tile label, e.g. "A"');
const observation = { ...action(['text', 'ocr', 'image']), description: 'Default text: web DOM or local app OCR. ocr: local screenshot OCR even on web. image: send pixels for visual details.' };
function checkMode(mode) {
  if (mode !== undefined && !observation.enum.includes(mode)) throw new Error('请选择 text、ocr 或 image。');
}
const waitAfter = number('Optional local delay in seconds before observing the result (0.3–15). Use 3–8 for slow loading. No intermediate screenshots or model calls during the delay.');

const TOOL_SCHEMAS = [
  schema('tiles', 'Manage the tiles of YOUR workspace: embedded web pages, desktop apps and Android (WSA) apps, labelled A, B, C… Nothing outside these tiles is reachable.', {
    action: action(['list', 'apps', 'open_web', 'open_app', 'close']),
    url: string('open_web: an URL or plain search words'),
    app: string('open_app: app name as listed by apps'),
    android: boolean('open_app: true for the Android (WSA) app, false for the desktop app'),
    query: string('apps: filter by name'),
    tile,
  }),
  schema('look', 'Observe one tile or an overview of four. Prefer text for reading and controls. A region uses OCR unless image is requested. Coordinates always refer to the FULL tile 0–1000.', {
    tile, mode: observation, page: { type: 'integer', minimum: 1, maximum: 3 },
    region: { type: 'object', properties: { x: number('left'), y: number('top'), width: number('width'), height: number('height') },
      required: ['x', 'y', 'width', 'height'], additionalProperties: false, description: 'Optional crop for a named tile, normalized 0–1000.' },
  }, []),
  schema('act', 'Operate a tile with mouse and keyboard like a person. x/y are 0–1000 relative to the tile screenshot ((0,0) top-left, (1000,1000) bottom-right). Waits locally after acting (normally 2 seconds for clicks/keys) and returns the observation you choose.', {
    tile, action: action(['click', 'double_click', 'right_click', 'move', 'drag', 'scroll', 'type', 'key', 'wait']),
    x: number('0–1000'), y: number('0–1000'), to_x: number('drag end 0–1000'), to_y: number('drag end 0–1000'),
    text: string('type: text to enter into the focused field'), key: string('key: key or chord, e.g. ENTER, TAB, ESC, CTRL+A, CTRL+C'),
    amount: number('scroll: wheel notches, positive scrolls down, negative up (default 3)'), seconds: number('wait: 0.5–10'),
    wait_after: waitAfter, observe: observation,
  }, ['tile', 'action']),
  schema('web', 'Extra controls for web tiles: navigate, history, read the page text with numbered elements, then click_element or fill by number. Use read for longer pages.', {
    tile, action: action(['navigate', 'back', 'forward', 'reload', 'read', 'click_element', 'fill']),
    url: string('navigate: URL or search words'), element: number('click_element/fill: element number from read'), text: string('fill: text'),
    wait_after: waitAfter, observe: observation,
  }, ['tile', 'action']),
];

// Offered only while the workspace has a folder bound to it.
const FOLDER_SCHEMA = schema('folder', 'The workspace folder the user bound to this workspace: material for the task. Paths are relative to its root ("." is the root); nothing outside it is reachable. Existing files are read-only; you may create new files and edit the ones you created.', {
  action: action(['list', 'find', 'read', 'open', 'write']),
  path: string('list/read/open/write: relative path, e.g. "notes/todo.md"'),
  query: string('find: part of a file name or path'),
  offset: number('read: character offset to continue a long file (use "next" from the previous read)'),
  mode: action(['auto', 'web', 'app']),
  content: string('write: UTF-8 text of the new file'),
});

const short = (text, size = 28) => { const value = String(text ?? ''); return value.length > size ? `${value.slice(0, size)}…` : value; };
const ACT_NAMES = { click: '点击', double_click: '双击', right_click: '右键', move: '移动到', drag: '拖动', scroll: '滚动', type: '输入', key: '按键', wait: '等待' };
const WEB_NAMES = { navigate: '前往', back: '后退', forward: '前进', reload: '刷新', read: '读取页面', click_element: '点击元素', fill: '填写元素' };
const FOLDER_NAMES = { list: '列出文件夹', find: '查找文件', read: '读取文件', open: '打开文件', write: '新建文件' };

function describe(name, args) {
  if (name === 'tiles') return { list: '查看拼贴', apps: '查找应用', open_web: '打开网页', open_app: `打开${args.android ? '安卓' : ''}应用 · ${short(args.app)}`, close: `关闭拼贴 ${args.tile}` }[args.action] || '拼贴';
  if (name === 'look') return (args.mode === 'image' ? '查看图片' : args.mode === 'ocr' || args.region ? '本地 OCR' : '提取文字') + ' · ' + (args.tile || '拼贴总览');
  if (name === 'act') {
    const verb = ACT_NAMES[args.action] || args.action;
    if (args.action === 'type') return `${args.tile} · ${verb}（${args.text?.length ?? 0} 字）`;
    if (args.action === 'key') return `${args.tile} · ${verb} ${args.key}`;
    if (args.action === 'wait') return `等待 ${args.seconds || 1} 秒`;
    if (args.action === 'scroll') return `${args.tile} · ${verb} ${Number(args.amount) < 0 ? '向上' : '向下'}`;
    return `${args.tile} · ${verb}${Number.isFinite(args.x) ? ` (${Math.round(args.x)}, ${Math.round(args.y)})` : ''}`;
  }
  if (name === 'web') return `${args.tile} · ${WEB_NAMES[args.action] || args.action}${Number.isFinite(args.element) ? ` #${args.element}` : ''}`;
  if (name === 'folder') return `${FOLDER_NAMES[args.action] || '文件夹'}${args.action === 'find' ? ` · ${short(args.query)}` : args.path ? ` · ${short(args.path, 36)}` : ''}`;
  if (name === 'request_user_input') return '向你提问';
  return name;
}

function wait(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('任务已停止。'));
    const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, ms);
    const abort = () => { clearTimeout(timer); reject(new Error('任务已停止。')); };
    signal?.addEventListener('abort', abort, { once: true });
  });
}

function afterDelay(args, fallback) {
  if (args.wait_after === undefined) return fallback;
  const seconds = Number(args.wait_after);
  if (!Number.isFinite(seconds) || seconds < 0.3 || seconds > 15) throw new Error('截图等待时间必须在 0.3–15 秒之间。');
  return seconds * 1000;
}

// The agent's only window onto the computer: every call goes through the workspace it belongs to.
class WorkspaceTools {
  constructor(manager, workspaceId, agent = {}) {
    this.manager = manager;
    this.workspaceId = workspaceId;
    this.agent = agent;
    this.smartWait = true;
    this.views = new Map();
    this.epoch = 0;
  }
  invalidate() { this.views.clear(); this.epoch++; }
  describeTiles() {
    return this.manager.describe(this.workspaceId).filter(t => !this.agent.tileLabel || t.tile === this.agent.tileLabel);
  }
  checkTarget(label) {
    if (this.agent.tileLabel && this.agent.tileLabel !== label) throw new Error('此分身只能操作拼贴 ' + this.agent.tileLabel + '。');
  }
  lock(label, signal, fn) {
    const epoch = this.epoch;
    const run = () => {
      if (signal?.aborted || epoch !== this.epoch) throw new Error('操作已取消。');
      this.checkTarget(label);
      return fn();
    };
    return this.manager.withTileLock ? this.manager.withTileLock(this.workspaceId, label, signal, run) : run();
  }
  folder() { return this.manager.folderOf?.(this.workspaceId) || null; }
  schemas() { return this.folder() ? [...TOOL_SCHEMAS, FOLDER_SCHEMA] : TOOL_SCHEMAS; }
  describe(name, args) { return describe(name, args); }
  async summary(signal) {
    const tiles = this.describeTiles();
    const lines = (this.agent.tileLabel ? 'Your only assigned tile is ' + this.agent.tileLabel + '.\n' : '') + (tiles.length ? tiles.map(t => `${t.tile}: ${t.kind}${t.kind === 'empty' ? '' : ` "${t.title}"`}${t.url ? ` ${t.url}` : ''}${t.status === 'ready' || t.status === 'idle' ? '' : ` (${t.status})`}`).join('\n') : '(no tiles)');
    const folder = this.folder();
    if (!folder) return lines;
    const files = await folder.summary(40, signal).catch(error => `unavailable: ${error.message}`);
    return `${lines}\n\n[Workspace folder]\n${files}`;
  }
  // Caller holds the tile lock through capture, recognition and revision checks.
  async observe(tile, mode = 'text', signal, region, overview = false) {
    const id = this.workspaceId, m = this.manager, epoch = this.epoch;
    const previous = this.views.get(tile);
    if (!region) this.views.delete(tile);
    const info = this.describeTiles().find(t => t.tile === tile);
    if (!info) throw new Error('找不到目标拼贴。');
    const valid = revision => {
      if (signal?.aborted || epoch !== this.epoch || revision !== m.revision?.(id, tile))
        throw new Error('观察已取消或拼贴已变化，请重新观察。');
    };
    const limit = overview ? 650 : 2000;
    const revision = m.revision?.(id, tile);
    if (mode === 'text' && !region && info.kind === 'web') {
      const page = await m.web(id, tile, { action: 'read', visibleOnly: true }, signal);
      valid(revision);
      const named = new Set();
      let labels = '', truncated = false;
      for (const control of page.controls) {
        const row = '#' + control.element + ' ' + (control.type || control.tag) + ' ' + control.text;
        if (labels.length + row.length > limit / 2) { truncated = true; break; }
        if (control.text) named.add(control.text);
        labels += (labels ? '\n' : '') + row;
      }
      const body = page.text.trim().replace(/[ \t]+/g, ' ').split('\n').filter(row => !named.has(row)).join('\n');
      const content = body.slice(0, limit - labels.length);
      if (!labels && !content) return { text: tile + ' has no readable DOM. Try mode ocr or image.', isError: true };
      this.views.set(tile, { revision, read: true, full: previous?.revision === revision && previous?.full });
      const more = truncated || content.length < body.length;
      return { text: tile + ' DOM ' + short(page.title, 80) + '\n' + [labels, content].filter(Boolean).join('\n') + (more ? '\n[Truncated. Use web.read for more.]' : ''), source: 'dom', observedTiles: [tile] };
    }
    const image = mode === 'image';
    const shot = await m.capture(id, tile, image ? (overview ? 900 : 1400) : 2200, signal, region);
    valid(revision);
    const crop = region ? ' crop ' + JSON.stringify(region) + ' (use full-tile coordinates)' : '';
    const title = tile + ' (' + shot.tile.kind + ') "' + short(shot.tile.title, 80) + '"';
    let result;
    if (image) {
      result = { text: 'Screenshot of ' + title + ' ' + shot.width + '×' + shot.height + crop + '.',
        images: [{ tile, dataUrl: shot.dataUrl, detail: overview ? 'low' : 'high' }] };
    } else {
      const rows = await ocr.recognize(shot, signal, region);
      valid(revision);
      if (!rows.length) return { text: tile + ' OCR found no readable text. Try mode image.', isError: true };
      const body = rows.join('\n');
      result = { text: title + crop + ' OCR (x,y line centers; ? uncertain):\n' + short(body, limit)
          + (body.length > limit ? '\n[Use a region for detail.]' : ''), source: 'ocr', observedTiles: region ? [] : [tile] };
    }
    if (!region) this.views.set(tile, { revision, full: true });
    return result;
  }
  async look(args, signal) {
    const { tile, region, mode } = args;
    checkMode(mode);
    if (region !== undefined) {
      if (!tile || !region || ![region.x, region.y, region.width, region.height].every(Number.isFinite)
        || region.x < 0 || region.y < 0 || region.width < 1 || region.height < 1
        || region.x + region.width > 1000 || region.y + region.height > 1000) throw new Error('请指定拼贴，并将截图区域限制在 0–1000 内。');
    }
    if (tile) return this.lock(tile, signal, () => this.observe(tile, mode, signal, region));
    const lines = [], images = [], observedTiles = [], all = this.describeTiles();
    const page = args.page ?? 1, pages = Math.max(1, Math.ceil(all.length / 4));
    if (!Number.isInteger(page) || page < 1 || page > pages) throw new Error('总览页码应在 1–' + pages + ' 之间。');
    for (const t of all.slice((page - 1) * 4, page * 4)) {
      if (signal?.aborted) throw new Error('任务已停止。');
      if (t.kind === 'empty' || t.status === 'launching') { this.views.delete(t.tile); lines.push(t.tile + ': ' + t.status); continue; }
      try {
        const result = await this.lock(t.tile, signal, () => this.observe(t.tile, mode, signal, undefined, true));
        lines.push(result.text + (result.images ? ' → image ' + (images.length + 1) : ''));
        images.push(...(result.images || []));
        observedTiles.push(...(result.observedTiles || []));
      } catch (error) {
        if (signal?.aborted) throw error;
        lines.push(t.tile + ': ' + error.message);
      }
    }
    const next = page < pages ? ' Call look with page ' + (page + 1) + ' for more tiles.' : '';
    return { text: lines.length ? 'Overview ' + page + '/' + pages + ':\n' + lines.join('\n') + next : 'There are no tiles. Open one first.',
      images, observedTiles, isError: !images.length && !observedTiles.length };
  }
  async operate(name, args, signal) {
    const { action, tile } = args;
    if (!tile) throw new Error('请指定拼贴。');
    const m = this.manager, id = this.workspaceId;
    const isWeb = name === 'web';
    checkMode(args.observe);
    const delay = afterDelay(args, (isWeb ? action !== 'fill' : ['click', 'double_click', 'right_click', 'key'].includes(action)) ? 2000 : 800);
    if (!isWeb && action === 'wait') {
      await wait(Math.max(0.5, Math.min(10, Number(args.seconds) || 1)) * 1000, signal);
      return this.look({ tile, mode: args.observe }, signal);
    }
    return this.lock(tile, signal, async () => {
      const epoch = this.epoch;
      const revision = m.revision?.(id, tile);
      const seen = this.views.get(tile);
      const elementAction = isWeb && ['fill', 'click_element'].includes(action);
      const needsPosition = !['key', 'type'].includes(action) && !(action === 'scroll' && args.x == null && args.y == null);
      if (m.revision && (!isWeb || elementAction) &&
        (!seen || seen.revision !== revision || (elementAction ? !seen.read : needsPosition && !seen.full))) {
        throw new Error('拼贴画面尚未确认或已变化，请先对 ' + tile + ' 使用 ' + (elementAction ? 'web.read' : 'look(mode=ocr 或 image)') + '。');
      }
      if (isWeb && action === 'read') {
        const result = await m.web(id, tile, args, signal);
        if (signal?.aborted || epoch !== this.epoch || revision !== m.revision?.(id, tile)) throw new Error('网页已变化，请重新读取。');
        if (!result.text?.trim() && !result.controls?.length) return { text: 'Empty page. Try look with mode ocr or image.', isError: true };
        this.views.set(tile, { revision, read: true, full: seen?.revision === revision && seen?.full });
        return { text: JSON.stringify(result), source: 'dom', observedTiles: [tile] };
      }
      this.views.delete(tile);
      const outcome = isWeb ? JSON.stringify(await m.web(id, tile, args, signal))
        : (await m.input(id, tile, args, signal), 'Dispatched ' + action + ' on ' + tile + '. Verify its effect.');
      try {
        if (this.smartWait && args.wait_after === undefined && m.waitStable) await m.waitStable(id, tile, delay, signal);
        else await wait(delay, signal);
        if (epoch !== this.epoch) throw new Error('操作已暂停，请重新观察。');
        const result = await this.observe(tile, args.observe, signal);
        return { ...result, text: outcome + ' ' + result.text + (result.isError ? ' Do not repeat input blindly.' : '') };
      } catch (error) {
        if (signal?.aborted) throw error;
        return { isError: true, text: outcome + ' Observation unavailable: ' + error.message + '. Observe before retrying; do not repeat blindly.' };
      }
    });
  }
  async execute(name, args, signal) {
    if (signal?.aborted) throw new Error('任务已停止。');
    const m = this.manager, id = this.workspaceId;
    if (args.tile) {
      args = { ...args, tile: String(args.tile).trim().toUpperCase() };
      this.checkTarget(args.tile);
    }
    switch (name) {
      case 'tiles': {
        if (args.action === 'list') return { text: JSON.stringify(this.describeTiles()) };
        if (args.action === 'apps') {
          const query = String(args.query || '').trim().toLowerCase();
          const apps = (await m.apps()).apps.filter(item => !query || item.name.toLowerCase().includes(query));
          return { text: JSON.stringify({ count: apps.length, apps: apps.slice(0, 80).map(item => item.android ? `${item.name} [Android]` : item.name) }) };
        }
        if (args.action === 'open_web') { const t = await m.agentOpenWeb(id, args.url, signal, this.agent.tileLabel); return { text: `Opened web tile ${t.label}: ${t.url}. Use look to see it.` }; }
        if (args.action === 'open_app') { const t = await m.agentOpenApp(id, args.app, args.android, signal, this.agent.tileLabel); return { text: `Opened ${t.kind} tile ${t.label}: "${t.title}". Use look to see it.` }; }
        if (args.action === 'close') { await m.agentClose(id, args.tile, signal, this.agent.id); return { text: `Closed tile ${args.tile}.` }; }
        throw new Error('未知的拼贴操作。');
      }
      case 'look': return this.look(args, signal);
      case 'act': case 'web': return this.operate(name, args, signal);
      case 'folder': {
        const folder = this.folder();
        if (!folder) throw new Error('这个工作区没有绑定文件夹。');
        if (args.action === 'list') return { text: JSON.stringify(await folder.list(args.path || '.', signal)) };
        if (args.action === 'find') { const found = await folder.find(args.query, 200, signal); return { text: JSON.stringify({ count: found.length, files: found.map(file => file.path) }) }; }
        if (args.action === 'read') return { text: JSON.stringify(await folder.read(args.path, args.offset, signal)) };
        if (args.action === 'write') { const written = await folder.write(args.path, args.content, signal, this.agent.id); return { text: `${written.created ? 'Created' : 'Updated'} ${written.path} (${written.bytes} bytes).` }; }
        if (args.action === 'open') { const t = await m.agentOpenFile(id, args.path, args.mode, signal, this.agent.tileLabel); return { text: `Opened ${args.path} in ${t.kind} tile ${t.label}. Use look to see it.` }; }
        throw new Error('未知的文件夹操作。');
      }
      default: throw new Error(`工具不可用：${name}`);
    }
  }
}

module.exports = { WorkspaceTools, TOOL_SCHEMAS, describe, wait, observation, checkMode };

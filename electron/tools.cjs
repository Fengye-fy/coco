const ocr = require('./ocr.cjs');
const { LocalExecutor, ACTIONS, labels } = require('./automation/executor.cjs');
const { safeUrl, safeLabel, formatSnapshot } = require('./automation/observe.cjs');
const string = description => ({ type: 'string', ...(description && { description }) });
const number = description => ({ type: 'number', ...(description && { description }) });
const action = values => ({ type: 'string', enum: values });
const schema = (name, description, properties, required = ['action']) => ({
  type: 'function', name, description,
  parameters: { type: 'object', properties, required, additionalProperties: false }, strict: false,
});
const tile = string('A,B,…');
const element = { type: 'integer', minimum: 0 };
const observation = action(['text', 'ocr', 'image']);
function checkMode(mode, policy) {
  if (mode !== undefined && !observation.enum.includes(mode)) throw new Error('请选择 text、ocr 或 image。');
  if (policy === 'text' && mode && mode !== 'text') throw new Error('纯文字模式禁止截图、OCR 和图片。');
}
const waitAfter = number('0.3–15s');
const TOOL_SCHEMAS = [
  schema('tiles', 'Open URL/search or named app in an empty tile. apps lists names.', {
    action: action(['list', 'apps', 'open_web', 'open_app', 'close']), tile,
    url: string(), app: string(), android: { type: 'boolean' }, query: string(),
  }),
  schema('look', 'Inspect a tile or four per page. Region uses local OCR unless image.', {
    tile, mode: observation, page: { type: 'integer', minimum: 1, maximum: 3 },
    region: { type: 'object', properties: { x: number(), y: number(), width: number(), height: number() },
      required: ['x', 'y', 'width', 'height'], additionalProperties: false },
  }, []),
  schema('ui', 'Prefer numbered controls. find/extract/wait_until match query. search uses text. fill_form/batch take fields, verify locally, never submit. select by exact option label.', {
    tile, action: action(ACTIONS), element, query: string(), text: string(),
    limit: { type: 'integer' }, offset: { type: 'integer' }, seconds: number('1–120'), amount: number(),
    fields: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'object',
      properties: { element, text: string(), action: action(['fill', 'select']) }, required: ['element', 'text'], additionalProperties: false } },
  }, ['tile', 'action']),
  schema('act', 'Mouse or keyboard fallback. Scroll amount positive down. key e.g. CTRL+A.', {
    tile, action: action(['click', 'double_click', 'right_click', 'move', 'drag', 'scroll', 'type', 'key', 'wait']),
    x: number(), y: number(), to_x: number(), to_y: number(), text: string(), key: string(),
    amount: number(), seconds: number('0.5–10'), wait_after: waitAfter, observe: observation,
  }, ['tile', 'action']),
  schema('web', 'Web navigation and extended DOM read. Use element numbers.', {
    tile, action: action(['navigate', 'back', 'forward', 'reload', 'read', 'click_element', 'fill']),
    url: string(), element, text: string(), wait_after: waitAfter, observe: observation,
  }, ['tile', 'action']),
];

const FOLDER_SCHEMA = schema('folder', 'Bound folder only. Relative paths. Write new or agent-created files only.', {
  action: action(['list', 'find', 'read', 'open', 'write']),
  path: string(), query: string(), offset: number('next from read'), mode: action(['auto', 'web', 'app']), content: string(),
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
  if (name === 'ui') return args.tile + ' · ' + (labels[args.action] || '操作控件') + (Array.isArray(args.fields) ? '（' + args.fields.length + ' 项）' : '');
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
    this.policy = 'smart';
    this.views = new Map();
    this.epoch = 0;
  }
  invalidate() { this.views.clear(); this.epoch++; }
  describeTiles() {
    return this.manager.describe(this.workspaceId).filter(t => !this.agent.tileLabel || t.tile === this.agent.tileLabel)
      .map(t => ({ ...t, title: safeLabel(t.title), error: safeLabel(t.error) }));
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
  schemas() {
    const all = this.folder() ? [...TOOL_SCHEMAS, FOLDER_SCHEMA] : TOOL_SCHEMAS;
    if (this.policy !== 'text') return all;
    return all.map(tool => {
      if (!['look', 'act', 'web'].includes(tool.name)) return tool;
      const copy = structuredClone(tool);
      delete copy.parameters.properties.observe;
      if (tool.name === 'act') {
        for (const key of ['x', 'y', 'to_x', 'to_y']) delete copy.parameters.properties[key];
        copy.parameters.properties.action = action(['key', 'type', 'scroll', 'wait']);
        copy.description = 'Keyboard and scrolling fallback for a known focused target.';
      }
      if (tool.name === 'look') {
        delete copy.parameters.properties.region;
        delete copy.parameters.properties.mode;
        copy.description = 'Read controls and text in one tile or four per page.';
      }
      return copy;
    });
  }
  count(key, amount = 1) {
    if (this.usage) this.usage[key] = (this.usage[key] || 0) + amount;
  }
  historyHint(name, args, result) {
    if (result.isError || result.unverified || result.receipt || !['look', 'wait', 'act', 'web', 'ui'].includes(name)) return;
    // Keep requested data (tables, lists, targeted text) and local verification
    // receipts. Full screen text is useful once, then only live IDs are needed.
    if (name === 'ui' && !['read', 'click', 'toggle', 'expand', 'collapse', 'scroll', 'search'].includes(args.action)) return;
    const tile = String(args.tile || '').toUpperCase();
    const controls = this.views.get(tile)?.controls;
    const summary = controls && [...controls.values()].map(c => '#' + c.element + ' ' +
      (c.role || c.type || c.tag) + ' ' + short(c.text, 32)).join('\n');
    const receipt = [tile || 'Overview', args.action || name, result.source || 'view',
      result.text.includes(' unchanged') ? 'unchanged' : 'observed'].join(' ');
    return { tile, receipt, controls: summary ? short(summary, 540) : '' };
  }
  describe(name, args) { return describe(name, args); }
  async summary(signal, prompt) {
    const tiles = this.describeTiles();
    const lines = (this.agent.tileLabel ? 'Your only assigned tile is ' + this.agent.tileLabel + '.\n' : '') +
      (tiles.length ? tiles.map(t => t.tile + ': ' + t.kind + (t.kind === 'empty' ? '' : ' "' + short(t.title, 80) + '"') +
        (t.url ? ' ' + safeUrl(t.url) : '') + (['ready', 'idle'].includes(t.status) ? '' : ' (' + t.status + ')')).join('\n') : '(no tiles)');
    const folder = this.folder();
    if (!folder) return lines;
    if (prompt !== undefined && !/文件|目录|资料|附件|folder|files?|\.[a-z0-9]{2,6}\b/i.test(prompt))
      return lines + '\n[Workspace folder available via folder.list]';
    const files = await folder.summary(6, signal).catch(error => 'unavailable: ' + error.message);
    return lines + '\n\n[Workspace folder]\n' + short(files, 350);
  }
  valid(tile, revision, signal, epoch) {
    if (signal?.aborted || epoch !== this.epoch || revision !== this.manager.revision?.(this.workspaceId, tile))
      throw new Error('观察已取消或拼贴已变化，请重新观察。');
  }
  // No capture in this path. A structured query or a condition wait must never
  // silently turn into a series of screenshots.
  async snapshot(tile, signal, options = {}) {
    const id = this.workspaceId, m = this.manager, epoch = this.epoch;
    const revision = m.revision?.(id, tile);
    const info = this.describeTiles().find(item => item.tile === tile);
    if (!info || info.kind === 'empty') throw new Error('找不到可读取的目标拼贴。');
    let page;
    if (info.kind === 'web') {
      this.count('domReads');
      page = await m.web(id, tile, { action: 'read', ...options }, signal);
      page = { ...page, source: 'dom' };
      if (page.ax) this.count('axNames', page.ax);
    } else if (m.nativeControls) {
      this.count('uiaReads');
      page = await m.nativeControls(id, tile, options, signal, this.androidSerial);
      if (page?.source === 'android') this.count('androidReads');
    }
    this.valid(tile, revision, signal, epoch);
    if (page?.title) page = { ...page, title: safeLabel(page.title) };
    return { page: page && (page.text?.trim() || page.controls?.length || page.notices?.length || page.rows ||
      (options.waiting && page.source === 'dom')) ? page : null, revision };
  }
  remember(tile, page, revision, result, previous) {
    this.views.set(tile, { revision, page, controls: result.controls, scope: result.scope, source: page.source, read: true,
      full: previous?.revision === revision && previous?.full });
  }
  async observe(tile, mode, signal, region, overview = false, before, afterAction) {
    const id = this.workspaceId, m = this.manager, epoch = this.epoch;
    mode ??= this.policy === 'vision' ? 'image' : 'text';
    checkMode(mode, this.policy);
    if (region && this.policy === 'text') throw new Error('纯文字模式禁止区域截图。');
    const previous = before || this.views.get(tile);
    if (!region) this.views.delete(tile);
    const info = this.describeTiles().find(t => t.tile === tile);
    if (!info) throw new Error('找不到目标拼贴。');
    const revision = m.revision?.(id, tile);
    const valid = () => this.valid(tile, revision, signal, epoch);
    const limit = overview ? 650 : 2000;
    if (mode === 'text' && !region) {
      const { page } = await this.snapshot(tile, signal, { visibleOnly: true });
      if (page) {
        const delta = !!before || (!overview && previous?.revision === revision && previous?.scope === 'look');
        const result = formatSnapshot(tile, page, previous, { overview, delta });
        this.remember(tile, page, revision, result, previous);
        return { text: result.text, source: page.source, observedTiles: [tile] };
      }
      if (this.policy === 'text') return { text: tile + ' has no readable controls. Capture disabled.', isError: true };
      if (afterAction) {
        // On a painted surface do not silently take another frame after each
        // keystroke. A verified foreground window can continue receiving keys,
        // but no earlier pixel location can authorize a second pointer action.
        if (info.kind !== 'web' && (before?.full || before?.keyboardOnly) && ['click', 'type', 'key'].includes(afterAction))
          this.views.set(tile, { revision, keyboardOnly: true });
        return { unverified: true, text: 'No structured evidence. No capture. Use look to verify before claiming success.' };
      }
    }
    const image = mode === 'image';
    const shot = await m.capture(id, tile, image ? (overview ? 900 : 1400) : 2200, signal, region, !image);
    this.count('captures');
    valid();
    const crop = region ? ' crop ' + JSON.stringify(region) + ' (use full-tile coordinates)' : '';
    const title = tile + ' (' + shot.tile.kind + ') "' + short(safeLabel(shot.tile.title), 80) + '"';
    let result;
    if (image) {
      result = { text: 'Screenshot of ' + title + ' ' + shot.width + '×' + shot.height + crop + '.',
        images: [{ tile, dataUrl: shot.dataUrl, detail: overview ? 'low' : 'high' }] };
    } else {
      this.count('ocrReads');
      const rows = await ocr.recognize(shot, signal, region);
      valid();
      if (!rows.length) return { text: tile + ' OCR found no readable text. Try mode image.', isError: true };
      const body = rows.join('\n');
      result = { text: title + crop + ' OCR (x,y line centers; ? uncertain):\n' + short(body, limit)
          + (body.length > limit ? '\n[Use a region for detail.]' : ''), source: 'ocr', observedTiles: region ? [] : [tile] };
    }
    if (!region) this.views.set(tile, { revision, full: true, source: image ? 'image' : 'ocr' });
    return result;
  }
  async look(args, signal) {
    const { tile, region, mode } = args;
    checkMode(mode, this.policy);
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
    checkMode(args.observe, this.policy);
    if (!isWeb && this.policy === 'text' && (!['key', 'type', 'scroll', 'wait'].includes(action) || args.x != null || args.y != null))
      throw new Error('纯文字模式不支持坐标操作，请使用控件编号。');
    if (isWeb && !Object.hasOwn(WEB_NAMES, action)) throw new Error('未知的网页操作。');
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
      if (!isWeb && seen?.keyboardOnly && !['type', 'key'].includes(action)) throw new Error('请先重新观察目标拼贴。');
      if (m.revision && (!isWeb || elementAction) &&
        (!seen || seen.revision !== revision || (elementAction ? !seen.read : needsPosition && !seen.full))) {
        throw new Error('拼贴画面尚未确认或已变化，请先对 ' + tile + ' 使用 ' + (elementAction ? 'web.read' : 'look(mode=ocr 或 image)') + '。');
      }
      if (elementAction && seen && (seen.source !== 'dom' || !seen.controls?.has(args.element)))
        throw new Error('请先读取网页控件并使用已返回的编号。');
      if (isWeb && action === 'read') {
        const { page } = await this.snapshot(tile, signal);
        if (!page) return { text: 'Empty page. Use look to check for fallback options.', isError: true };
        const controls = page.controls.slice(0, 150);
        const exposed = controls.map(({ element, role, type, tag, text, states }) => ({ element, role, type, tag, text, states }));
        const entries = new Map(controls.map(row => [row.element, row]));
        this.remember(tile, page, revision, { controls: entries, scope: 'read' }, seen);
        return { text: JSON.stringify({ title: page.title, text: page.text, controls: exposed, notices: page.notices,
          truncated: page.truncated || controls.length < page.controls.length || undefined }), source: 'dom', observedTiles: [tile] };
      }
      this.views.delete(tile);
      let outcome;
      if (isWeb) {
        const result = await m.web(id, tile, args, signal);
        if (result.url) result.url = safeUrl(result.url);
        if (result.title) result.title = safeLabel(result.title);
        outcome = JSON.stringify(result);
      } else {
        await m.input(id, tile, { ...args, requireCurrentFocus: !!seen?.keyboardOnly }, signal);
        outcome = 'Dispatched ' + action + ' on ' + tile + '. Verify its effect.';
      }
      try {
        if (isWeb && action === 'fill' && m.webControl && args.wait_after === undefined &&
            (args.observe === 'text' || (args.observe == null && this.policy !== 'vision'))) {
          const written = m.revision(id, tile);
          await wait(120, signal);
          this.valid(tile, written, signal, epoch);
          const ok = await m.webControl(id, tile, { op: 'verify', method: 'fill', element: args.element, text: args.text }, signal);
          this.valid(tile, written, signal, epoch);
          if (!ok) throw new Error('输入未通过回读核验。');
          this.count('verifiedFields');
          this.views.set(tile, { ...seen, revision: written, full: false });
          return { text: 'Verified #' + args.element + ' locally.', receipt: '已核验 1 个字段', observedTiles: [tile] };
        }
        if (this.smartWait && args.wait_after === undefined && m.waitStable) await m.waitStable(id, tile, delay, signal);
        else await wait(delay, signal);
        if (epoch !== this.epoch) throw new Error('操作已暂停，请重新观察。');
        const result = await this.observe(tile, args.observe, signal, undefined, false, seen, action);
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
        if (args.action === 'list') return { text: JSON.stringify(this.describeTiles().map(t => ({ ...t, url: safeUrl(t.url) || undefined }))) };
        if (args.action === 'apps') {
          const query = String(args.query || '').trim().toLowerCase();
          const apps = (await m.apps()).apps.filter(item => !query || item.name.toLowerCase().includes(query));
          return { text: JSON.stringify({ count: apps.length, apps: apps.slice(0, 80).map(item => item.android ? `${item.name} [Android]` : item.name) }) };
        }
        if (args.action === 'open_web') { const t = await m.agentOpenWeb(id, args.url, signal, this.agent.tileLabel || args.tile); return { text: `Opened web tile ${t.label}: ${safeUrl(t.url)}. Use look to see it.` }; }
        if (args.action === 'open_app') { const t = await m.agentOpenApp(id, args.app, args.android, signal, this.agent.tileLabel || args.tile); return { text: `Opened ${t.kind} tile ${t.label}: "${t.title}". Use look to see it.` }; }
        if (args.action === 'close') { await m.agentClose(id, args.tile, signal, this.agent.id); return { text: `Closed tile ${args.tile}.` }; }
        throw new Error('未知的拼贴操作。');
      }
      case 'look': return this.look(args, signal);
      case 'ui':
        if (!args.tile) throw new Error('请指定拼贴。');
        if (args.observe != null || args.mode != null || args.region != null) throw new Error('ui 只支持控件和文字，不能指定截图方式。');
        if (args.action === 'wait_until') return new LocalExecutor(this, args.tile, signal).run(args);
        return this.lock(args.tile, signal, () => new LocalExecutor(this, args.tile, signal).run(args));
      case 'act': case 'web': return this.operate(name, args, signal);
      case 'folder': {
        const folder = this.folder();
        if (!folder) throw new Error('这个工作区没有绑定文件夹。');
        if (args.action === 'list') return { text: JSON.stringify(await folder.list(args.path || '.', signal)) };
        if (args.action === 'find') { const found = await folder.find(args.query, 200, signal); return { text: JSON.stringify({ count: found.length, files: found.map(file => file.path) }) }; }
        if (args.action === 'read') return { text: JSON.stringify(await folder.read(args.path, args.offset, signal)) };
        if (args.action === 'write') { const written = await folder.write(args.path, args.content, signal, this.agent.id); return { text: `${written.created ? 'Created' : 'Updated'} ${written.path} (${written.bytes} bytes).` }; }
        if (args.action === 'open') { const t = await m.agentOpenFile(id, args.path, args.mode, signal, this.agent.tileLabel || args.tile); return { text: `Opened ${args.path} in ${t.kind} tile ${t.label}. Use look to see it.` }; }
        throw new Error('未知的文件夹操作。');
      }
      default: throw new Error(`工具不可用：${name}`);
    }
  }
}

module.exports = { WorkspaceTools, TOOL_SCHEMAS, describe, wait, observation, checkMode };

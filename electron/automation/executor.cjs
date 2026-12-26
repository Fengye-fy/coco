const { setTimeout: sleep } = require('node:timers/promises');
const { readOptions, formatRows, formatSnapshot } = require('./observe.cjs');
const READS = ['read', 'find', 'read_list', 'read_table', 'extract', 'wait_until'];
const WRITES = ['fill', 'select', 'fill_form', 'batch'];
const OPERATIONS = ['click', 'toggle', 'expand', 'collapse', 'scroll', 'search'];
const ACTIONS = [...READS, ...WRITES, ...OPERATIONS];
const labels = { find: '查找控件', read: '读取控件', read_list: '读取列表', read_table: '读取表格', extract: '提取文字',
  wait_until: '等待文字出现', fill: '填写控件', select: '选择选项', fill_form: '填写表单', batch: '批量填写',
  click: '点击控件', toggle: '切换选项', expand: '展开', collapse: '收起', scroll: '滚动控件', search: '搜索' };

function checkElement(seen, id) {
  if (!Number.isSafeInteger(id) || !seen.controls?.has(id)) throw new Error('请先读取目标控件，使用返回的编号。');
  const target = seen.controls.get(id);
  if (target.states?.some(state => ['protected', 'disabled'].includes(state))) throw new Error('控件已禁用或受保护。');
  return target;
}

function fieldsOf(args, seen) {
  const multiple = ['batch', 'fill_form'].includes(args.action);
  const fields = multiple ? args.fields : [{ action: args.action, element: args.element, text: args.text }];
  if (!Array.isArray(fields) || !fields.length || fields.length > 20) throw new Error('一次需提供 1–20 个字段。');
  const ids = new Set();
  let total = 0;
  return fields.map(field => {
    if (!field || typeof field !== 'object' || Object.keys(field).some(k => !['action', 'element', 'text'].includes(k)))
      throw new Error('批量操作仅支持填写和选择。');
    const { element, text } = field;
    const target = checkElement(seen, element);
    if (ids.has(element)) throw new Error('同一控件不能重复填写。');
    ids.add(element);
    const method = field.action ?? (target.tag === 'select' ? 'select' : 'fill');
    if (!['fill', 'select'].includes(method)) throw new Error('批量操作仅支持填写和选择。');
    if (target.states?.includes('readonly') || target.type === 'password') throw new Error('字段只读或受保护。');
    if (typeof text !== 'string' || text.length > 5000 || (total += text.length) > 20000) throw new Error('每个字段最多 5000 字，合计最多 20000 字。');
    return { element, method, text };
  });
}

// A single tile lock spans preflight, writes and verification. Only the local
// executor can create these commands. Neither arbitrary keys nor clicks are batchable.
class LocalExecutor {
  constructor(tools, tile, signal) {
    this.tools = tools;
    this.tile = tile;
    this.signal = signal;
    this.manager = tools.manager;
    this.ws = tools.workspaceId;
    this.epoch = tools.epoch;
    this.revision = this.current();
    this.seen = tools.views.get(tile);
  }
  current() { return this.manager.revision?.(this.ws, this.tile); }
  check() {
    if (this.signal?.aborted || this.epoch !== this.tools.epoch) throw new Error('操作已取消。');
    if (this.revision !== this.current()) throw new Error('拼贴已变化，请重新读取。');
    this.tools.checkTarget(this.tile);
  }
  async command(op, args) {
    this.check();
    const { source } = this.seen;
    const method = source === 'dom' ? 'webControl' : 'nativeControl';
    if (source !== 'dom' && source !== 'uia') throw new Error('此读取方式不支持直接操作控件。');
    const command = { ...args, op };
    if (source === 'uia') command.ref = this.seen.controls.get(args.element)?.ref;
    const value = await this.manager[method](this.ws, this.tile, command, this.signal);
    if (op === 'set' || op === 'perform') this.revision = this.current();
    this.check();
    return value;
  }
  async run(args) {
    if (!ACTIONS.includes(args.action)) throw new Error('未知的控件操作。');
    if (READS.includes(args.action)) return this.read(args);
    this.check();
    if (!this.seen?.read || this.seen.revision !== this.revision) throw new Error('拼贴尚未读取或已变化，请先 look 或 ui.read。');
    const selectItem = args.action === 'select' && this.seen.source === 'uia' && args.text == null;
    if (WRITES.includes(args.action) && !selectItem) return this.fill(args);
    if (args.action === 'search') return this.search(args);
    const { element, action, amount = 1 } = args;
    checkElement(this.seen, element);
    if (action === 'scroll' && (!Number.isInteger(amount) || !amount || Math.abs(amount) > 10)) throw new Error('滚动幅度应在 ±1–10 之间。');
    if (this.seen.source === 'dom' && action !== 'click') throw new Error('网页请使用 click、select 或 act.scroll。');
    this.tools.views.delete(this.tile);
    try {
      if (this.seen.source === 'dom') await this.click(element);
      else await this.command('perform', { method: action, element, amount });
      return await this.after('Dispatched ' + action + ' #' + element + '.');
    } catch (error) { return this.uncertain(error); }
  }
  async read(args) {
    const options = readOptions(args);
    const waiting = args.action === 'wait_until';
    const seconds = args.seconds ?? 10;
    if (waiting && (!Number.isInteger(seconds) || seconds < 1 || seconds > 120)) throw new Error('等待时间应在 1–120 秒之间。');
    const deadline = Date.now() + seconds * 1000;
    if (waiting) { options.offset = 0; options.kind = 'find'; options.waiting = true; }
    const lifetime = this.manager.tileLifetime?.(this.ws, this.tile);
    const signal = lifetime && this.signal ? AbortSignal.any([this.signal, lifetime]) : lifetime || this.signal;
    const inspect = async () => {
      if (signal?.aborted || this.epoch !== this.tools.epoch) throw new Error('等待已取消。');
      // A sibling may change the same tile while this condition is waiting.
      // It must never be blocked by our timeout, or redirected to a replacement.
      if (waiting) this.revision = this.current();
      this.check();
      const { page, revision } = await this.tools.snapshot(this.tile, signal, options);
      if (!page) throw new Error('未发现可读取的界面结构。请用 look 检查可用的观察方式。');
      if (page.rows) return { result: { text: formatRows(page, options), source: page.source, observedTiles: [this.tile] } };
      const result = formatSnapshot(this.tile, page, this.seen, options);
      if (waiting && !result.matched) return { page };
      this.tools.remember(this.tile, page, revision, result, this.seen);
      return { result: { text: result.text, source: page.source, observedTiles: [this.tile] } };
    };
    for (;;) {
      const { page, result } = waiting ? await this.tools.lock(this.tile, signal, inspect) : await inspect();
      if (result) return result;
      const ms = deadline - Date.now();
      if (ms <= 0) return { text: 'Timed out. No matching text appeared in the readable content.', isError: true };
      if (page.source === 'dom' && this.manager.waitForMutation && page.version != null) {
        await this.manager.waitForMutation(this.ws, this.tile, page.version, Math.min(ms, 1200), signal);
        // Coalesce mutation storms, e.g. progress indicators and animated lists.
        await sleep(Math.min(Math.max(0, deadline - Date.now()), 100), undefined, { signal });
      } else await sleep(Math.min(ms, page.source === 'android' ? 1200 : 450), undefined, { signal });
    }
  }
  async fill(args) {
    const fields = fieldsOf(args, this.seen);
    for (const field of fields) await this.command('validate', field);
    let written = 0, verified = 0;
    this.tools.views.delete(this.tile);
    try {
      for (const field of fields) {
        await this.command('set', field);
        written++;
        if (!await this.command('verify', field)) throw new Error('字段未通过回读核验。');
        verified++;
      }
      // A later field can reset an earlier one. Verify the whole form again after
      // change handlers have run, comparing values locally without echoing them.
      await sleep(120, undefined, { signal: this.signal });
      verified = 0;
      for (const field of fields) {
        if (!await this.command('verify', field)) throw new Error('字段值已发生变化。');
        verified++;
      }
      this.tools.count('verifiedFields', verified);
      this.tools.views.set(this.tile, { ...this.seen, revision: this.revision, full: false });
      const text = verified + '/' + fields.length + ' verified locally. No submit action.';
      return { text, receipt: '已核验 ' + verified + '/' + fields.length + ' 个字段，未执行提交', observedTiles: [this.tile] };
    } catch (error) {
      return this.uncertain(error, 'Stopped. ' + written + '/' + fields.length + ' writes returned, ' + verified + ' checked. Changes may remain.');
    }
  }
  async click(element) {
    this.check();
    await this.manager.web(this.ws, this.tile, { action: 'click_element', element }, this.signal);
  }
  async search(args) {
    if (this.seen.source !== 'dom') throw new Error('自动搜索仅支持网页搜索框。');
    const candidates = [...this.seen.controls.values()].filter(c => c.role === 'searchbox' || c.type === 'search' ||
      (c.role === 'textbox' && /搜[索尋寻]|查[询找]|检索|\bsearch\b/i.test(c.text)));
    const element = args.element ?? (candidates.length === 1 ? candidates[0].element : undefined);
    checkElement(this.seen, element);
    const text = args.text ?? args.query;
    if (typeof text !== 'string' || !text.trim() || text.length > 500 || /[\r\n]/.test(text)) throw new Error('请提供 1–500 字的搜索词。');
    const target = await this.command('search', { element });
    const field = { element, method: 'fill', text };
    this.tools.views.delete(this.tile);
    try {
      await this.command('set', field);
      if (!await this.command('verify', field)) throw new Error('搜索词未通过核验。');
      const now = await this.command('search', { element });
      if (now.button !== target.button || now.enter !== target.enter) throw new Error('搜索控件已变化。');
      if (target.enter) {
        if (!await this.command('focused', { element })) throw new Error('搜索框已失去焦点。');
        await this.manager.input(this.ws, this.tile, { action: 'key', key: 'ENTER' }, this.signal);
      } else await this.click(target.button);
      return await this.after('Search dispatched.');
    } catch (error) { return this.uncertain(error); }
  }
  async after(receipt) {
    if (this.manager.waitStable) await this.manager.waitStable(this.ws, this.tile, this.seen.source === 'uia' ? 180 : 1500, this.signal);
    if (this.epoch !== this.tools.epoch || this.signal?.aborted) throw new Error('操作已取消。');
    const result = await this.tools.observe(this.tile, 'text', this.signal, undefined, false, this.seen, 'ui');
    return { ...result, text: receipt + ' ' + result.text };
  }
  uncertain(error, note = 'Action attempted. Outcome unconfirmed.') {
    if (this.signal?.aborted) throw error;
    return { text: note + ' ' + error.message + ' Read before retrying. Do not repeat blindly.', isError: true };
  }
}

module.exports = { LocalExecutor, ACTIONS, READS, labels };

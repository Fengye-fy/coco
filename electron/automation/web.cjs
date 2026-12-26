// Only the pre-defined operations below run in the unprivileged isolated world of a web tile.
// IDs live in this document, not in attributes on the page. A replaced or repurposed node
// cannot inherit the old number even when another agent observes the same tile.
const WORLD = 1707;

function installReader() {
  const documentId = crypto.getRandomValues(new Uint32Array(3)).join('.');
  const ids = new WeakMap(), refs = new Map();
  let next = 0, mutations = 0;
  const roots = new WeakSet();
  const observer = new MutationObserver(() => { mutations++; });
  function watch(root) {
    if (!roots.has(root)) {
      roots.add(root);
      observer.observe(root, { subtree: true, childList: true, attributes: true, characterData: true });
    }
  }
  watch(document);
  const clean = (s, n = 140) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);
  const excluded = 'script,style,noscript,template,textarea,select,option,[hidden],[aria-hidden="true"],[inert],[role="textbox"],[role="searchbox"]';
  const clickable = 'a[href],button,input:not([type="hidden"]),textarea,select,summary,[contenteditable]:not([contenteditable="false"]),[tabindex="0"],[onclick]';
  const roles = new Set('button link textbox searchbox combobox checkbox radio switch tab menuitem menuitemcheckbox menuitemradio option slider spinbutton treeitem listbox'.split(' '));
  const roleOf = el => {
    const explicit = el.getAttribute('role')?.split(' ')[0];
    if (roles.has(explicit)) return explicit;
    const type = el.type;
    if (el.matches('input')) {
      if (['button', 'submit', 'image', 'reset'].includes(type)) return 'button';
      if (type === 'search') return 'searchbox';
      if (['radio', 'checkbox'].includes(type)) return type;
      if (type === 'range') return 'slider';
      if (type === 'number') return 'spinbutton';
      return 'textbox';
    }
    if (el.matches('textarea') || el.isContentEditable) return 'textbox';
    if (el.matches('select')) return el.multiple ? 'listbox' : 'combobox';
    if (el.matches('a')) return 'link';
    return el.matches('button,summary,[onclick]') ? 'button' : el.localName;
  };
  // Only follow documents that Chromium makes accessible to their parent.
  // Every read and action stays in the same webContents, including nested frames.
  const embedded = el => el.localName === 'iframe' || el.localName === 'frame';
  const childDocument = el => embedded(el) && el.contentDocument?.body ? el.contentDocument : null;
  const active = () => {
    let el = document.activeElement;
    for (let depth = 0; el && depth < 16; depth++) {
      const child = el.shadowRoot?.activeElement || childDocument(el)?.activeElement;
      if (!child) break;
      el = child;
    }
    return el;
  };
  const frameOf = doc => {
    if (doc === document) return null;
    const frame = doc.defaultView?.frameElement;
    if (!frame?.isConnected || frame.contentDocument !== doc) throw new Error('内嵌网页已变化，请重新读取。');
    return frame;
  };
  const rendered = (el, viewport = false) => {
    if (!el?.isConnected || el.closest('[hidden],[inert],[aria-hidden="true"]')) return false;
    if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    const r = el.getBoundingClientRect(), view = el.ownerDocument.defaultView;
    return r.width > 0 && r.height > 0 && (!viewport || (r.bottom > 0 && r.right > 0 && r.top < view.innerHeight && r.left < view.innerWidth));
  };
  // Text nodes only. Never read editable values, including nested editors inside labels,
  // table cells, and ARIA live regions. Never return a password to the main process.
  function textOf(el, n = 140, viewport = false, lines = false) {
    if (!el || el.isContentEditable || el.closest?.(excluded)) return '';
    const doc = el.ownerDocument, view = doc.defaultView;
    const walk = doc.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const range = doc.createRange();
    let out = '', visited = 0;
    for (let node; out.length < n && ++visited <= 12000 && (node = walk.nextNode());) {
      const parent = node.parentElement;
      if (!parent || parent.isContentEditable || parent.closest(excluded) || !node.nodeValue.trim()) continue;
      if (!parent.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) && getComputedStyle(parent).display !== 'contents') continue;
      range.selectNodeContents(node);
      const r = range.getBoundingClientRect();
      if (!r.width || !r.height || (viewport && (r.bottom <= 0 || r.right <= 0 || r.top >= view.innerHeight || r.left >= view.innerWidth))) continue;
      const part = clean(node.nodeValue, n - out.length);
      if (part) out += (out ? (lines ? '\n' : ' ') : '') + part;
    }
    return out.slice(0, n);
  }
  function nameOf(el) {
    const byId = el.getAttribute('aria-labelledby')?.trim().split(/\s+/).slice(0, 6)
      .map(id => textOf(el.getRootNode().getElementById(id))).filter(Boolean).join(' ');
    return clean(byId || el.getAttribute('aria-label') ||
      (el.labels && Array.from(el.labels).map(label => textOf(label)).filter(Boolean).join(' ')) ||
      el.getAttribute('alt') || el.getAttribute('placeholder') || el.getAttribute('title') ||
      (!el.matches('input,textarea,select') && !el.isContentEditable && textOf(el)) ||
      el.querySelector('img[alt]')?.getAttribute('alt') || '');
  }
  const disabled = el => el.matches(':disabled,[aria-disabled="true"]') || Boolean(el.closest('[aria-disabled="true"]'));
  const editable = el => !!el && !disabled(el) && !el.readOnly && el.getAttribute('aria-readonly') !== 'true' &&
    (el.isContentEditable || el.matches('textarea') || (el.matches('input') && /^(text|search|url|email|tel|number|date|time|datetime-local|month|week)$/.test(el.type)));
  const modal = doc => Array.from(doc.querySelectorAll('dialog[open],[aria-modal="true"],[role="alertdialog"]')).filter(el => rendered(el)).at(-1);
  function inDialog(dialog, el) {
    if (!dialog) return true;
    for (let node = el; node; node = node.getRootNode().host) if (dialog.contains(node)) return true;
    return false;
  }
  const signature = el => JSON.stringify([el.localName, el.type, roleOf(el), nameOf(el), el.id,
    el.getAttribute('name'), el.getAttribute('href'), el.getAttribute('formaction'), el.form?.action, el.form?.id,
    Boolean(el.readOnly), disabled(el), textOf(el.closest('tr,li,[role="row"],[role="listitem"]'), 220)]);
  function identify(el) {
    const key = signature(el);
    let id = ids.get(el);
    if (refs.get(id)?.key !== key) {
      if (id !== undefined) refs.delete(id);
      ids.set(el, id = next++);
      refs.set(id, { ref: new WeakRef(el), key, form: el.form && new WeakRef(el.form) });
      if (refs.size > 4000) refs.delete(refs.keys().next().value);
    }
    return id;
  }
  function resolve(id) {
    const entry = refs.get(id), el = entry?.ref.deref();
    if (!el || !rendered(el) || entry.key !== signature(el) || entry.form?.deref() !== (el.form || undefined))
      throw new Error('控件已变化或消失，请重新读取。');
    if (disabled(el)) throw new Error('控件已禁用。');
    for (let node = el; node; node = frameOf(node.ownerDocument)) {
      if (!rendered(node) || !inDialog(modal(node.ownerDocument), node)) throw new Error('控件不可见或出现了对话框，请重新读取。');
    }
    return el;
  }
  function control(el) {
    const role = roleOf(el), states = [];
    if (disabled(el)) states.push('disabled');
    if (el.readOnly || el.getAttribute('aria-readonly') === 'true') states.push('readonly');
    if (el.type === 'password') states.push('protected');
    if (el.required || el.getAttribute('aria-required') === 'true') states.push('required');
    if (el === active()) states.push('focused');
    if (el.matches(':user-invalid') || el.getAttribute('aria-invalid') === 'true') states.push('invalid');
    if (el.matches('input[type=checkbox],input[type=radio]')) states.push(el.checked ? 'checked' : 'unchecked');
    for (const name of ['pressed', 'checked', 'expanded', 'selected', 'busy']) {
      const state = el.getAttribute('aria-' + name);
      if (state === 'true' || state === 'false' || state === 'mixed') states.push(name + '=' + state);
    }
    const row = { element: identify(el), tag: el.localName, role, text: nameOf(el) };
    if (el.matches('input')) row.type = el.type;
    if (states.length) row.states = states;
    if (el.matches('select')) row.options = Array.from(el.options).slice(0, 15).map(o => clean(o.label, 60));
    return row;
  }
  function nestedRoot(el, viewport) {
    if ((!el.shadowRoot && !embedded(el)) || !rendered(el, viewport)) return;
    return el.shadowRoot || childDocument(el)?.body;
  }
  // Tables in frames and open shadow roots get the same shared row/scan budget.
  function* containers(selector) {
    const queue = [document.body || document.documentElement];
    let roots = 0, nodes = 0;
    while (queue.length && ++roots <= 64) {
      const root = queue.shift();
      if (!root) continue;
      const walk = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      for (let el; (el = walk.nextNode());) {
        if (++nodes > 16000) return;
        if (el.matches(selector)) yield el;
        const nested = nestedRoot(el, false);
        if (nested) queue.push(nested);
      }
    }
  }
  function extract(kind, query, limit, offset) {
    const table = kind === 'read_table', out = [];
    const selector = table ? 'table,[role="table"],[role="grid"]' : 'ul,ol,[role="list"],[role="listbox"]';
    const rowSelector = table ? 'tr,[role="row"]' : 'li,[role="listitem"],[role="option"]';
    let count = 0, visited = 0;
    for (const box of containers(selector)) {
      if (!rendered(box)) continue;
      const label = clean(box.getAttribute('aria-label') || textOf(box.querySelector('caption')));
      const match = label.toLowerCase().includes(query);
      for (const row of box.querySelectorAll(rowSelector)) {
        if (++visited > 5000) return { rows: out, truncated: true };
        if (!rendered(row) || row.closest(selector) !== box) continue;
        const cells = table ? Array.from(row.querySelectorAll('th,td,[role=cell],[role=gridcell],[role=columnheader],[role=rowheader]')).slice(0, 24).map(cell => textOf(cell, 160)) : [textOf(row, 320)];
        if (!cells.some(Boolean) || (!match && !cells.join(' ').toLowerCase().includes(query)) || count++ < offset) continue;
        if (out.length === limit) return { rows: out, truncated: true };
        out.push(cells);
      }
    }
    return { rows: out };
  }
  function read(args) {
    if (['read_table', 'read_list'].includes(args.kind)) return extract(args.kind, args.query, args.limit, args.offset);
    const controls = [], parts = [], notices = [], missing = [];
    const viewport = !!args.visibleOnly;
    let visited = 0, remaining = 16000, truncated = false, scanned = 0;
    const queue = [document.body || document.documentElement];
    while (queue.length && !truncated) {
      const root = queue.shift();
      if (!root) break;
      if (++scanned > 64) { truncated = true; break; }
      const doc = root.ownerDocument;
      const dialog = modal(doc);
      if (dialog && root === doc.body && notices.length < 6) notices.push('dialog ' + (nameOf(dialog) || textOf(dialog, 180)));
      if (remaining > 0) {
        const text = textOf(root, remaining, viewport, true);
        if (text) parts.push(text);
        remaining -= text.length;
      }
      const walker = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      for (let el; (el = walker.nextNode());) {
        if (++visited > 16000 || controls.length >= 400) { truncated = true; break; }
        const nested = nestedRoot(el, viewport);
        if (nested && inDialog(dialog, el)) {
          watch(nested.nodeType === Node.DOCUMENT_FRAGMENT_NODE ? nested : nested.ownerDocument);
          queue.push(nested);
        }
        if (notices.length < 6 && el.matches('[role=alert],[role=status],[aria-live]:not([aria-live=off])') && rendered(el, viewport)) {
          const label = textOf(el, 200);
          if (label) notices.push((el.getAttribute('role') || 'live') + ' ' + label);
        }
        if (!el.matches(clickable) && !roles.has(el.getAttribute('role')?.split(' ')[0])) continue;
        if (!rendered(el, viewport) || !inDialog(dialog, el)) continue;
        const item = control(el);
        controls.push(item);
        if (!item.text && item.type !== 'password' && missing.length < 8) missing.push(item.element);
      }
    }
    return { documentId, title: clean(document.title, 160), text: parts.join('\n'), controls, notices, missing,
      version: mutations, truncated: truncated || !remaining };
  }
  function hitTest(el, x, y) {
    let hit = el.ownerDocument.elementFromPoint(x, y);
    for (let i = 0; hit?.shadowRoot && i < 16; i++) {
      const child = hit.shadowRoot.elementFromPoint(x, y);
      if (!child || child === hit) break;
      hit = child;
    }
    if (!el.contains(hit)) throw new Error('控件被遮挡，已停止。');
  }
  function target(el) {
    el.scrollIntoView({ behavior: 'instant', block: 'nearest', inline: 'nearest' });
    const r = el.getBoundingClientRect(), view = el.ownerDocument.defaultView;
    let x = (Math.max(0, r.left) + Math.min(view.innerWidth, r.right)) / 2;
    let y = (Math.max(0, r.top) + Math.min(view.innerHeight, r.bottom)) / 2;
    hitTest(el, x, y);
    // Resolve into top-level CSS pixels. Do not guess at a transformed frame
    // or send through an overlay, even if the inner document reports a hit.
    for (let frame = frameOf(el.ownerDocument); frame; frame = frameOf(frame.ownerDocument)) {
      for (let node = frame; node; node = node.parentElement || node.getRootNode().host) {
        const style = getComputedStyle(node);
        const m = style.transform === 'none' ? null : new DOMMatrixReadOnly(style.transform);
        if (style.rotate !== 'none' || style.scale !== 'none' || style.perspective !== 'none' ||
          (m && (!m.is2D || m.a !== 1 || m.b !== 0 || m.c !== 0 || m.d !== 1)))
          throw new Error('内嵌网页有变换，请重新确认位置。');
      }
      const box = frame.getBoundingClientRect(), css = getComputedStyle(frame);
      if (Math.abs(box.width - frame.offsetWidth) > 1 || Math.abs(box.height - frame.offsetHeight) > 1)
        throw new Error('内嵌网页缩放已变化。');
      x += box.left + parseFloat(css.borderLeftWidth) + parseFloat(css.paddingLeft);
      y += box.top + parseFloat(css.borderTopWidth) + parseFloat(css.paddingTop);
      hitTest(frame, x, y);
    }
    return { x, y };
  }
  function selectOption(el, text) {
    if (!el.matches('select:not([multiple])')) throw new Error('该控件不是单选下拉框。');
    const matches = Array.from(el.options).filter(option => !option.matches(':disabled') && clean(option.label, 500) === text);
    if (matches.length !== 1) throw new Error('没有唯一匹配的可用选项。');
    return matches[0].index;
  }
  const searchName = /^(?:搜[索尋寻]|查[询找]|检索|搜索一下|search|find|go)(?:[ …:：.]*$)/i;
  function searchTarget(el) {
    if (!editable(el) || !(el.type === 'search' || roleOf(el) === 'searchbox' || /搜[索尋寻]|检索|查[询找]|\bsearch\b/i.test(nameOf(el))))
      throw new Error('请指定明确的搜索框。');
    const scope = el.form || el.closest('[role="search"],search') || el.parentElement;
    const buttons = Array.from(scope.querySelectorAll('button,input[type=submit],[role=button]')).filter(b => rendered(b) && !disabled(b));
    const search = buttons.filter(b => searchName.test(nameOf(b)) && (!b.form || b.form === el.form));
    if (search.length === 1) return { button: identify(search[0]) };
    const submit = el.form && Array.from(el.form.elements).some(b => b.type === 'submit' || b.type === 'image');
    if (!buttons.length && !submit && (el.type === 'search' || roleOf(el) === 'searchbox') &&
        (!el.form || el.form.querySelectorAll('input:not([type=hidden]),textarea,select').length === 1)) return { enter: true };
    throw new Error('搜索按钮不明确，已停止。');
  }
  async function operate(args) {
    if (args.op === 'read') return read(args);
    if (args.op === 'focused') {
      const el = active();
      return !!el && (editable(el) || el.matches('iframe')) && (args.element == null || resolve(args.element) === el);
    }
    if (args.op === 'version') return mutations;
    if (args.op === 'wait') {
      if (args.version !== mutations) return true;
      return new Promise(done => {
        const finish = changed => { obs.disconnect(); clearTimeout(timer); done(changed); };
        const obs = new MutationObserver(() => finish(true));
        const timer = setTimeout(() => finish(false), args.ms);
        obs.observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
      });
    }
    const el = resolve(args.element);
    if (args.op === 'center') return target(el);
    if (args.op === 'search') return searchTarget(el);
    if (args.op === 'verify') {
      if (el.getAttribute('aria-invalid') === 'true' || el.validity?.valid === false) return false;
      if (args.method === 'select') return el.selectedIndex === selectOption(el, args.text);
      return editable(el) && (el.isContentEditable ? el.innerText : el.value) === args.text;
    }
    if (args.op === 'focus') {
      if (!editable(el)) throw new Error('控件不支持直接填写。');
      target(el);
      el.focus({ preventScroll: true });
      if (el !== active() || resolve(args.element) !== el) throw new Error('焦点已变化。');
      if (el.isContentEditable) {
        const range = el.ownerDocument.createRange();
        range.selectNodeContents(el);
        const selection = el.ownerDocument.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
      } else el.select();
      return true;
    }
    if (args.op === 'validate' || args.op === 'set') {
      const select = args.method === 'select';
      const option = select ? selectOption(el, args.text) : -1;
      if (!select && (!editable(el) || el.isContentEditable)) throw new Error('控件无法批量填写。');
      if (args.op === 'validate') return true;
      target(el);
      el.focus({ preventScroll: true });
      if (active() !== el || resolve(args.element) !== el) throw new Error('焦点已变化。');
      if (select) {
        if (option !== selectOption(el, args.text)) throw new Error('选项已变化。');
        el.selectedIndex = option;
      } else {
        if (!el.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'insertReplacementText', data: args.text })))
          throw new Error('网页拒绝修改该字段。');
        if (resolve(args.element) !== el || active() !== el) throw new Error('控件已变化。');
        el.value = args.text;
      }
      el.dispatchEvent(select ? new Event('input', { bubbles: true }) :
        new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertReplacementText', data: args.text }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }
    throw new Error('未知的控件操作。');
  }
  const run = async data => {
    try { return { result: await operate(JSON.parse(data)) }; }
    catch (error) { return { error: String(error.message).slice(0, 160) }; }
  };
  return { run, node: id => refs.get(id)?.ref.deref() };
}

// Use a fixed function and JSON data. Never evaluate model-supplied scripts, selectors or paths.
async function webOperation(wc, args) {
  const data = JSON.stringify(JSON.stringify(args));
  const run = code => wc.executeJavaScriptInIsolatedWorld(WORLD, [{ code }]);
  let value = await run('globalThis.__cocoReader?.run(' + data + ')');
  if (!value) {
    if (args.op !== 'read' && args.op !== 'focused') throw new Error('网页已变化，请重新读取。');
    value = await run('(globalThis.__cocoReader = (' + installReader.toString() + ')()).run(' + data + ')');
  }
  if (value?.error || !value) throw new Error(value?.error || '无法读取网页。');
  return value.result;
}

// Chromium can name icon-only buttons using e.g. an SVG title, hidden labelling
// nodes or generated content. Ask only for those nodes, never for field values or
// the entire accessibility tree. Never steal a DevTools session from the user.
const previousAX = new WeakMap();
async function supplementNames(wc, page, signal) {
  const debug = wc.debugger;
  if (!page.missing?.length || !debug) return 0;
  const key = [page.documentId, page.version, ...page.missing].join('/');
  const cached = previousAX.get(wc);
  if (cached?.key === key) {
    for (const item of page.controls) if (!item.text && cached.names.has(item.element)) item.text = cached.names.get(item.element);
    return 0;
  }
  if (debug.isAttached() || wc.isDevToolsOpened()) return 0;
  let attached = false, count = 0;
  const worlds = [];
  const listen = (_event, method, { context }) => {
    if (method === 'Runtime.executionContextCreated' && context?.auxData?.type === 'isolated') worlds.push(context.id);
  };
  const command = (method, params = {}) => {
    signal?.throwIfAborted();
    if (!attached) throw new Error('Debugger disconnected');
    return debug.sendCommand(method, params);
  };
  async function collect() {
    await command('Runtime.enable');
    for (const contextId of worlds) {
      const probe = await command('Runtime.evaluate', { expression: '!!globalThis.__cocoReader', contextId, returnByValue: true });
      if (probe.result?.value !== true) continue;
      for (const id of page.missing) {
        if (!Number.isSafeInteger(id)) continue;
        const { result } = await command('Runtime.evaluate', { expression: 'globalThis.__cocoReader.node(' + id + ')', contextId });
        if (!result?.objectId) continue;
        const { nodes } = await command('Accessibility.getPartialAXTree', { objectId: result.objectId, fetchRelatives: false });
        const node = nodes?.[0], item = page.controls.find(row => row.element === id);
        if (!attached || !item || !node || node.ignored || typeof node.name?.value !== 'string') continue;
        const name = node.name.value.replace(/\s+/g, ' ').trim().slice(0, 140);
        if (name) { item.text = name; count++; }
      }
      if (attached) previousAX.set(wc, { key, names: new Map(page.controls.filter(c => page.missing.includes(c.element)).map(c => [c.element, c.text])) });
      break;
    }
  }
  let timer;
  try {
    debug.attach('1.3');
    attached = true;
    debug.on('message', listen);
    await Promise.race([collect(), new Promise(resolve => { timer = setTimeout(resolve, 650); })]);
  } catch { /* AX is optional. The DOM snapshot remains valid without enrichment. */ }
  finally {
    clearTimeout(timer);
    debug.removeListener('message', listen);
    if (attached) { attached = false; try { debug.detach(); } catch {} }
  }
  return count;
}

module.exports = { webOperation, supplementNames };

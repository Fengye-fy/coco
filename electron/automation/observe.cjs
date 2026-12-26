// Local snapshots can be larger than the small, task-specific excerpt shown to the model.
const clip = (value, max) => String(value ?? '').slice(0, max);
const normalized = value => String(value || '').trim().replace(/[ \t]+/g, ' ');
const matches = (value, query) => !query || value.toLowerCase().includes(query);
const providers = { dom: 'DOM', uia: 'UIA', android: 'Android', ocr: 'OCR' };

function safeUrl(value) {
  if (!value) return '';
  try {
    const url = new URL(value);
    if (url.protocol === 'file:') return '[local file]';
    if (!['http:', 'https:'].includes(url.protocol)) return '';
    return url.origin + (url.pathname === '/' ? '' : clip(url.pathname, 160));
  } catch { return ''; }
}

// Chrome uses the full URL when a page has no title. Treat URL-shaped titles
// and URLs embedded in navigation errors like the explicit URL field.
function safeLabel(value) {
  return typeof value === 'string' ? value.replace(/\b(?:https?|file):\/\/[^\s"'<>]+/gi, safeUrl) : value;
}

function lineFor(row) {
  const name = normalized(row.text);
  const label = [Number.isSafeInteger(row.element) ? '#' + row.element : '', row.role || row.type || row.tag, name,
    row.states?.length ? '[' + row.states.join(',') + ']' : '',
    row.options?.length ? '(' + row.options.join(' | ') + ')' : ''].filter(Boolean).join(' ');
  return clip(label, 480);
}

function linesOf(page) {
  const named = new Set();
  const lines = (page.notices || []).map(n => ({ label: '! ' + clip(normalized(n), 260) }));
  for (const control of page.controls || []) {
    if (control.text) named.add(normalized(control.text));
    lines.push({ label: lineFor(control), control });
  }
  for (const text of String(page.text || '').split('\n').map(normalized)) {
    if (!text || named.has(text)) continue;
    for (let i = 0; i < text.length; i += 400) lines.push({ label: text.slice(i, i + 400) });
  }
  return lines;
}

function pack(lines, limit, offset, max) {
  const selected = [];
  let length = 0;
  for (const line of lines.slice(offset, offset + limit)) {
    if (length + line.label.length + 1 > max) break;
    length += line.label.length + 1;
    selected.push(line);
  }
  const next = offset + selected.length;
  return { selected, more: next < lines.length ? next : null };
}

// A post-action observation can refer to a previously returned number only if its
// live identity still exists. A hidden/truncated/filtered control never grants access.
function formatSnapshot(tile, page, previous, options = {}) {
  const { kind = 'look', query = '', offset = 0, limit = 80, overview = false, delta = false } = options;
  const all = linesOf(page);
  const filtered = all.filter(({ label, control }) => matches(label, query) &&
    (kind !== 'extract' || !control || (control.text && !control.states?.includes('protected'))));
  const canDiff = delta && previous?.page && previous.source === page.source && previous.scope === kind &&
    previous.page.documentId === page.documentId;
  const max = overview ? 650 : kind === 'look' ? 2000 : 5200;
  const controls = new Map();
  let rows = filtered, removed = [], changed = false;
  if (canDiff) {
    const old = linesOf(previous.page).map(row => row.label);
    const current = all.map(row => row.label);
    const previousLabels = new Set(old);
    // Keep duplicate list items. Reordering without insertions also matters.
    const subtract = (left, right) => {
      const counts = new Map();
      for (const label of right) counts.set(label, (counts.get(label) || 0) + 1);
      return left.filter(({ label }) => {
        if (!counts.get(label)) return true;
        counts.set(label, counts.get(label) - 1);
        return false;
      });
    };
    rows = subtract(filtered, old);
    removed = subtract(old.map(label => ({ label })), current).map(row => row.label);
    if (!rows.length && !removed.length && current.some((label, i) => label !== old[i])) {
      rows.push({ label: 'Order changed. Read the relevant list again.' });
    }
    for (const row of all) {
      const id = row.control?.element;
      if (id != null && previous.controls.has(id) && previousLabels.has(row.label)) controls.set(id, row.control);
    }
    changed = rows.length > 0 || removed.length > 0 || previous.page.title !== page.title;
  }
  const { selected, more } = pack(rows, limit, offset, max);
  for (const row of selected) if (row.control?.element != null) controls.set(row.control.element, row.control);
  const title = tile + ' ' + providers[page.source] + (page.ax ? '+AX' : '');
  const body = selected.map(row => row.label);
  if (canDiff && removed.length) {
    const numbers = removed.map(label => label.match(/^#\d+/)?.[0]).filter(Boolean).slice(0, 10);
    body.push('Removed/changed ' + removed.length + (numbers.length ? ' (' + numbers.join(',') + ')' : '') + '.');
  }
  if (more !== null) body.push(canDiff ? '[More changes. Use ui.read.]' : '[More: ui.' + (kind === 'look' ? 'read' : kind) + ' offset=' + more + ']');
  if (page.truncated) body.push('[Local scan capped.]');
  const suffix = canDiff ? (changed ? ' changes' : ' unchanged') : '';
  const heading = title + suffix + (canDiff && previous.page.title === page.title ? '' : ' ' + clip(page.title, 80));
  if (!body.length && !canDiff) body.push('No matches in readable content.');
  return { text: [heading.trim(), ...body].join('\n'), controls, scope: overview ? 'overview' : kind, matched: filtered.length };
}

function formatRows(page, options) {
  const lines = (page.rows || []).map(row => ({ label: clip(row.map(normalized).join(' | '), 1300) }));
  const { selected, more } = pack(lines, options.limit, 0, 5200);
  const next = more !== null || page.truncated ? '\n[More: offset=' + (options.offset + selected.length) + ']' : '';
  return selected.length ? selected.map(row => row.label).join('\n') + next : 'No matching rows.';
}

function readOptions(args) {
  const { offset = 0, limit = 30, query = '' } = args;
  if (!Number.isInteger(offset) || offset < 0 || offset > 16000 || !Number.isInteger(limit) || limit < 1 || limit > 100)
    throw new Error('offset 必须在 0–16000 之间，limit 必须在 1–100 之间。');
  if (typeof query !== 'string' || query.length > 180) throw new Error('查询文字最多 180 字。');
  const normalizedQuery = normalized(query).toLowerCase();
  if (['find', 'wait_until'].includes(args.action) && !normalizedQuery) throw new Error('请填写要查找的文字。');
  return { kind: args.action, query: normalizedQuery, limit, offset };
}
module.exports = { safeUrl, safeLabel, linesOf, formatSnapshot, formatRows, readOptions };

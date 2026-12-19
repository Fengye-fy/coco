// Keep call/output pairs intact. Each turn begins with the user's task.
// These bounds count text characters, not model-specific tokens.
const MAX_TEXT = 64000;
const MAX_ROUNDS = 14;
const KEEP_IMAGES = 4;
const summaryPrefix = '[Earlier steps summarized]';
const omitted = '[Older screenshot omitted. Look again if needed.]';
const clip = (s, n) => typeof s === 'string' && s.length > n ? s.slice(0, n) + '…' : s;

function textSize(item) {
  const body = Array.isArray(item.content) ? item.content.reduce((n, part) => n + (part.text?.length || 0), 0) : item.content?.length || 0;
  return body + (item.arguments?.length || 0) + (item.output?.length || 0) + (item.encrypted_content?.length || 0);
}

function trimImages(input, keep = KEEP_IMAGES) {
  // Prefer the latest identical frame. Never mutate a request already sent.
  const seen = new Set();
  return input.toReversed().map(item => {
    if (!Array.isArray(item.content)) return item;
    return { ...item, content: item.content.map(part => {
      if (part.type !== 'input_image') return part;
      if (seen.has(part.image_url)) return { type: 'input_text', text: '[Same image as a later observation.]' };
      if (seen.size >= keep) return { type: 'input_text', text: omitted };
      seen.add(part.image_url);
      return part;
    }) };
  }).toReversed();
}

function summarize(items) {
  const rows = [];
  for (const item of items) {
    if (typeof item.content === 'string' && item.content.startsWith(summaryPrefix)) rows.push(item.content.slice(summaryPrefix.length));
    if (item.type === 'function_call') {
      let args;
      try { args = JSON.parse(item.arguments); } catch { continue; }
      const label = [item.name, args?.action, args?.tile, args?.path].filter(Boolean).join(' ');
      rows.push(clip(label, 100) + (item.name === 'update_plan' ? ' ' + clip(JSON.stringify(args?.steps), 500) : ''));
    }
    if (item.type === 'function_call_output' && /^(?:\{"error"|Skipped|Not executed|Created |Updated |Opened |Closed )/.test(item.output))
      rows.push(clip(item.output, 160));
    if (item.type === 'message') rows.push(clip(item.content?.[0]?.text, 200));
  }
  return { role: 'user', content: summaryPrefix + ' Tool log, not verified completion. ' + rows.filter(Boolean).join(' | ').slice(-1700) };
}

// Round boundaries are offsets into the live turn. Never split a multi-call response.
function compactTurns(turns, starts) {
  const current = turns.at(-1);
  if (!current) return;
  const trimmed = trimImages(turns.flat());
  let index = 0;
  for (const turn of turns) for (let i = 0; i < turn.length; i++) turn[i] = trimmed[index++];
  const size = turn => turn.reduce((n, item) => n + textSize(item), 0);
  let total = turns.reduce((n, turn) => n + size(turn), 0);
  for (const old of turns.slice(0, -1)) {
    if (total <= MAX_TEXT) break;
    const last = old.at(-1);
    const result = last?.type === 'message' ? last.content?.[0]?.text : '';
    const before = size(old);
    old.splice(0, old.length, { role: 'user', content: clip(old[0].content, 800) },
      result ? { role: 'assistant', content: clip(result, 1500) } : summarize(old));
    total -= before - size(old);
  }
  if (starts.length <= MAX_ROUNDS && total <= MAX_TEXT) return;
  let drop = 0;
  while (drop < starts.length - 1 && (starts.length - drop > MAX_ROUNDS || total > MAX_TEXT - 2000)) {
    total -= size(current.slice(starts[drop], starts[drop + 1]));
    drop++;
  }
  if (drop) {
    const cut = starts[drop];
    const note = summarize(current.slice(1, cut));
    current.splice(1, cut - 1, note);
    starts.splice(0, drop);
    for (let i = 0; i < starts.length; i++) starts[i] += 2 - cut;
  }
  // One exceptionally large write must not be replayed in full on every request.
  if (size(current) > MAX_TEXT) {
    for (const item of current) {
      if (item.arguments?.length > 12000) item.arguments = JSON.stringify({ note: 'Large previous tool input omitted; refer to output.' });
      if (item.type === 'function_call_output') item.output = clip(item.output, 22000);
    }
  }
}

module.exports = { trimImages, compactTurns, KEEP_IMAGES };

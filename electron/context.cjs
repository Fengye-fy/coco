// Keep call/output pairs intact. Each turn begins with the user's task.
// These bounds count text characters, not model-specific tokens.
const MAX_TEXT = 48000;
const MAX_ROUNDS = 10;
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

function summarize(items, turn) {
  const rows = [];
  const questions = new Map();
  for (const item of items) {
    if (typeof item.content === 'string' && item.content.startsWith(summaryPrefix)) rows.push(item.log || item.content.slice(summaryPrefix.length));
    if (item.type === 'function_call') {
      let args;
      try { args = JSON.parse(item.arguments); } catch { continue; }
      const label = [item.name, args?.action, args?.tile, args?.path].filter(Boolean).join(' ');
      if (item.name === 'request_user_input') questions.set(item.call_id, clip(args?.question, 400));
      if (turn && item.name === 'update_plan') turn.plan = clip(JSON.stringify(args?.steps), 1400);
      rows.push(clip(label, 100));
    }
    if (turn && item.type === 'function_call_output' && questions.has(item.call_id)) {
      const previous = turn.answers || '';
      turn.answers = (previous + '\nQ: ' + questions.get(item.call_id) + '\nUser: ' + item.output).slice(-24000);
      questions.delete(item.call_id);
    }
    if (item.type === 'function_call_output' && /^(?:\{"error"|Skipped|Not executed|Interrupted|Stopped\.|Action attempted|Verified #|\d+\/\d+ verified|Created |Updated |Opened |Closed )/.test(item.output))
      rows.push(clip(item.output, 160));
    if (item.type === 'message') rows.push(clip(item.content?.[0]?.text, 200));
  }
  const log = rows.filter(Boolean).join(' | ').slice(-1200);
  const note = { role: 'user', content: summaryPrefix + ' Tool log, verify results. ' + log +
    (turn?.plan ? '\nEarlier plan: ' + turn.plan : '') + (turn?.answers ? '\nUser replies:' + turn.answers : '') };
  Object.defineProperty(note, 'log', { value: log });
  return note;
}

// Keep the exact evidence through retries. Only after a successful model response
// replace routine observations with a bounded receipt and the latest control names.
// These hints are non-enumerable and are never part of Responses API payloads.
function toolOutput(call, output, hints) {
  const item = { type: 'function_call_output', call_id: call.call_id, output };
  if (hints) Object.defineProperty(item, 'hints', { value: hints });
  return item;
}
function delivered(turns) {
  const latest = new Set();
  for (const turn of turns.toReversed()) {
    const verified = new Set();
    for (let i = turn.length - 1; i >= 0; i--) {
      const item = turn[i];
      if (item.type === 'function_call_output' && /^(?:Verified #|\d+\/\d+ verified locally\.|Created |Updated )/.test(item.output))
        verified.add(item.call_id);
      if (item.type === 'function_call' && verified.has(item.call_id) && item.arguments.length > 400) {
        // The exact write has already been seen together with a positive receipt.
        // Keep the IDs and path for follow-ups, without retransmitting large values.
        try {
          const args = JSON.parse(item.arguments);
          if (item.name === 'folder' && args.action === 'write') delete args.content;
          else if (['ui', 'web'].includes(item.name) && ['fill', 'select', 'batch', 'fill_form'].includes(args.action)) {
            delete args.text;
            if (Array.isArray(args.fields)) args.fields = args.fields.map(({ element }) => ({ element }));
          } else continue;
          args.note = 'Verified content omitted.';
          turn[i] = { ...item, arguments: JSON.stringify(args) };
        } catch { /* Invalid calls cannot be compacted. */ }
      }
      if (item.content?.some?.(part => part.type === 'input_image')) {
        turn[i] = { role: 'user', content: '[Image shown once.]' };
      } else if (item.hints) {
        const { tile, receipt, controls } = item.hints;
        const keep = tile && controls && !latest.has(tile);
        if (keep) latest.add(tile);
        turn[i] = toolOutput(item, receipt + (keep ? '\n' + controls : ''), item.hints);
      }
    }
  }
}

function completedPair(turn) {
  const last = turn.at(-1);
  if (last?.type !== 'message') return;
  const goal = turn[0].content.split('\n\n[Long-wait observation interval:')[0];
  const text = last.content?.map?.(part => part.text || '').join('\n');
  // Earlier rounds may have been summarized already. Include the user's more
  // recent clarifications too, but never carry old tile contents across tasks.
  let replies = turn.answers || '';
  const questions = new Map();
  for (const item of turn) {
    if (item.type === 'function_call' && item.name === 'request_user_input') {
      try { questions.set(item.call_id, clip(JSON.parse(item.arguments).question, 400)); } catch { /* invalid */ }
    }
    if (item.type === 'function_call_output' && questions.has(item.call_id) &&
      !/^(?:Skipped|Not executed|Interrupted|\{"error")/.test(item.output)) {
      replies += '\nQ: ' + questions.get(item.call_id) + '\nUser: ' + item.output;
      questions.delete(item.call_id);
    }
  }
  return [{ role: 'user', content: clip(goal, 1600) + (replies ? '\nUser replies:\n' + replies.trim().slice(-1600) : '') },
    { role: 'assistant', content: clip(text || '', 2200) }];
}

function requestInput(turns) {
  const current = turns.at(-1);
  return turns.flatMap(turn => {
    if (turn === current) return turn;
    // Follow-ups keep the goal and the actual reply. Never attach a previous
    // task's undelivered image, a past tile inventory or a complete tool trace.
    return completedPair(turn) || trimImages(turn, 0);
  });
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
    if (old.length === 2 && old.at(-1).role === 'assistant') continue;
    const before = size(old);
    const pair = completedPair(old) || [{ role: 'user', content: clip(old[0].content, 800) }, summarize(old)];
    old.splice(0, old.length, ...pair);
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
    const note = summarize(current.slice(1, cut), current);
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

module.exports = { trimImages, compactTurns, KEEP_IMAGES, delivered, toolOutput, requestInput };

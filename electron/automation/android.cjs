// Optional, read-only WSA adapter. No device discovery, pairing, adb connect,
// shell text from the model or coordinate injection into a different display.
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const path = require('node:path');
const fs = require('node:fs');
const sax = require('sax');
const runFile = promisify(execFile);

function validSerial(serial) {
  const match = typeof serial === 'string' && /^127\.0\.0\.1:([1-9]\d{0,4})$/.exec(serial);
  return !!match && Number(match[1]) <= 65535;
}
function executable() {
  const roots = [process.env.ANDROID_SDK_ROOT, process.env.ANDROID_HOME,
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk')].filter(Boolean);
  // WinGet can add a versioned Google.PlatformTools directory to PATH. Avoid
  // Windows' executable search through the current working directory.
  const platformTools = (process.env.PATH || '').split(path.delimiter)
    .filter(p => path.isAbsolute(p) && path.basename(p).toLowerCase() === 'platform-tools');
  const paths = [process.env.COCO_ADB_PATH, ...roots.map(root => path.join(root, 'platform-tools', 'adb.exe')),
    ...platformTools.map(dir => path.join(dir, 'adb.exe'))];
  return paths.find(p => p && path.isAbsolute(p) && path.basename(p).toLowerCase() === 'adb.exe' && fs.existsSync(p));
}
function parseTree(xml, pkg, options) {
  const start = xml.indexOf('<hierarchy');
  const end = xml.lastIndexOf('</hierarchy>');
  if (start < 0 || end < start || xml.length > 2_000_000 || /<!DOCTYPE|<!ENTITY/i.test(xml)) return null;
  const parser = sax.parser(true, { trim: true });
  const controls = [], lines = [], ancestors = [];
  let count = 0;
  parser.onopentag = node => {
    if (++count > 5000 || ancestors.length > 80) throw new Error('Android tree too large');
    const attrs = node.attributes;
    const editor = /EditText|AutoCompleteTextView/.test(attrs.class || '') || attrs.editable === 'true';
    const skip = ancestors.at(-1) || (node.name !== 'hierarchy' &&
      (attrs.package !== pkg || editor || attrs.password === 'true' || attrs['visible-to-user'] === 'false'));
    ancestors.push(skip);
    if (skip || node.name !== 'node') return;
    const text = String(attrs['content-desc'] || attrs.text || '').trim().replace(/\s+/g, ' ').slice(0, 180);
    if (!text) return;
    if (attrs.clickable === 'true' || attrs.checkable === 'true') {
      const states = ['read-only'];
      if (attrs.enabled === 'false') states.push('disabled');
      if (attrs.checkable === 'true') states.push(attrs.checked === 'true' ? 'checked' : 'unchecked');
      controls.push({ role: attrs.checkable === 'true' ? 'checkbox' : 'button', text, states });
    } else lines.push(text);
  };
  parser.onclosetag = () => ancestors.pop();
  try { parser.write(xml.slice(start, end + '</hierarchy>'.length)).close(); }
  catch { return null; }
  if (!controls.length && !lines.length) return null;
  if (options.kind === 'read_table' || options.kind === 'read_list') return null;
  return { source: 'android', controls: controls.slice(0, 300), text: lines.join('\n').slice(0, 16000),
    truncated: controls.length > 300 || lines.join('\n').length > 16000 };
}

async function readAndroid({ serial, pkg, signal, options = {} }, execute) {
  if (!validSerial(serial) || typeof pkg !== 'string' || !/^[a-zA-Z][\w]*(?:\.[\w]+)+$/.test(pkg)) return null;
  const adb = execute ? null : executable();
  if (!adb && !execute) return null;
  const run = async args => {
    signal?.throwIfAborted();
    if (execute) return execute(args);
    const { stdout } = await runFile(adb, ['-H', '127.0.0.1', '-P', '5037', '-s', serial, ...args],
      { windowsHide: true, timeout: 6500, maxBuffer: 2_000_000, signal, encoding: 'utf8' });
    return stdout;
  };
  const focused = async () => {
    const windows = await run(['exec-out', 'dumpsys', 'window', 'windows']);
    const name = windows.match(/mCurrentFocus=Window\{[^\r\n}]*?\s([\w.]+)\//)?.[1];
    return name === pkg;
  };
  try {
    if ((await run(['get-state'])).trim() !== 'device' || !await focused()) return null;
    const xml = await run(['exec-out', 'uiautomator', 'dump', '/dev/tty']);
    if (!await focused()) return null;
    return parseTree(xml, pkg, options);
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}
module.exports = { readAndroid, validSerial, executable };

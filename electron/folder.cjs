const fs = require('node:fs/promises');
const path = require('node:path');

const MAX_READ_BYTES = 2 * 1024 * 1024;
const READ_CHARS = 20000;
const MAX_WRITE_CHARS = 400000;
const SKIP_DIRS = new Set(['node_modules', '.git', '$recycle.bin', 'system volume information']);
// Opened in a web tile; everything else on the allow list goes to its default app.
const WEB_TYPES = new Set(['.pdf', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg', '.html', '.htm', '.txt']);
// Only documents and media may be opened: a default app for .exe, .bat, .ps1, .js or .lnk would run code.
const APP_TYPES = new Set([
  '.txt', '.md', '.csv', '.tsv', '.json', '.xml', '.log', '.ini', '.yaml', '.yml', '.toml', '.rtf',
  '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.odt', '.ods', '.odp', '.wps', '.et', '.dps', '.pdf',
  '.png', '.jpg', '.jpeg', '.gif', '.bmp', '.webp', '.svg', '.tif', '.tiff', '.heic',
  '.mp3', '.wav', '.flac', '.m4a', '.aac', '.ogg', '.mp4', '.mkv', '.avi', '.mov', '.wmv', '.webm',
]);

const canOpen = name => { const ext = path.extname(name).toLowerCase(); return APP_TYPES.has(ext) || WEB_TYPES.has(ext); };

const inside = (root, target) => {
  const rel = path.relative(root, target);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
};

function decode(buffer) {
  const bytes = buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf ? buffer.subarray(3) : buffer;
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { return new TextDecoder('gbk').decode(bytes); }
}

// A folder the agent of one workspace may use. Every path it names is resolved inside the root,
// following symlinks and junctions, and files that were already there stay read-only.
class WorkspaceFolder {
  constructor(root) { this.root = root; this.created = new Map(); this.writing = new Set(); }

  static async open(directory) {
    const text = String(directory || '').trim();
    if (!text || !path.isAbsolute(text)) throw new Error('请选择一个文件夹。');
    const root = await fs.realpath(text).catch(() => { throw new Error('文件夹不存在。'); });
    if (!(await fs.stat(root)).isDirectory()) throw new Error('请选择一个文件夹。');
    return new WorkspaceFolder(root);
  }

  get name() { return path.basename(this.root) || this.root; }
  relative(target) { return path.relative(this.root, target).split(path.sep).join('/') || '.'; }

  lexical(rel) {
    const text = String(rel ?? '').trim() || '.';
    if (path.isAbsolute(text) || /^[a-z]:/i.test(text) || /^[\\/]{2}/.test(text)) throw new Error('只能用工作区文件夹里的相对路径。');
    if (text.includes('\0') || (process.platform === 'win32' && text.includes(':'))) throw new Error('请使用普通文件的相对路径。');
    const target = path.resolve(this.root, text);
    if (!inside(this.root, target)) throw new Error('路径超出了工作区文件夹。');
    return target;
  }
  async resolve(rel) {
    const target = this.lexical(rel);
    const real = await fs.realpath(target).catch(() => { throw new Error(`找不到 ${rel || '.'}。`); });
    if (!inside(this.root, real)) throw new Error('路径超出了工作区文件夹。');
    return real;
  }

  // A summary needs names only. Open a bounded stream to avoid enumerating
  // an entire large directory or issuing a stat for every path at task start.
  async entries(directory, limit, signal) {
    const entries = [];
    signal?.throwIfAborted();
    for await (const entry of await fs.opendir(directory)) {
      signal?.throwIfAborted();
      if (entries.length >= limit) return { entries, truncated: true };
      entries.push(entry);
    }
    return { entries, truncated: false };
  }

  async list(rel = '.', signal) {
    const directory = await this.resolve(rel);
    const { entries, truncated } = await this.entries(directory, 300, signal);
    const rows = [];
    for (let offset = 0; offset < entries.length; offset += 12) {
      signal?.throwIfAborted();
      rows.push(...await Promise.all(entries.slice(offset, offset + 12).map(async entry => {
        const full = path.join(directory, entry.name);
        const size = entry.isFile() ? (await fs.lstat(full).catch(() => null))?.size : undefined;
        return { name: entry.name, path: this.relative(full), type: entry.isDirectory() ? 'folder' : 'file', size };
      })));
    }
    rows.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name, 'zh-CN') : a.type === 'folder' ? -1 : 1));
    return { path: this.relative(directory), entries: rows, truncated };
  }

  // Never follow links while searching. Apply filters before the result cap.
  async find(query = '', limit = 200, signal, accept = () => true) {
    const q = String(query || '').trim().toLowerCase();
    signal?.throwIfAborted();
    const found = [], queue = [await this.resolve('.')];
    let visited = 0;
    for (let i = 0; i < queue.length && found.length < limit && visited < 20000; i++) {
      signal?.throwIfAborted();
      const directory = queue[i];
      const stream = await fs.opendir(directory).catch(() => null);
      if (!stream) continue;
      for await (const entry of stream) {
        signal?.throwIfAborted();
        if (++visited > 20000) break;
        if (entry.isSymbolicLink()) continue;
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) { if (!SKIP_DIRS.has(entry.name.toLowerCase())) queue.push(full); continue; }
        if (!entry.isFile() || !accept(entry.name)) continue;
        const relative = this.relative(full);
        if (q && !relative.toLowerCase().includes(q)) continue;
        found.push({ name: entry.name, path: relative });
        if (found.length >= limit) break;
      }
    }
    return found.sort((a, b) => a.path.localeCompare(b.path, 'zh-CN'));
  }

  async read(rel, offset = 0, signal) {
    const file = await this.resolve(rel);
    const stat = await fs.stat(file);
    if (stat.isDirectory()) throw new Error(`${rel} 是文件夹，用 list 查看。`);
    if (stat.size > MAX_READ_BYTES) throw new Error(`文件超过 2 MB，可以用 open 在应用里打开。`);
    const buffer = await fs.readFile(file, { signal });
    if (buffer.subarray(0, 8000).includes(0)) throw new Error('这不是文本文件，可以用 open 在拼贴里打开它。');
    const text = decode(buffer);
    const start = Math.max(0, Math.floor(Number(offset) || 0));
    const part = text.slice(start, start + READ_CHARS);
    return { path: this.relative(file), size: stat.size, chars: text.length, offset: start, text: part, next: start + part.length < text.length ? start + part.length : undefined };
  }

  async writablePath(rel, signal) {
    const target = this.lexical(rel);
    if (target === this.root) throw new Error('请给出文件名。');
    let parent = await fs.realpath(this.root);
    if (!inside(this.root, parent)) throw new Error('工作区文件夹已变化，请重新绑定。');
    // Check each existing component before creating descendants of it.
    for (const part of path.relative(this.root, path.dirname(target)).split(path.sep).filter(Boolean)) {
      signal?.throwIfAborted();
      const next = path.join(parent, part);
      await fs.mkdir(next).catch(error => { if (error.code !== 'EEXIST') throw error; });
      parent = await fs.realpath(next);
      if (!inside(this.root, parent)) throw new Error('路径超出了工作区文件夹。');
    }
    return path.join(parent, path.basename(target));
  }

  async write(rel, content, signal, ownerId = '') {
    if (typeof content !== 'string') throw new Error('请提供要写入的文字。');
    if (content.length > MAX_WRITE_CHARS) throw new Error('一次最多写入 40 万字。');
    signal?.throwIfAborted();
    const target = await this.writablePath(rel, signal);
    const key = process.platform === 'win32' ? target.toLowerCase() : target;
    if (this.writing.has(key)) throw new Error('另一个任务正在写入此文件，请使用其他文件名。');
    this.writing.add(key);
    try {
      signal?.throwIfAborted();
      let previous = this.created.get(key);
      const readOnly = () => new Error('已有的文件是只读的：每个分身只能修改它自己新建且未被替换的文件。');
      if (previous) {
        const entry = await fs.lstat(target).catch(error => {
          if (error.code !== 'ENOENT') throw error;
          return null;
        });
        if (!entry) { this.created.delete(key); previous = undefined; }
        else if (previous.ownerId !== ownerId || !entry.isFile()) throw readOnly();
      }
      // Exclusive creation also protects concurrent writers bound to the same root.
      // For edits check the open handle before modifying anything, without truncating on open.
      const bytes = Buffer.byteLength(content);
      let stat;
      const file = await fs.open(target, previous ? 'r+' : 'wx').catch(error => {
        if (['EEXIST', 'EISDIR'].includes(error.code)) throw readOnly();
        throw error;
      });
      try {
        if (previous) {
          const current = await file.stat({ bigint: true });
          if (!current.isFile() || current.nlink !== 1n || ['dev', 'ino', 'birthtimeNs', 'mtimeNs', 'size'].some(field => current[field] !== previous.stat[field])) throw readOnly();
          signal?.throwIfAborted();
        }
        await file.writeFile(content, 'utf8');
        if (previous) await file.truncate(bytes);
        stat = await file.stat({ bigint: true });
      } finally { await file.close(); }
      // Windows may defer the timestamp update until the handle closes.
      const closed = await fs.lstat(target, { bigint: true });
      if (closed.ino !== stat.ino || closed.dev !== stat.dev || !closed.isFile()) throw readOnly();
      this.created.set(key, { ownerId, stat: closed });
      return { path: this.relative(target), bytes, created: !previous };
    } finally { this.writing.delete(key); }
  }

  // How a file opens in a tile: 'web' or 'app'. Throws for anything that could run code.
  async openable(rel, mode = 'auto') {
    const file = await this.resolve(rel);
    if ((await fs.stat(file)).isDirectory()) throw new Error(`${rel} 是文件夹，不能打开。`);
    const ext = path.extname(file).toLowerCase();
    if (!APP_TYPES.has(ext) && !WEB_TYPES.has(ext)) throw new Error(`不能打开 ${ext || '无扩展名'} 文件：只能打开文档、图片和音视频。`);
    const kind = mode === 'web' || mode === 'app' ? mode : WEB_TYPES.has(ext) ? 'web' : 'app';
    if (kind === 'web' && !WEB_TYPES.has(ext)) throw new Error(`${ext} 文件不能在网页拼贴里打开。`);
    if (kind === 'app' && !APP_TYPES.has(ext)) throw new Error(`${ext} 文件只能在网页拼贴里打开。`);
    return { file, kind, name: path.basename(file) };
  }

  contains(target) { return inside(this.root, target); }

  async summary(limit = 40, signal) {
    const { entries, truncated } = await this.entries(await this.resolve('.'), 300, signal);
    const names = entries.slice(0, limit).map(entry => entry.isDirectory() ? entry.name + '/' : entry.name);
    return `"${this.name}" (${entries.length}${truncated ? '+' : ''} entries at the top level): ${names.join(', ') || '(empty)'}${entries.length > limit ? ', …' : ''}`;
  }
}

// Remembers which folder each workspace name was bound to, across restarts.
class FolderStore {
  constructor(directory) { this.file = path.join(directory, 'folders.json'); this.map = Object.create(null); this.queue = Promise.resolve(); }
  async load() {
    try { const data = JSON.parse(await fs.readFile(this.file, 'utf8')); if (data && typeof data === 'object' && !Array.isArray(data)) this.map = Object.assign(Object.create(null), data); }
    catch (error) { if (error.code !== 'ENOENT') console.warn('Folders could not be loaded:', error.message); }
  }
  get(name) { return typeof this.map[name] === 'string' ? this.map[name] : null; }
  set(name, root) {
    if (root) this.map[name] = root; else delete this.map[name];
    const data = JSON.stringify(this.map, null, 2);
    const job = this.queue.then(async () => {
      await fs.writeFile(this.file + '.tmp', data, 'utf8');
      await fs.rename(this.file + '.tmp', this.file);
    });
    this.queue = job.catch(() => {});
    return job;
  }
  rename(from, to) { const root = this.get(from); if (!root) return; delete this.map[from]; return this.set(to, root); }
}

module.exports = { WorkspaceFolder, FolderStore, WEB_TYPES, APP_TYPES, inside, canOpen };

const { spawn } = require('node:child_process');
const path = require('node:path');
const readline = require('node:readline');

const SCRIPT = path.join(__dirname, 'native', 'host.ps1').replace('app.asar' + path.sep, 'app.asar.unpacked' + path.sep);

// A long-lived PowerShell process with the Win32 helper compiled once; requests are answered in order, one line each.
class NativeHost {
  constructor(name = 'native') {
    this.name = name;
    this.child = null;
    this.ready = null;
    this.pending = new Map();
    this.seq = 0;
    this.tail = Promise.resolve();
    this.closed = false;
  }
  start() {
    if (this.ready) return this.ready;
    if (process.platform !== 'win32') return Promise.reject(new Error('窗口服务仅支持 Windows。'));
    this.ready = new Promise((resolve, reject) => {
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', this.name === 'uia' ? '-Mta' : '-Sta', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      this.child = child;
      let started = false, stderr = '';
      const timer = setTimeout(() => { if (!started) { child.kill(); reject(new Error('Windows 窗口服务启动超时。')); } }, 30000);
      child.stderr.on('data', data => { stderr = (stderr + data.toString('utf8')).slice(-4000); });
      readline.createInterface({ input: child.stdout }).on('line', line => {
        if (!started) { if (line.trim() === 'ready') { started = true; clearTimeout(timer); resolve(); } return; }
        let message;
        try { message = JSON.parse(Buffer.from(line, 'base64').toString('utf8')); } catch { return; }
        const job = this.pending.get(message.id);
        if (!job) return;
        this.pending.delete(message.id);
        clearTimeout(job.timer);
        if (message.ok) job.resolve(message.data); else job.reject(new Error(message.error || 'Windows 操作失败。'));
      });
      child.stdin.on('error', () => { if (this.child === child) child.kill(); });
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('exit', () => {
        clearTimeout(timer);
        if (this.child === child) { this.child = null; this.ready = null; }
        if (!started) reject(new Error(`Windows 窗口服务无法启动：${stderr.trim().split('\n').pop() || '未知错误'}`));
        for (const [id, job] of this.pending) {
          if (job.child !== child) continue;
          clearTimeout(job.timer);
          job.reject(new Error('Windows 窗口服务已退出。'));
          this.pending.delete(id);
        }
      });
    });
    this.ready.catch(() => { this.ready = null; });
    return this.ready;
  }
  // Keep waiting actions in JS until the host is idle. Its stdin cannot retract a queued click.
  call(action, args = {}, timeout = 15000, signal) {
    const run = this.tail.then(() => this.dispatch(action, args, timeout, signal));
    this.tail = run.catch(() => {});
    return run;
  }
  async dispatch(action, args, timeout, signal) {
    if (this.closed || signal?.aborted) throw new Error('任务已停止。');
    await this.start();
    if (this.closed || signal?.aborted || !this.child) throw new Error('任务已停止。');
    const id = ++this.seq;
    const child = this.child;
    // A UIA provider can stall while resolving a target. Cancel that isolated
    // process on takeover so it cannot perform a late write after resumption.
    let abort;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        // A stalled capture must not leave subsequent input waiting in the host pipe.
        // Never kill the layout host here; it owns the original desktop window placements.
        if (['io', 'uia'].includes(this.name) && this.child === child) { this.child = null; this.ready = null; child.kill(); }
        reject(new Error(`Windows 窗口服务响应超时（${this.name}/${action}）。`));
      }, timeout);
      this.pending.set(id, { child, resolve, reject, timer });
      if (this.name === 'uia' && signal) {
        abort = () => {
          if (!this.pending.delete(id)) return;
          clearTimeout(timer);
          if (this.child === child) { this.child = null; this.ready = null; child.kill(); }
          reject(new Error('控件操作已取消，请重新读取。'));
        };
        signal.addEventListener('abort', abort, { once: true });
      }
      child.stdin.write(Buffer.from(JSON.stringify({ ...args, id, action })).toString('base64') + '\n');
    }).finally(() => { if (abort) signal.removeEventListener('abort', abort); });
  }
  close() {
    this.closed = true;
    const child = this.child;
    if (!child) return;
    this.child = null;
    this.ready = null;
    child.stdin.end();
    setTimeout(() => child.kill(), 1500).unref();
  }
}

module.exports = { NativeHost };

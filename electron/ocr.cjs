const path = require('node:path');

// One lazy worker for all tiles. Only the captured pixels and bundled models enter it.
let worker;
let queue = Promise.resolve();
let idle;
let closed = false;

function release() {
  clearTimeout(idle);
  const current = worker;
  worker = undefined;
  current?.then(w => w.terminate()).catch(() => {});
}

function shutdown() {
  closed = true;
  release();
}

async function startWorker() {
  const { createWorker, OEM, PSM } = require('tesseract.js');
  // Node workers need real paths outside Electron's archive.
  const unpack = file => file.replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
  const workerPath = unpack(require.resolve('tesseract.js/src/worker-script/node/index.js'));
  const langPath = unpack(path.join(__dirname, '..', 'dist', 'ocr'));
  const instance = await createWorker('chi_sim+eng', OEM.LSTM_ONLY, {
    workerPath, langPath, cacheMethod: 'none', errorHandler: () => {},
  });
  await instance.setParameters({ tessedit_pageseg_mode: PSM.SPARSE_TEXT, user_defined_dpi: '150' });
  return instance;
}

// Upscale small UI text locally while bounding the OCR workload. Keep the
// recognized dimensions for mapping line centers back onto the original tile.
function prepare(shot) {
  const pixels = Buffer.from(shot.dataUrl.split(',')[1], 'base64');
  const scale = Math.min(2, 2000 / Math.max(shot.width, shot.height));
  if (scale < 1.25 || !process.versions.electron) return { pixels, width: shot.width, height: shot.height };
  const image = require('electron').nativeImage.createFromBuffer(pixels);
  const resized = image.resize({ width: Math.round(shot.width * scale), quality: 'best' });
  return { pixels: resized.toPNG(), ...resized.getSize() };
}

function recognize(shot, signal, region) {
  const run = queue.then(async () => {
    if (closed || signal?.aborted) throw new Error('文字提取已取消。');
    clearTimeout(idle);
    let timer;
    try {
      worker ??= startWorker();
      const prepared = prepare(shot);
      const job = worker.then(w => w.recognize(prepared.pixels, {}, { blocks: true }));
      const { data } = await Promise.race([job, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('文字提取超时。')), 20000);
      })]);
      const lines = (data.blocks || []).flatMap(block => block.paragraphs.flatMap(p => p.lines));
      return formatLines(lines, prepared, region);
    } catch (error) {
      release();
      console.warn('Local OCR failed:', error);
      throw new Error('本地 OCR 失败，请尝试缩小区域或选择图片。');
    } finally {
      clearTimeout(timer);
      if (worker) idle = setTimeout(release, 120000).unref();
    }
  });
  queue = run.catch(() => {});
  if (!signal) return run;
  return new Promise((resolve, reject) => {
    const cancel = () => reject(new Error('文字提取已取消。'));
    if (signal.aborted) return cancel();
    signal.addEventListener('abort', cancel, { once: true });
    run.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel));
  });
}

function formatLines(lines, shot, region = { x: 0, y: 0, width: 1000, height: 1000 }) {
  const rows = [];
  for (const line of lines) {
    const text = line.text.trim().replace(/\s+/g, ' ').replace(/(?<=\p{Script=Han}) (?=\p{Script=Han})/gu, '');
    if (!text || line.confidence < 25) continue;
    const { x0, x1, y0, y1 } = line.bbox;
    const x = Math.round(region.x + (x0 + x1) / 2 / shot.width * region.width);
    const y = Math.round(region.y + (y0 + y1) / 2 / shot.height * region.height);
    rows.push(`${x},${y} ${line.confidence < 60 ? '?' : ''}${text}`);
  }
  return rows;
}

module.exports = { recognize, formatLines, shutdown };

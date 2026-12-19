import { extractFile } from '@electron/asar';
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';

const pkg = JSON.parse(await readFile('package.json', 'utf8'));
const target = path.join(pkg.build.directories.output, 'win-unpacked');
const asar = path.join(target, 'resources', 'app.asar');
const launcher = await readFile('启动coco.cmd', 'utf8');
const entry = launcher.match(/if exist "(release\\[^"]+\.exe)"/i);
assert.equal(path.resolve(entry[1]), path.resolve(target, 'coco.exe'));
assert.ok((await stat(entry[1])).isFile());
assert.equal(JSON.parse(extractFile(asar, 'package.json')).version, pkg.version);
for (const dir of ['dist', 'electron']) {
  for (const file of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!file.isFile()) continue;
    const name = path.relative(process.cwd(), path.join(file.parentPath, file.name));
    const bytes = await readFile(name);
    assert.ok(bytes.equals(extractFile(asar, name)), 'Stale packaged file: ' + name);
  }
}
const metadata = JSON.parse(extractFile(asar, 'dist/build-info.json'));
for (const file of ['tesseract.js/src/worker-script/node/index.js', 'tesseract.js-core/tesseract-core.wasm',
  'tesseract.js-core/tesseract-core-simd.wasm']) {
  assert.ok((await stat(path.join(asar + '.unpacked', 'node_modules', file))).isFile(), 'Missing OCR runtime: ' + file);
}
assert.equal(metadata.version, pkg.version);
console.log('Verified launch target and packaged runtime:', target, metadata);

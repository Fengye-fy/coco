import { extractFile } from '@electron/asar';
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';

const pkg = JSON.parse(await readFile('package.json', 'utf8'));
// A staged build can be checked before changing what the user's launcher opens.
const target = path.join(process.argv[2] || pkg.build.directories.output, 'win-unpacked');
const asar = path.join(target, 'resources', 'app.asar');
const launcher = await readFile('启动coco.cmd', 'utf8');
const entry = launcher.match(/if exist "(release\\[^"]+\.exe)"/i);
assert.equal(path.resolve(entry[1]), path.resolve(pkg.build.directories.output, 'win-unpacked', 'coco.exe'));
assert.ok((await stat(path.join(target, 'coco.exe'))).isFile());
assert.equal(JSON.parse(extractFile(asar, 'package.json')).version, pkg.version);
assert.ok((await readFile(path.join(target, 'coco使用说明.md'))).equals(await readFile('coco使用说明.md')), 'Missing or outdated user guide');
assert.ok(extractFile(asar, path.join('node_modules', 'sax', 'lib', 'sax.js')).length > 0, 'Missing Android XML reader');
for (const file of ['host.ps1', 'uia.cs']) {
  const rel = path.join('electron', 'native', file);
  const unpacked = await readFile(path.join(asar + '.unpacked', rel));
  assert.ok(unpacked.equals(await readFile(rel)), 'Missing or outdated unpacked native helper: ' + file);
}
for (const dir of ['dist', 'electron']) {
  for (const file of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!file.isFile()) continue;
    const name = path.relative(process.cwd(), path.join(file.parentPath, file.name));
    const bytes = await readFile(name);
    assert.ok(bytes.equals(extractFile(asar, name)), 'Stale packaged file: ' + name);
  }
}
const metadata = JSON.parse(extractFile(asar, path.join('dist', 'build-info.json')));
for (const file of ['tesseract.js/src/worker-script/node/index.js', 'tesseract.js-core/tesseract-core.wasm',
  'tesseract.js-core/tesseract-core-simd.wasm']) {
  assert.ok((await stat(path.join(asar + '.unpacked', 'node_modules', file))).isFile(), 'Missing OCR runtime: ' + file);
}
assert.equal(metadata.version, pkg.version);
console.log('Verified launcher configuration and packaged runtime:', target, metadata);

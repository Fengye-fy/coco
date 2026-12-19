import './prepare-ocr.mjs';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';

const { version } = JSON.parse(await readFile('package.json', 'utf8'));
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
let revision = 'source', modified = false;
try {
  revision = git('rev-parse', '--short=12', 'HEAD');
  modified = Boolean(git('status', '--porcelain'));
} catch { /* Building from an exported source archive. */ }
await writeFile('dist/build-info.json', JSON.stringify({ version, revision, modified, builtAt: new Date().toISOString() }, null, 2));

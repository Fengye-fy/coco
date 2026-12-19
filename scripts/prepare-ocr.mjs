import { mkdir, copyFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
await mkdir('dist/ocr', { recursive: true });
for (const code of ['chi_sim', 'eng']) {
  const file = code + '.traineddata.gz';
  await copyFile(require.resolve(`@tesseract.js-data/${code}/4.0.0_best_int/${file}`), 'dist/ocr/' + file);
}

import { build } from 'esbuild';
import { mkdir, copyFile, cp, rm, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
await mkdir('dist/renderer', { recursive: true });
// 清理已移除的独立浏览器窗口产物与旧分片，避免增量构建继续打入旧文件。
await Promise.all([
  ...['dist/browser-preload.cjs', 'dist/renderer/browser.js', 'dist/renderer/browser.html', 'dist/renderer/browser.css'].map(file => rm(file, { force: true })),
  rm('dist/renderer/chunks', { recursive: true, force: true }),
]);
await build({ entryPoints: ['apps/desktop/src/main/index.ts'], bundle: true, platform: 'node', format: 'cjs', outfile: 'dist/main.cjs', external: ['electron'], minify: true, sourcemap: true });
await build({ entryPoints: ['apps/desktop/src/main/runtime-prewarm-worker.ts'], bundle: true, platform: 'node', format: 'cjs', outfile: 'dist/runtime-prewarm-worker.cjs', external: ['electron'], minify: true, sourcemap: true });
await build({ entryPoints: ['apps/desktop/src/main/operation-manual-worker.ts'], bundle: true, platform: 'node', format: 'cjs', outfile: 'dist/operation-manual-worker.cjs', external: ['electron'], minify: true, sourcemap: true });
await build({ entryPoints: ['apps/desktop/src/preload/index.ts'], bundle: true, platform: 'node', format: 'cjs', outfile: 'dist/preload.cjs', external: ['electron'], minify: true });
await build({ entryPoints: { renderer: 'apps/desktop/src/renderer/main.tsx' }, bundle: true, platform: 'browser', format: 'esm', splitting: true, outdir: 'dist/renderer', chunkNames: 'chunks/[name]-[hash]', minify: true, define: { 'process.env.NODE_ENV': '"production"' } });
// 合并懒加载 JS 分片伴随生成的 CSS，避免 ESM 动态导入时样式未加载导致二级面板无样式。
const chunksDir = 'dist/renderer/chunks';
const chunkFiles = await readdir(chunksDir).catch(() => []);
const chunkCssFiles = chunkFiles.filter(name => name.endsWith('.css')).sort();
if (chunkCssFiles.length) {
  const baseCss = await readFile('dist/renderer/renderer.css', 'utf8');
  const extraCss = await Promise.all(chunkCssFiles.map(name => readFile(path.join(chunksDir, name), 'utf8')));
  await writeFile('dist/renderer/renderer.css', [baseCss, ...extraCss].join('\n'), 'utf8');
  await Promise.all(chunkCssFiles.map(name => rm(path.join(chunksDir, name), { force: true })));
}
await copyFile('apps/desktop/src/renderer/index.html', 'dist/renderer/index.html');
await cp('apps/desktop/resources/branding', 'dist/renderer/assets', { recursive: true });

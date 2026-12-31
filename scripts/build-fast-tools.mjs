import { copyFile, mkdir, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const rustRoot = path.resolve('.runtime-build/rust');
const cargoHome = path.join(rustRoot, 'cargo');
const rustupHome = path.join(rustRoot, 'rustup');
const cargoBin = path.join(cargoHome, 'bin');
const manifestPath = path.resolve('native/jg-fast-tools/Cargo.toml');
const targetBinary = path.resolve('native/jg-fast-tools/target/release/jg-fast-tools.exe');
const runtimeDestDir = path.resolve('apps/desktop/resources/runtime/jg-fast-tools');
const runtimeDest = path.join(runtimeDestDir, 'jg-fast-tools.exe');

const cargoExe = existsSync(path.join(cargoBin, 'cargo.exe')) ? path.join(cargoBin, 'cargo.exe') : 'cargo';
const env = {
  ...process.env,
  ...(existsSync(cargoHome) ? { CARGO_HOME: cargoHome } : {}),
  ...(existsSync(rustupHome) ? { RUSTUP_HOME: rustupHome } : {}),
  ...(existsSync(cargoBin) ? { PATH: `${cargoBin}${path.delimiter}${process.env.PATH ?? ''}` } : {}),
};

const result = spawnSync(cargoExe, ['build', '--release', '--offline', '--manifest-path', manifestPath], {
  env,
  stdio: 'inherit',
  windowsHide: true,
});
if (result.status !== 0) {
  throw new Error(`jg-fast-tools 构建失败（退出码 ${result.status ?? 'unknown'}）`);
}
if (!existsSync(targetBinary)) {
  throw new Error(`未找到构建产物：${targetBinary}`);
}

const napiManifestPath = path.resolve('native/jg-fast-napi/Cargo.toml');
const napiTargetDll = path.resolve('native/jg-fast-napi/target/release/jg_fast_napi.dll');
const napiDest = path.join(runtimeDestDir, 'jg_fast_napi.node');

await mkdir(runtimeDestDir, { recursive: true });
await copyFile(targetBinary, runtimeDest);
const info = await stat(runtimeDest);
console.log(`已构建并部署 jg-fast-tools.exe (${(info.size / 1024).toFixed(1)} KiB) -> ${runtimeDest}`);

if (existsSync(napiManifestPath)) {
  const napiRes = spawnSync(cargoExe, ['build', '--release', '--offline', '--manifest-path', napiManifestPath], {
    env,
    stdio: 'inherit',
    windowsHide: true,
  });
  if (napiRes.status !== 0) {
    throw new Error(`jg-fast-napi 构建失败（退出码 ${napiRes.status ?? 'unknown'}）`);
  }
  if (!existsSync(napiTargetDll)) {
    throw new Error(`未找到 N-API 构建产物：${napiTargetDll}`);
  }
  await copyFile(napiTargetDll, napiDest);
  const napiInfo = await stat(napiDest);
  console.log(`已构建并部署 jg_fast_napi.node (${(napiInfo.size / 1024).toFixed(1)} KiB) -> ${napiDest}`);
}

import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createReadStream, existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { validateWindowsX64Executable } from './windows-executable.mjs';

const sdkVersion = '0.1.24';
const sidecarCrateDir = path.resolve('native', 'jg-antigravity-sidecar');
const sidecarReleaseBin = path.join(sidecarCrateDir, 'target', 'release', 'jg-antigravity-sidecar.exe');
const cargoHome = path.resolve('.runtime-build', 'rust', 'cargo');
const rustupHome = path.resolve('.runtime-build', 'rust', 'rustup');
const cargoBin = path.join(cargoHome, 'bin', 'cargo.exe');
const cachedHarnessPath = path.resolve('.runtime-build', 'antigravity-downloads', 'localharness.exe');

async function digest(filename) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filename)) hash.update(chunk);
  return hash.digest('hex');
}

function run(executable, args, options = {}) {
  const result = spawnSync(executable, args, { windowsHide: true, encoding: 'utf8', timeout: 15 * 60 * 1000, ...options });
  if (result.error || result.status !== 0) throw new Error(result.error?.message || result.stderr || `进程退出 ${result.status}`);
  return result.stdout;
}

async function scan(root, directory = root) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const filename = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await scan(root, filename));
    else if (entry.isFile()) files.push({ path: path.relative(root, filename).replaceAll('\\', '/'), sha256: await digest(filename) });
    else throw new Error(`Antigravity 包中包含非普通资源 ${filename}`);
  }
  return files;
}

function buildRustSidecar() {
  if (existsSync(sidecarReleaseBin)) return sidecarReleaseBin;
  const cargo = existsSync(cargoBin) ? cargoBin : 'cargo';
  const env = {
    ...process.env,
    ...(existsSync(cargoHome) ? { CARGO_HOME: cargoHome } : {}),
    ...(existsSync(rustupHome) ? { RUSTUP_HOME: rustupHome } : {}),
  };
  run(cargo, ['build', '--release', '--offline', '--manifest-path', path.join(sidecarCrateDir, 'Cargo.toml')], { env, stdio: 'inherit' });
  if (!existsSync(sidecarReleaseBin)) throw new Error(`未找到编译产物 ${sidecarReleaseBin}`);
  return sidecarReleaseBin;
}

async function resolveLocalHarness(existingTarget) {
  const candidates = [
    path.join(existingTarget, 'localharness.exe'),
    cachedHarnessPath,
    path.join(existingTarget, 'python', 'Lib', 'site-packages', 'google', 'antigravity', 'bin', 'localharness.exe'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      await mkdir(path.dirname(cachedHarnessPath), { recursive: true });
      if (path.resolve(candidate).toLowerCase() !== cachedHarnessPath.toLowerCase()) {
        await copyFile(candidate, cachedHarnessPath);
      }
      return cachedHarnessPath;
    }
  }
  throw new Error('未找到 localharness.exe（请先准备 .runtime-build/antigravity-downloads/localharness.exe）');
}

export async function stageAntigravity(runtimeRoot) {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Antigravity 打包需要 Windows x64 构建主机');
  const target = path.join(runtimeRoot, 'antigravity_sdk');
  const temporary = path.join(runtimeRoot, `antigravity-sdk-build-${randomUUID()}`);
  if (path.dirname(target) !== runtimeRoot || path.dirname(temporary) !== runtimeRoot) throw new Error('Antigravity 资源目录无效');

  const sidecarSrc = buildRustSidecar();
  const harnessSrc = await resolveLocalHarness(target);

  try {
    await mkdir(temporary, { recursive: true });
    const sidecarDst = path.join(temporary, 'jg-antigravity-sidecar.exe');
    const harnessDst = path.join(temporary, 'localharness.exe');
    await copyFile(sidecarSrc, sidecarDst);
    await copyFile(harnessSrc, harnessDst);
    validateWindowsX64Executable(await readFile(sidecarDst));
    validateWindowsX64Executable(await readFile(harnessDst));
    if (run(sidecarDst, ['--probe'], { cwd: temporary }).trim() !== sdkVersion) {
      throw new Error('内置 Rust Antigravity Sidecar 启动或版本校验失败');
    }
    const files = await scan(temporary);
    await writeFile(path.join(temporary, 'manifest.json'), JSON.stringify({
      runtimeId: 'antigravity_sdk',
      runtimeVersion: sdkVersion,
      buildNumber: `rust-${sdkVersion}`,
      license: 'Apache-2.0',
      source: 'native/jg-antigravity-sidecar',
      protocol: 'jinggong-sidecar-jsonl-1',
      capabilitiesVersion: 1,
      files,
    }, null, 2));
    await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    for (let retry = 0; ; retry++) {
      try { await rename(temporary, target); break; }
      catch (error) {
        if (retry === 7 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
        await delay(250 * (retry + 1));
      }
    }
    console.log(`已准备内置 Antigravity Rust Sidecar ${sdkVersion}（零 Python 依赖）`);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
  return { path: 'antigravity_sdk', manifest: 'antigravity_sdk/manifest.json', runtimeVersion: sdkVersion };
}

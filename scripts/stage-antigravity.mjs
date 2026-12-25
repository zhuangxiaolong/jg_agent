import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import { copyFile, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { validateWindowsX64Executable } from './windows-executable.mjs';

const pythonVersion = '3.13.17';
const sdkVersion = '0.1.24';
const pythonZip = `python-${pythonVersion}-embed-amd64.zip`;
const sdkWheel = `google_antigravity-${sdkVersion}-py3-none-win_amd64.whl`;
const downloadRoot = path.resolve('.runtime-build', 'antigravity-downloads');
const buildPython = process.env.JINGGONG_BUILD_PYTHON || 'python';

async function digest(filename) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filename)) hash.update(chunk);
  return hash.digest('hex');
}

async function download(filename, url, sha256) {
  const target = path.join(downloadRoot, filename);
  if (await digest(target).catch(() => '') === sha256) return target;
  const temporary = `${target}.${randomUUID()}.tmp`;
  const signal = AbortSignal.timeout(15 * 60 * 1000);
  const response = await fetch(url, { redirect: 'error', signal });
  if (!response.ok || !response.body) throw new Error(`下载 ${filename} 失败（HTTP ${response.status}）`);
  try {
    await pipeline(Readable.fromWeb(response.body), createWriteStream(temporary, { flags: 'wx' }), { signal });
    if (await digest(temporary) !== sha256) throw new Error(`${filename} SHA256 校验失败`);
    await rename(temporary, target);
  } finally { await rm(temporary, { force: true }); }
  return target;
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

export async function stageAntigravity(runtimeRoot) {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Antigravity 打包需要 Windows x64 构建主机');
  await mkdir(downloadRoot, { recursive: true });
  const [pythonArchive, wheel] = await Promise.all([
    download(pythonZip, `https://www.python.org/ftp/python/${pythonVersion}/${pythonZip}`, '9e35319bffedab8b36ad44d8f377cb4f1733bcec257a0b6d04d94f01486ddb38'),
    download(sdkWheel, 'https://files.pythonhosted.org/packages/37/63/de80a45b2fad18f5e97cfc12a25436b6498669fe5eb8c6694e386b48d6d8/google_antigravity-0.1.24-py3-none-win_amd64.whl', 'cc2d2af2cbc260d9a9f6c95e7b844185dad29b44760c1e3884d2cb001f55adb8'),
  ]);
  const target = path.join(runtimeRoot, 'antigravity_sdk');
  const temporary = path.join(runtimeRoot, `antigravity-sdk-build-${randomUUID()}`);
  if (path.dirname(target) !== runtimeRoot || path.dirname(temporary) !== runtimeRoot) throw new Error('Antigravity 资源目录无效');
  const pythonRoot = path.join(temporary, 'python');
  const requirements = path.resolve('runtime', 'antigravity', 'requirements-win-x64.txt');
  try {
    await mkdir(pythonRoot, { recursive: true });
    run(buildPython, ['-m', 'zipfile', '-e', pythonArchive, pythonRoot]);
    const python = path.join(pythonRoot, 'python.exe');
    validateWindowsX64Executable(await readFile(python));
    await writeFile(path.join(pythonRoot, 'python313._pth'), 'python313.zip\n.\nimport site\n');
    run(buildPython, ['-m', 'pip', '--isolated', 'install', '--disable-pip-version-check', '--index-url', 'https://pypi.org/simple',
      '--target', path.join(pythonRoot, 'Lib', 'site-packages'), '--python-version', '3.13', '--platform', 'win_amd64', '--abi', 'cp313',
      '--only-binary=:all:', '--no-deps', '--no-compile', '--require-hashes', '--find-links', path.dirname(wheel), '-r', requirements], { stdio: 'inherit' });
    // Sidecar 以 -B 启动不会写字节码；构建期用内置 Python 预编译 site-packages（unchecked-hash 不依赖安装后的 mtime），
    // 实测每次 Sidecar 冷启动导入从约 1.15s 降到约 0.87s。Sidecar 自身脚本不预编译，避免源码更新后命中旧字节码。
    run(python, ['-m', 'compileall', '-q', '-j', '0', '--invalidation-mode', 'unchecked-hash', path.join(pythonRoot, 'Lib', 'site-packages')]);
    const sidecar = path.join(temporary, 'sidecar.py');
    await copyFile(path.resolve('runtime', 'antigravity', 'sidecar.py'), sidecar);
    await copyFile(path.resolve('runtime', 'antigravity', 'sse_proxy.py'), path.join(temporary, 'sse_proxy.py'));
    if (run(python, ['-B', sidecar, '--probe'], { cwd: temporary }).trim() !== sdkVersion) throw new Error('内置 Antigravity SDK 启动或版本校验失败');
    const files = await scan(temporary);
    await writeFile(path.join(temporary, 'manifest.json'), JSON.stringify({
      runtimeId: 'antigravity_sdk', runtimeVersion: sdkVersion, buildNumber: pythonVersion, license: 'Apache-2.0',
      source: 'https://pypi.org/project/google-antigravity/', protocol: 'jinggong-sidecar-jsonl-1', capabilitiesVersion: 1,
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
    console.log(`已准备内置 Antigravity SDK ${sdkVersion} / Python ${pythonVersion}`);
  } finally { await rm(temporary, { recursive: true, force: true }); }
  return { path: 'antigravity_sdk', manifest: 'antigravity_sdk/manifest.json', runtimeVersion: sdkVersion, pythonVersion };
}

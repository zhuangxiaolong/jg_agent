import path from 'node:path';
import { cp, mkdir, readFile, writeFile, readdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { validateWindowsX64Executable } from './windows-executable.mjs';
import { stageAntigravity } from './stage-antigravity.mjs';

const codexSource = path.resolve('node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc');
const runtimeRoot = path.resolve('apps/desktop/resources/runtime');
const codexTarget = path.resolve('apps/desktop/resources/runtime/codex');
const claudeSource = path.resolve('node_modules/@anthropic-ai/claude-agent-sdk-win32-x64/claude.exe');
const claudeTarget = path.resolve(runtimeRoot, 'claude_agent_sdk');
const pkg = JSON.parse(await readFile('node_modules/@openai/codex/package.json', 'utf8'));
if (pkg.version !== '0.180.0' || pkg.license !== 'Apache-2.0') throw new Error('运行时版本或许可证与锁定值不符');

const claudeSdkPackage = JSON.parse(await readFile('node_modules/@anthropic-ai/claude-agent-sdk/package.json', 'utf8'));
const lockfile = JSON.parse(await readFile('package-lock.json', 'utf8'));
const lockedClaudeBinary = lockfile.packages?.['node_modules/@anthropic-ai/claude-agent-sdk-win32-x64'];
if (claudeSdkPackage.version !== '0.3.358'
  || claudeSdkPackage.optionalDependencies?.['@anthropic-ai/claude-agent-sdk-win32-x64'] !== claudeSdkPackage.version
  || lockedClaudeBinary?.version !== claudeSdkPackage.version
  || !existsSync(claudeSource)) {
  throw new Error('Claude SDK 与 Windows x64 native binary 缺失或版本不匹配');
}
const claudeSdkManifest = JSON.parse(await readFile('node_modules/@anthropic-ai/claude-agent-sdk/manifest.json', 'utf8'));
if (claudeSdkManifest.version !== claudeSdkPackage.claudeCodeVersion) throw new Error('Claude SDK manifest 与锁定的 Claude Code Binary 版本不匹配');
const claudeBinary = await readFile(claudeSource);
validateWindowsX64Executable(claudeBinary);
if (process.platform === 'win32') {
  const probe = spawnSync(claudeSource, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  if (probe.error || probe.status !== 0 || probe.stdout.trim() !== `${claudeSdkPackage.claudeCodeVersion} (Claude Code)`) {
    throw new Error(`Claude Binary 启动校验失败，请重新安装锁定的 native 包：${probe.error?.message ?? probe.stderr?.trim() ?? '版本不匹配'}`);
  }
}


// 清理已退役或旧版重复的 Runtime 残留目录，避免被 electron-builder 误打进安装包。
for (const legacyDir of ['jinggong', 'codex-resources', 'codex-path']) {
  const legacyPath = path.join(runtimeRoot, legacyDir);
  if (existsSync(legacyPath)) {
    await rm(legacyPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    console.log(`已清理残留运行时目录：${legacyDir}`);
  }
}
// Copy into existing destinations without clearing user or previously staged resources.
await mkdir(codexTarget, { recursive: true });
await cp(codexSource, codexTarget, { recursive: true });
await cp('node_modules/@openai/codex/README.md', path.join(codexTarget, 'README.md'));
for (const [name, expected] of [
  ['LICENSE', 'd17f227e4df5da1600391338865ce0f3055211760a36688f816941d58232d8dc'],
  ['NOTICE', '9d71575ecfd9a843fc1677b0efb08053c6ba9fd686a0de1a6f5382fd3c220915'],
]) {
  const content = await readFile(path.join('installer/licenses', `codex-${name}`));
  if (createHash('sha256').update(content).digest('hex') !== expected) throw new Error(`Codex ${name} 校验失败`);
  await writeFile(path.join(codexTarget, name), content);
}

async function scan(directory, relative = '') {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const absolute = path.join(directory, entry.name);
    const file = path.join(relative, entry.name).replaceAll('\\', '/');
    if (entry.isDirectory()) files.push(...await scan(absolute, file));
    else if (file !== 'manifest.json') files.push({ path: file, sha256: createHash('sha256').update(await readFile(absolute)).digest('hex') });
  }
  return files;
}

const codexFiles = await scan(codexTarget);
await writeFile(path.join(codexTarget, 'manifest.json'), JSON.stringify({ runtimeId: 'codex', runtimeVersion: pkg.version, buildNumber: pkg.version, license: pkg.license, source: 'https://registry.npmjs.org/@openai/codex', protocol: 'app-server-stdio-jsonl', capabilitiesVersion: 5, sandbox: 'unverified', files: codexFiles }, null, 2));

await mkdir(path.join(claudeTarget, 'bin'), { recursive: true });
await writeFile(path.join(claudeTarget, 'bin', 'claude.exe'), claudeBinary);
const claudeFiles = [{ path: 'bin/claude.exe', sha256: createHash('sha256').update(claudeBinary).digest('hex') }];
await writeFile(path.join(claudeTarget, 'manifest.json'), JSON.stringify({
  runtimeId: 'claude_agent_sdk',
  runtimeVersion: claudeSdkPackage.claudeCodeVersion,
  sdkVersion: claudeSdkPackage.version,
  upstreamCommit: claudeSdkManifest.commit,
  binarySize: claudeBinary.length,
  capabilitiesVersion: 5,
  sandbox: 'unverified',
  files: claudeFiles,
}, null, 2));

const fastToolsSource = path.resolve('native/jg-fast-tools/target/release/jg-fast-tools.exe');
const fastToolsTargetDir = path.resolve(runtimeRoot, 'jg-fast-tools');
const fastToolsTarget = path.join(fastToolsTargetDir, 'jg-fast-tools.exe');
let fastToolsMeta;
if (existsSync(fastToolsSource)) {
  await mkdir(fastToolsTargetDir, { recursive: true });
  const fastToolsBuf = await readFile(fastToolsSource);
  validateWindowsX64Executable(fastToolsBuf);
  await writeFile(fastToolsTarget, fastToolsBuf);
  const napiSource = path.resolve('native/jg-fast-napi/target/release/jg_fast_napi.dll');
  const napiTarget = path.join(fastToolsTargetDir, 'jg_fast_napi.node');
  let napiMeta;
  if (existsSync(napiSource)) {
    const napiBuf = await readFile(napiSource);
    await writeFile(napiTarget, napiBuf);
    napiMeta = {
      path: 'jg-fast-tools/jg_fast_napi.node',
      version: '0.1.0',
      size: napiBuf.length,
      sha256: createHash('sha256').update(napiBuf).digest('hex'),
    };
  }
  fastToolsMeta = {
    path: 'jg-fast-tools/jg-fast-tools.exe',
    version: '0.3.0',
    size: fastToolsBuf.length,
    sha256: createHash('sha256').update(fastToolsBuf).digest('hex'),
    ...(napiMeta ? { napi: napiMeta } : {}),
  };
}

const antigravity_sdk = await stageAntigravity(runtimeRoot);
const runtimeManifest = {
  schemaVersion: 1,
  runtimes: {
    antigravity_sdk,
    codex: { path: 'codex', manifest: 'codex/manifest.json', runtimeVersion: pkg.version },
    claude_agent_sdk: { path: 'claude_agent_sdk', manifest: 'claude_agent_sdk/manifest.json', runtimeVersion: claudeSdkPackage.claudeCodeVersion, sdkVersion: claudeSdkPackage.version },
  },
  ...(fastToolsMeta ? { helpers: { jgFastTools: fastToolsMeta } } : {}),
};
await writeFile(path.resolve('apps/desktop/resources/runtime/runtime-manifest.json'), JSON.stringify(runtimeManifest, null, 2));
console.log(`已准备两类 Runtime 资源：Codex ${pkg.version}，Claude Agent SDK ${claudeSdkPackage.version} / Binary ${claudeSdkPackage.claudeCodeVersion}`);

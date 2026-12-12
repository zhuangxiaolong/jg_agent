import { createHash } from 'node:crypto';
import { access, readFile, rename, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const packageJson = JSON.parse(await readFile('package.json', 'utf8'));
const filename = `JinggongAgent-Setup-${packageJson.version}-x64.exe`;
const artifact = path.resolve('release', filename);
const normalizedVersion = packageJson.version.replace(/-(\d+\.\d+)$/, (_match, timestamp) =>
  `-${timestamp.split('.').map(part => String(Number(part))).join('.')}`);
const normalizedArtifact = path.resolve('release', `JinggongAgent-Setup-${normalizedVersion}-x64.exe`);
let artifactExists = true;
try { await access(artifact); } catch (error) { if (error.code === 'ENOENT') artifactExists = false; else throw error; }
if (artifact !== normalizedArtifact && !artifactExists) {
  await rename(normalizedArtifact, artifact);
  await rename(`${normalizedArtifact}.blockmap`, `${artifact}.blockmap`).catch(error => { if (error.code !== 'ENOENT') throw error; });
  const latestFile = path.resolve('release', 'latest.yml');
  const latest = await readFile(latestFile, 'utf8');
  await writeFile(latestFile, latest.replaceAll(path.basename(normalizedArtifact), filename));
}
const bytes = await readFile(artifact);
const signed = Boolean(process.env.CSC_LINK || process.env.WIN_CSC_LINK);
let signatureStatus = '未签名内部试用版';
if (signed) {
  execFileSync('signtool.exe', ['verify', '/pa', '/v', artifact], { stdio: 'inherit', windowsHide: true });
  signatureStatus = '签名有效';
}
const builtAt = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'medium', hourCycle: 'h23' }).format(new Date()).replace(' ', 'T') + '+08:00';
const manifest = {
  version: packageJson.version,
  file: path.basename(artifact),
  sha256: createHash('sha256').update(bytes).digest('hex'),
  signatureStatus,
  builtAt,
};
await writeFile(path.resolve('release', 'release-manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'w' });
console.log(`${signatureStatus}，SHA-256 ${manifest.sha256}`);

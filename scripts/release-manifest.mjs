import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const packageJson = JSON.parse(await readFile('package.json', 'utf8'));
const artifact = path.resolve('release', `JinggongAgent-Setup-${packageJson.version}-x64.exe`);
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

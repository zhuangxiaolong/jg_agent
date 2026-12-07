import { readFile, writeFile } from 'node:fs/promises';

const packagePath = new URL('../package.json', import.meta.url);
const lockPath = new URL('../package-lock.json', import.meta.url);
const packageJson = JSON.parse(await readFile(packagePath, 'utf8'));
const lockJson = JSON.parse(await readFile(lockPath, 'utf8'));
const timestamp = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
}).formatToParts(new Date()).reduce((parts, item) => ({ ...parts, [item.type]: item.value }), {});
const version = `${packageJson.version.split('-')[0]}-${timestamp.year}${timestamp.month}${timestamp.day}.${timestamp.hour}${timestamp.minute}${timestamp.second}x`;

packageJson.version = version;
lockJson.version = version;
lockJson.packages[''].version = version;

await writeFile(packagePath, `${JSON.stringify(packageJson, null, 2)}\n`);
await writeFile(lockPath, `${JSON.stringify(lockJson, null, 2)}\n`);
process.stdout.write(`本次构建版本：${version}\n`);

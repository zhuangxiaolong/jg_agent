import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';

// 固定到已通过 Windows 中转站验收的官方发布版本。
const digest = '734b2590ffa9b23b9f8a0e8328d9a74ed0daa9f46e6552c3abdc945827365235e4323d7d4d782c8e748d4653cba4763bef5b29c881c62e7022b2cf5ccee4d31d';
const size = 300578048;

export async function verifyAntigravityCli(dataRoot: string, configuredPath?: string): Promise<string> {
  const candidates = configuredPath ? [configuredPath] : [
    path.join(dataRoot, 'runtime', 'components', 'antigravity_cli', 'agy.exe'),
    ...(process.env.LOCALAPPDATA ? [path.join(process.env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe')] : []),
    ...(process.env.Path ?? process.env.PATH ?? '').split(path.delimiter).filter(path.isAbsolute).map(directory => path.join(directory, 'agy.exe')),
  ];
  let found = false;
  for (const candidate of new Set(candidates)) {
    const resolved = await realpath(candidate).catch(() => undefined);
    if (!resolved) continue;
    found = true;
    const file = await lstat(resolved);
    if (!file.isFile() || file.size !== size) continue;
    const hash = createHash('sha512');
    for await (const chunk of createReadStream(resolved)) hash.update(chunk);
    if (hash.digest('hex') === digest) return resolved;
  }
  if (found) throw new Error('AGY_CLI_VERSION_UNSUPPORTED：需要已验证的 Google 官方 Windows x64 CLI 1.5.30');
  throw new Error('AGY_CLI_NOT_FOUND：请安装官方 CLI 或在运行时设置中选择 agy.exe');
}

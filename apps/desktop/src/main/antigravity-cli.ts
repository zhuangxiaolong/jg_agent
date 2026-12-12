import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';

// 固定到已通过 Windows 中转站验收的官方发布版本。
const digest = '63eefc00e67f8ccde8a0d24abcb1af4a6ebb275f81391ffd2d6393f67048e5368b4bcfa3fcf8eeb73ab219a8ca4ac03fc56eae12ac1154f2507805cc9a0bd4ab';
const size = 297797400;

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
  if (found) throw new Error('AGY_CLI_VERSION_UNSUPPORTED：需要已验证的 Google 官方 Windows x64 CLI 1.5.29');
  throw new Error('AGY_CLI_NOT_FOUND：请安装官方 CLI 或在运行时设置中选择 agy.exe');
}

import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { migrateLegacyDataRoot, migrateLegacyWindowsShortcut } from '../apps/desktop/src/main/data-migration';

test('旧版数据目录迁移只补齐缺失文件并保留目标配置', async () => {
  const root = await mkdtemp(join(process.env.TEMP ?? process.env.TMP ?? '.', 'jinggong-data-migration-'));
  const legacy = join(root, 'legacy');
  const target = join(root, 'target');
  try {
    await mkdir(join(legacy, 'database'), { recursive: true });
    await mkdir(join(legacy, 'config'), { recursive: true });
    await writeFile(join(legacy, 'database', 'jinggong-agent.db'), 'legacy-db');
    await writeFile(join(legacy, 'config', 'model.json'), 'legacy-model');
    await mkdir(join(target, 'config'), { recursive: true });
    await writeFile(join(target, 'config', 'model.json'), 'current-model');
    const first = await migrateLegacyDataRoot({ targetRoot: target, legacyRoots: [legacy] });
    assert.equal(first.source, legacy);
    assert.ok(first.copied.includes(join('database', 'jinggong-agent.db')));
    assert.equal(await readFile(join(target, 'config', 'model.json'), 'utf8'), 'current-model');
    const second = await migrateLegacyDataRoot({ targetRoot: target, legacyRoots: [legacy] });
    assert.deepEqual(second.copied, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('只备份与当前应用标识冲突且目标已失效的旧 Electron 快捷方式', async () => {
  const root = await mkdtemp(join(process.env.TEMP ?? process.env.TMP ?? '.', 'jinggong-shortcut-migration-'));
  const programsDirectory = join(root, 'Start Menu', 'Programs');
  const dataRoot = join(root, 'data');
  const legacyTarget = join(root, 'Programs', '精工Agent', 'JinggongAgent.exe');
  const executable = join(root, 'Programs', 'JinggongAgent', 'JinggongAgent.exe');
  const appId = 'com.jinggong.agent';
  const legacyLink = join(programsDirectory, 'Electron.lnk');
  const currentLink = join(programsDirectory, '精工Agent.lnk');
  const legacy = { appUserModelId: 'another.electron.app', target: legacyTarget };
  const options = {
    programsDirectory, localAppData: root, dataRoot, executable, appId,
    readShortcut: (file: string) => file === legacyLink ? legacy : { appUserModelId: appId, target: executable },
  };
  try {
    await mkdir(programsDirectory, { recursive: true });
    await mkdir(join(root, 'Programs', '精工Agent'), { recursive: true });
    await writeFile(legacyLink, '旧快捷方式');
    await writeFile(currentLink, '当前快捷方式');
    assert.equal(await migrateLegacyWindowsShortcut(options), false);

    legacy.appUserModelId = appId;
    await writeFile(legacyTarget, '仍有效的旧版本');
    assert.equal(await migrateLegacyWindowsShortcut(options), false);
    await rm(legacyTarget);

    await rm(currentLink);
    assert.equal(await migrateLegacyWindowsShortcut(options), false);
    await writeFile(currentLink, '当前快捷方式');

    assert.equal(await migrateLegacyWindowsShortcut(options), true);
    const backupRoot = join(dataRoot, 'shortcut-backups');
    const [backup] = await readdir(backupRoot);
    assert.equal(await readFile(join(backupRoot, backup, 'Electron.lnk'), 'utf8'), '旧快捷方式');
    assert.deepEqual(await readdir(programsDirectory), ['精工Agent.lnk']);
    assert.equal(await migrateLegacyWindowsShortcut(options), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

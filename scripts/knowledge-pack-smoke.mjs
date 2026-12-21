import { _electron as electron, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, mkdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { tsImport } from 'tsx/esm/api';

const { LocalStore } = await tsImport('../packages/storage/src/index.ts', import.meta.url);
const data = await mkdtemp(path.join(tmpdir(), 'jinggong-knowledge-ui-'));
const dbFile = path.join(data, 'database', 'jinggong-agent.db');
await mkdir(path.dirname(dbFile), { recursive: true });
const store = await LocalStore.open(dbFile);
const file = path.join(data, '知识包验收.jinggongpack');
const now = new Date().toISOString();
for (const runtime of ['jinggong']) {
  const id = randomUUID();
  const workspacePath = path.join(data, 'sessions', id);
  await mkdir(workspacePath, { recursive: true });
  store.saveSession({ id, workMode: 'development', title: '历史会话 ' + runtime, workspacePath,
    runtimeKind: runtime, runtimeThreadId: 'legacy-thread', status: 'idle', model: '', createdAt: now });
  store.appendEvent({ id: randomUUID(), sessionId: id, type: 'message', text: '历史消息可查', createdAt: now });
}
store.saveKnowledgeSource({ id: 'ui-source', name: '知识包验收来源', kind: 'project_file', trust: 'user_confirmed', status: 'active', createdAt: now, updatedAt: now });
store.saveDocument({ id: 'ui-dict', name: '验收字典', kind: 'dictionary', system: '通用',
  content: 'PASS_STATION_UI,过站业务表', digest: 'a'.repeat(64), createdAt: now, enabled: true });
store.close();
const old = new DatabaseSync(dbFile);
try { old.exec('DROP TABLE evidence_records; PRAGMA user_version = 26'); }
finally { old.close(); }

const env = { ...process.env, JINGGONG_TEST_DATA: data };
delete env.ELECTRON_RUN_AS_NODE;
const app = await electron.launch({ ...(process.env.JINGGONG_TEST_EXE
  ? { executablePath: process.env.JINGGONG_TEST_EXE, args: [] } : { args: ['.'] }), env });
try {
  const page = await app.firstWindow();
  await expect(page.getByRole('heading', { name: '用量看板', exact: true })).toBeVisible({ timeout: 30000 });
  // 仅提供文件选择结果。界面、IPC、压缩包、哈希校验和 SQLite 全部走实际实现。
  await app.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath });
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filePath] });
  }, file);
  await page.getByRole('button', { name: '全局设置', exact: true }).click();
  await page.getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: '用量成本', exact: true }).click();
  await expect(page.getByRole('heading', { name: '用量与成本', exact: true })).toBeVisible();
  await expect(page.getByText('暂无用量记录。', { exact: true })).toBeVisible();
  await page.getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: '知识中心', exact: true }).click();
  await page.getByRole('button', { name: '导出知识包', exact: true }).click();
  await page.getByLabel('导出范围').selectOption('selected');
  await page.getByRole('checkbox', { name: '知识包验收来源' }).check();
  await page.getByRole('button', { name: '预估条数和大小', exact: true }).click();
  await expect(page.getByText(/知识来源 1.*预计/)).toBeVisible();
  await page.getByRole('button', { name: '选择保存位置', exact: true }).click();
  await expect(page.getByText(/已保存到.*知识包验收.jinggongpack/)).toBeVisible();
  assert.ok((await stat(file)).size > 0);
  await page.getByRole('button', { name: '导入知识包', exact: true }).click();
  await expect(page.getByText('重复（1）', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '确认导入', exact: true }).click();
  await expect(page.getByText(/已写入 0 项.*跳过 1 项/)).toBeVisible();
  await page.getByRole('button', { name: '关闭设置', exact: true }).click();
  for (const runtime of ['jinggong']) {
    await page.getByText('历史会话 ' + runtime, { exact: true }).first().click();
    await expect(page.getByText('历史消息可查', { exact: true })).toBeVisible();
    const switchButton = page.getByRole('button', { name: /该运行时已停用.*切换到 Claude Runtime/ });
    await expect(switchButton).toBeVisible();
    const before = await page.evaluate(async () => (await window.jinggong.bootstrap()).sessions.find(item => item.title.includes('历史会话') && item.runtimeThreadId)?.runtimeThreadId);
    assert.equal(before, 'legacy-thread');
    await switchButton.click();
    const selector = page.getByRole('combobox', { name: '当前会话运行时', exact: true });
    await expect(selector).toHaveValue('claude_agent_sdk');
    await expect(selector.locator('option')).toHaveCount(2);
    await expect(page.getByText('历史消息可查', { exact: true })).toBeVisible();
  }
  const retiredBlocked = await page.evaluate(() => Promise.all(['jinggong']
    .map(runtimeKind => window.jinggong.createSession({ workMode: 'development', runtimeKind }).then(() => false, () => true))));
  assert.deepEqual(retiredBlocked, [true]);
  if (process.env.JINGGONG_TEST_CONTEXT === '1') {
    const result = await page.evaluate(() => window.jinggong.context.query({ text: 'PASS_STATION_UI' }));
    assert.equal(result.hits[0].kind, 'business_dictionary');
    const source = result.hits[0].id;
    // 用本地协议响应检查注入与引用呈现；严禁真实发送测试文本或凭据。
    await app.evaluate(({ net }, id) => {
      const upstream = net.fetch;
      net.fetch = async (url, init) => {
        if (!String(url).startsWith('https://context-smoke.invalid/')) return upstream(url, init);
        if (!String(init.body).includes('[ref:' + id + ']')) throw new Error('请求缺少来源引用');
        return new Response(JSON.stringify({ choices: [{ message: { content: '过站业务表已定位。[ref:' + id + ']' } }] }),
          { headers: { 'content-type': 'application/json' } });
      };
    }, source);
    const active = await page.evaluate(async () => {
      const provider = await window.jinggong.saveModelProvider({ name: '验收中转站', baseUrl: 'https://context-smoke.invalid/v1', models: ['fixture-model'], apiKey: 'fixture-not-a-real-provider-key' });
      const session = await window.jinggong.createSession({ workMode: 'development', runtimeKind: 'claude_agent_sdk' });
      const configured = await window.jinggong.configureSession(session.id, { providerId: provider.id, model: 'fixture-model' });
      return configured.id;
    });
    await page.reload();
    const session = await page.evaluate(async id => (await window.jinggong.bootstrap()).sessions.find(item => item.id === id), active);
    await page.getByText(session.title, { exact: true }).first().click();
    await page.evaluate(id => window.jinggong.sendTurn(id, '请查找 PASS_STATION_UI'), active);
    await expect(page.getByText(/来源引用（1 条）.*覆盖率 100%/)).toBeVisible({ timeout: 20000 });
    await page.getByText(/来源引用（1 条）.*覆盖率 100%/).click();
    await page.getByText('验收字典', { exact: true }).click();
    await expect(page.getByText(/验收字典 · 第 1 行/)).toBeVisible();
    console.log('统一检索 Electron 界面验收通过：IPC 命中、上下文注入、回复覆盖率及来源定位。');
  }
  if (process.env.JINGGONG_TEST_DELIVERY === '1') {
    await page.getByRole('button', { name: '工作模式', exact: true }).click();
    await page.getByRole('button', { name: '现场问题诊断', exact: true }).click();
    await page.locator('.diagnostics-header-actions').getByRole('button', { name: '新建问题', exact: true }).click();
    const form = page.getByRole('dialog', { name: '新建现场问题', exact: true });
    await form.getByLabel('产品系统').selectOption('MES6');
    await form.locator('[name="title"]').fill('现场验证样例');
    await form.locator('[name="symptom"]').fill('工单过站时校验没有通过，界面提示状态错误。');
    await form.getByRole('button', { name: '保存问题', exact: true }).click();
    const timeline = page.getByRole('region', { name: '诊断阶段', exact: true });
    await expect(timeline).toBeVisible();
    await timeline.getByRole('button', { name: '确认已有记录', exact: true }).first().click();
    await expect(timeline.getByText('已完成', { exact: true })).toBeVisible();
    await expect(timeline.getByRole('button', { name: '开始分析', exact: true }).first()).toBeEnabled();
    await page.getByRole('button', { name: '返回工作台', exact: true }).click();
    await page.evaluate(() => window.jinggong.createDeliveryProject('项目包验收'));
    await page.reload();
    await expect(page.getByRole('heading', { name: '用量看板', exact: true })).toBeVisible();
    await page.getByRole('button', { name: '交付任务工作台', exact: true }).click();
    await expect(page.getByRole('heading', { name: '交付任务工作台', exact: true })).toBeVisible();
    await app.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath });
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filePath] });
    }, path.join(data, 'delivery-project.zip'));
    await page.getByRole('button', { name: '导出项目包', exact: true }).click();
    await expect(page.getByText(/已保存交付项目包/)).toBeVisible();
    await page.getByRole('button', { name: '预览交付项目包', exact: true }).click();
    await expect(page.getByText(/项目包验收.*里程碑 0.*验证记录 0/)).toBeVisible();
    console.log('交付闭环 Electron 界面验收通过：诊断受理和阶段解锁、交付项目包导出与导入预览。');
  }
  const current = new DatabaseSync(dbFile, { readOnly: true });
  try { assert.equal(current.prepare('PRAGMA user_version').get().user_version, 31); }
  finally { current.close(); }
  console.log('Electron 界面验收通过：旧数据库迁移、选中导出预估、知识包保存、重复导入、两类旧会话切换与新建限制。');
} finally {
  await app.close();
}

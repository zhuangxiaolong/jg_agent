import test from 'node:test';
import assert from 'node:assert/strict';
import { compactAgentEvent, compactToolEvent, runtimeAssistantName } from '../apps/desktop/src/renderer/branding';

test('对话助手名称对应当前会话 Runtime，兼容未记录 Runtime 的旧会话', () => {
  assert.equal(runtimeAssistantName('codex'), 'codex');
  assert.equal(runtimeAssistantName('claude_agent_sdk'), 'claude');
  assert.equal(runtimeAssistantName('jinggong'), 'jinggong');
  assert.equal(runtimeAssistantName(), 'codex');
});

test('会话工具事件压缩为用户可读摘要并隐藏内部噪声', () => {
  assert.equal(compactToolEvent('已按完整开发配置允许当前任务执行。'), null);
  assert.equal(compactToolEvent('执行命令：dotnet build'), null);
  assert.equal(compactToolEvent('命令执行完成：dotnet build\n退出码：0\nBuild succeeded.\n' + '详细输出 '.repeat(100)), '命令已完成：dotnet build');
  assert.equal(compactToolEvent('命令执行完成：dotnet test\n退出码：1\n测试失败'), '命令执行失败（退出码 1）：dotnet test');
  assert.equal(compactToolEvent('已执行项目文件工具 read_project_file：src/AssemblyOperationController.cs SHA256=' + 'a'.repeat(64)), '读取项目文件：src/AssemblyOperationController.cs');
  assert.equal(compactToolEvent('已执行字典工具 search_dictionary：检索到 4 条 SHA256=' + 'b'.repeat(64)), '检索数据字典：检索到 4 条');
  assert.equal(compactAgentEvent({ type: 'status', text: '工具链已更新：内部兼容说明' }), null);
  assert.equal(compactAgentEvent({ type: 'tool', text: '已执行项目文件工具 list_project_files：20 个文件' }), null);
  assert.equal(compactAgentEvent({ type: 'tool', text: '已执行项目文件工具 read_project_file：src/main.ts' }), null);
  assert.equal(compactAgentEvent({ type: 'tool', text: '已执行字典工具 search_dictionary：检索到 4 条' }), null);
  assert.equal(compactAgentEvent({ type: 'tool', text: '已执行字典工具 read_dictionary：表结构说明' }), null);
  assert.equal(compactAgentEvent({ type: 'tool', text: '已执行项目文件工具 write_project_file：src/main.ts' }), '修改项目文件：src/main.ts');
  assert.equal(compactAgentEvent({ type: 'tool', text: '已发布代码修改方案：2 个文件' }), '已发布代码修改方案：2 个文件');
  assert.equal(compactAgentEvent({ type: 'tool', text: 'item/reasoning: completed' }), null);
  assert.equal(compactAgentEvent({ type: 'message', text: '正式分析结果' }), '正式分析结果');
});

test('主时间线隐藏成功的日常命令并保留验证、写入与失败结果', () => {
  const event = (command: string, code = 0) => compactAgentEvent({ type: 'tool', text: `命令执行完成：${command}\n退出码：${code}\n输出` });
  for (const command of ['rg -n "GetCondition" src', 'Get-Content src/main.ts', 'git status --short', 'Get-Location', 'git diff --stat']) assert.equal(event(command), null);
  for (const command of ['dotnet build JZ.IMS.sln', 'npm run build', 'npm test', 'node scripts/desktop-smoke.mjs', 'git pull --ff-only origin main']) assert.match(event(command)!, /^命令已完成：/);
  assert.match(event('rg -n "pattern" src', 2)!, /^命令执行失败/);
  assert.equal(compactAgentEvent({ type: 'error', text: '连接失败' }), '连接失败');
});

test('Codex、Jinggong 和 Claude 会话统一隐藏 Runtime 工具活动', () => {
  const events = [
    { type: 'tool' as const, text: '命令执行完成：dotnet build\n退出码：0' },
    { type: 'tool' as const, text: '已执行项目文件工具 write_project_file：src/main.ts' },
  ];
  for (const runtimeKind of ['codex', 'jinggong', 'claude_agent_sdk'] as const) {
    for (const event of events) assert.equal(compactAgentEvent(event, runtimeKind), null);
  }
});

test('Antigravity 会话主时间线统一隐藏 Runtime 工具事件（与 Codex/Claude/Jinggong 一致）', () => {
  assert.equal(compactToolEvent('Antigravity 工具 · search_project_files'), '调用工具：检索项目代码');
  assert.equal(compactToolEvent('Antigravity 工具 · write_project_file'), '调用工具：修改项目文件');
  assert.equal(compactToolEvent('Antigravity 子 Agent（code_reviewer）已完成'), '子 Agent（code_reviewer）已完成');
  for (const runtimeKind of ['antigravity_sdk', 'antigravity_cli'] as const) {
    assert.equal(compactAgentEvent({ type: 'tool', text: 'Antigravity 工具 · list_project_files' }, runtimeKind), null);
    assert.equal(compactAgentEvent({ type: 'tool', text: 'Antigravity 工具 · read_project_file' }, runtimeKind), null);
    assert.equal(compactAgentEvent({ type: 'tool', text: 'Antigravity 工具 · write_project_file' }, runtimeKind), null);
    assert.equal(compactAgentEvent({ type: 'tool', text: 'Antigravity 工具 · execute_command' }, runtimeKind), null);
    assert.equal(compactAgentEvent({ type: 'tool', text: 'Antigravity 工具 · browser_action' }, runtimeKind), null);
    assert.equal(compactAgentEvent({ type: 'tool', text: 'Antigravity 子 Agent（code_reviewer）已分派 · 审查变更' }, runtimeKind), null);
  }
});

test('主时间线过滤瞬态思考与中转站等待心跳，保留非瞬态状态', () => {
  const transientStatuses = [
    '正在等待中转站响应（已等待 5 秒）…',
    '已连接中转站，等待模型输出（已等待 4 秒）…',
    'Antigravity 正在思考…',
    'Antigravity 正在持续思考（已用时 15 秒）…',
    'Antigravity 正在思考（第 12 步 · 已调用 11 次工具 · 已用时 3 分 10 秒）…',
    '正在预检项目结构与核心配置文件…',
    '项目预检完成，正在等待模型响应…',
  ];
  for (const text of transientStatuses) {
    assert.equal(compactAgentEvent({ type: 'status', text }, 'antigravity_sdk'), null);
  }
  assert.equal(compactAgentEvent({ type: 'status', text: '上游连接被拒绝，正在重试…' }, 'antigravity_sdk'), '上游连接被拒绝，正在重试…');
});

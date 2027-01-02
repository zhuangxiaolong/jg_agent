import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildBizMapTemplate,
  buildFdeChangeBriefMarkdown,
  buildFdeEvidenceChecklist,
  classifyFdeFileRisk,
  evaluateFdeGuardrail,
  inferFdeEvidenceFromEvents,
  inferFdeEvidenceFromMessages,
} from '../packages/workspace/src/fde-guardrails';
import { buildRuntimeExecutionInstructions, RUNTIME_EXECUTION_RULES_VERSION } from '../packages/agent-runtime/src/execution-instructions';

test('FDE 红黄绿灯风险分级正确识别安全、业务与核心高风险文件', () => {
  assert.equal(classifyFdeFileRisk('docs/biz-map.md').level, 'green');
  assert.equal(classifyFdeFileRisk('src/views/WorkOrderReport.vue').level, 'green');
  assert.equal(classifyFdeFileRisk('src/styles/theme.css').level, 'green');
  assert.equal(classifyFdeFileRisk('JZ.IMS.Services/CustomLabelService.cs').level, 'yellow');
  assert.equal(classifyFdeFileRisk('ProductionManagement/ProductOperationService.cs').level, 'red');
  assert.equal(classifyFdeFileRisk('db/migrations/20261224_add_col.sql').level, 'red');
  assert.equal(classifyFdeFileRisk('IMES.Web.Entry/appsettings.Production.json').level, 'red');
  assert.equal(classifyFdeFileRisk('Auth/JwtTokenService.cs').level, 'red');
});

test('FDE 护栏汇总与人话变更说明书包含三级证据门槛', () => {
  const guardrail = evaluateFdeGuardrail(['src/views/Report.vue', 'ProductionManagement/ProductOperation.cs']);
  assert.equal(guardrail.overallLevel, 'red');
  assert.equal(guardrail.blockedForFde, true);
  assert.equal(guardrail.requiresDevReview, true);

  const evidence = buildFdeEvidenceChecklist({ compileStatus: 'passed', compileDetail: 'npm run build 通过' });
  assert.equal(evidence.length, 3);
  assert.equal(evidence[1].status, 'pending_token');
  assert.match(evidence[1].detail, /登录地址/);
  assert.match(evidence[1].detail, /自动登录取 Token/);

  const md = buildFdeChangeBriefMarkdown({
    title: '过站报工校验优化',
    repoLabel: '[后端 API] mes-api',
    branch: 'fde/demo-001',
    guardrail,
    evidence,
  });
  assert.match(md, /🔴 红灯/);
  assert.match(md, /① 静态\/编译通过/);
  assert.match(md, /② 接口实测通过/);
  assert.match(md, /③ 数据库落账核对/);
  assert.doesNotMatch(md, /客户现场业务闭环/);
  assert.match(md, /待补Token/);

  const bizMap = buildBizMapTemplate('金尚 MES6', [{ alias: 'mes-api', role: 'backend', rootPath: 'D:/code/mes-api' }]);
  assert.match(bizMap, /金尚 MES6/);
  assert.match(bizMap, /mes-api/);
});

test('运行时执行指令注入三级交付证据门槛与 MES5/MES6 分代规范', () => {
  assert.ok(RUNTIME_EXECUTION_RULES_VERSION >= 14);
  const text = buildRuntimeExecutionInstructions();
  assert.match(text, /三级交付证据门槛/);
  assert.match(text, /静态\/编译通过/);
  assert.match(text, /接口实测通过/);
  assert.match(text, /登录地址、账号和密码/);
  assert.match(text, /视为已补 Token/);
  assert.match(text, /数据库落账核对/);
  assert.doesNotMatch(text, /客户现场业务闭环/);
  assert.match(text, /MES5\/MES6 分代规范强制/);
});

test('inferFdeEvidenceFromMessages 从真实测试报告表格自动回填三级证据状态', () => {
  const report = [
    '测试报告',
    '| 验证项目 | 状态 | 耗时 | 结果 |',
    '| --- | --- | --- | --- |',
    '| 解决方案构建 | 退出码 0 | 2.42 秒 | ✅ 0 错误，15 个警告 |',
    '| 登录接口 | POST 200 | 2.26 秒 | ✅ 通过 |',
    '| 查询待审核数据 | GET 200 | 277 ms | ✅ 通过 |',
    '| 单笔审核 | POST 200 | 655 ms | ✅ 通过 |',
    '| 审核后重新查询 | GET 200 | 37 ms | ✅ 已审核 |',
    '| 数据库落账核对 | SELECT | 16 ms | ✅ 13 条明细，历史工时未变 |',
    '编译、接口实测、数据库落账三级验证全部通过。',
  ].join('\n');
  const inferred = inferFdeEvidenceFromMessages([report]);
  assert.equal(inferred.compile?.status, 'passed');
  assert.equal(inferred.api?.status, 'passed');
  assert.equal(inferred.database?.status, 'passed');
});

test('inferFdeEvidenceFromEvents 拼接流式 delta 分片后回填三级证据状态', () => {
  const events = [
    { type: 'delta', text: '### 测试报告\n\n| 验证项目 | 状态 | 耗时 | 结果 |\n|---|---|---:|', expert: { id: 'mes' } },
    { type: 'delta', text: '---|\n| 解决方案构建 | 退出码 0 | 2.42 秒 | ✅ 0 错误，15 个警告 |\n', expert: { id: 'mes' } },
    { type: 'tool', text: '中间工具事件不打断流式回复' },
    { type: 'delta', text: '| 登录接口 | POST 200 | 2.26 秒 | ✅ 通过 |\n', expert: { id: 'mes' } },
    { type: 'delta', text: '| 数据库落账核对 | SELECT | 16 ms | ✅ 13 条明细，历史工时未变 |\n', expert: { id: 'mes' } },
    { type: 'status', text: 'completed' },
    { type: 'message', text: '### 代码变更已核验\n工作区检测到 2 个文件变更。' },
  ];
  const inferred = inferFdeEvidenceFromEvents(events);
  assert.equal(inferred.compile?.status, 'passed');
  assert.equal(inferred.api?.status, 'passed');
  assert.equal(inferred.database?.status, 'passed');
});

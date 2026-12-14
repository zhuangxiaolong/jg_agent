import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Session } from '../packages/domain/src';
import type { ExpertRun } from '../packages/domain/src/expert';
import { LocalStore } from '../packages/storage/src';
import { benchmarkCases } from '../packages/expert-engine/src/cases';
import { builtinProfiles, resolveExpert, expertInstructions } from '../packages/expert-engine/src';
import { registerExpertCenter } from '../apps/desktop/src/main/expert-center';

const auto = {profileId:'auto',scope:'auto'} as const;
test('两个家族八个岗位按当轮输入切换，40 个匿名案例独立解析',()=>{
  assert.equal(builtinProfiles.filter(p=>p.role).length,8);
  assert.equal(benchmarkCases.length,40);
  for (const c of benchmarkCases) {
    const r = resolveExpert(builtinProfiles,{projectId:'p',system:c.product},auto,c.prompt);
    assert.equal(r.profile?.id,c.profileId,c.prompt);
    assert.deepEqual(r.scope,[c.product,'COMMON']);
    assert.ok(expertInstructions(r).includes(r.profile!.output));
  }
});
test('手动家族仅在本家族路由，显式角色优先，已停用与损坏档案安全降级',()=>{
  const session = {system:'MES6',projectId:'p'} as const;
  assert.equal(resolveExpert(builtinProfiles,session,{...auto,profileId:'project-delivery'},'后端接口').profile?.id,'project-delivery');
  assert.equal(resolveExpert(builtinProfiles,session,{...auto,profileId:'project-manager'},'@后端开发专家 检查事务').profile?.role,'backend_developer');
  assert.deepEqual(resolveExpert(builtinProfiles,session,auto,'比较 WMS 操作').scope,['MES6','COMMON']);
  assert.equal(resolveExpert(builtinProfiles.map(p=>p.role==='backend_developer'?{...p,output:'被篡改'}:p),session,auto,'后端事务').profile,undefined);
  assert.equal(expertInstructions(resolveExpert(builtinProfiles,session,{...auto,profileId:'off'},'后端事务')),'');
});

test('通用项目和独立开发会话可使用专家，产品知识范围独立解析',()=>{
  const frontend = resolveExpert(builtinProfiles,{system:'前端',projectId:'p'},auto,'处理页面布局');
  assert.equal(frontend.profile?.id,'mes-wms-frontend');
  assert.deepEqual(frontend.scope,[]);
  assert.equal(resolveExpert(builtinProfiles,{system:'通用',projectId:'p'},auto,'查看当前项目').profile?.id,'mes-wms-engineering');
  assert.equal(resolveExpert(builtinProfiles,{},auto,'通用问题').profile?.id,'mes-wms-engineering');
  assert.equal(resolveExpert(builtinProfiles,{workMode:'delivery'},auto,'通用问题').profile?.id,'project-delivery');
  assert.equal(resolveExpert(builtinProfiles,{workMode:'delivery'},auto,'客户报错无法使用，需要安排回访').profile?.id,'project-delivery');
  const pinned = resolveExpert(builtinProfiles,{system:'通用',projectId:'p'},{profileId:'mes-wms-backend',scope:'off'},'查看页面');
  assert.equal(pinned.profile?.id,'mes-wms-backend');
  assert.deepEqual(pinned.scope,[]);
});

test('Jira 优化缺陷任务不被模板文案误路由为需求分析专家，需求任务和显式只分析仍命中需求分析专家',()=>{  const optimizeIssue = { key: 'LJMES-359', summary: 'PC+PAD-设备保养作业：保养事项明细获取', issueType: '优化' } as Session['jiraIssue'];
  const optimizePrompt = [
    '请处理关联的 Jira 任务 LJMES-359：PC+PAD-设备保养作业：保养事项明细获取',
    '结合当前项目代码、自动识别的系统类型、数据字典、本项目开发要求与规范，核对目标、范围、影响模块、输入输出、异常边界、验收标准、测试方式和部署约束。',
    '【Jira 开发流程】优化、缺陷按任务直接定位并修改代码，完成构建和相关测试，报告实际改动与验证结果，无需先输出需求方案和代码修改方案；用户明确只要求分析时按其要求执行。',
    '需求描述：',
    '需求背景：用户的设备保养事项会跟着实际情况进行增加',
    '解决方案：1、编辑新增状态的设备保养任务时，需要重新匹配设备保养事项',
  ].join('\n');
  const optResult = resolveExpert(builtinProfiles,{system:'MES5',projectId:'p',jiraIssue:optimizeIssue},auto,optimizePrompt);
  assert.notEqual(optResult.profile?.id,'mes-wms-requirements');
  const analysisOnly = resolveExpert(builtinProfiles,{system:'MES5',projectId:'p',jiraIssue:optimizeIssue},auto,'请先对关联的 Jira 任务进行需求分析，不要直接修改代码');
  assert.equal(analysisOnly.profile?.id,'mes-wms-requirements');
  const reqIssue = { key: 'LJMES-360', summary: '新增保养规则', issueType: '需求' } as Session['jiraIssue'];
  assert.equal(resolveExpert(builtinProfiles,{system:'MES5',projectId:'p',jiraIssue:reqIssue},auto,'请处理这个任务').profile?.id,'mes-wms-requirements');
});

test('升级时移除已删除的售后专家并重置旧会话选择', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'jinggong-removed-expert-'));
  const filename = path.join(directory, 'test.db');
  const session: Session = { id: 'removed-expert-session', model: 'demo', workspacePath: directory, createdAt: new Date().toISOString(), status: 'idle', title: '旧会话' };
  let store = await LocalStore.open(filename);
  try {
    store.saveSession(session);
    store.selectExpert(session.id, { profileId: 'after-sales', scope: 'auto' });
    store.close();

    const database = new DatabaseSync(filename);
    database.prepare('INSERT INTO expert_profiles VALUES (?, ?)').run('after-sales', JSON.stringify({ id: 'after-sales', name: '售后专家' }));
    database.exec('PRAGMA user_version = 29');
    database.close();

    store = await LocalStore.open(filename);
    assert.equal(store.expertProfiles().some(profile => profile.id === 'after-sales'), false);
    assert.deepEqual(store.expertSelection(session.id), { profileId: 'auto', scope: 'auto' });
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('v17 升级保留会话并备份原始字节，持久化档案、隔离来源、同条件双臂评测与人工评分',async()=>{
  const directory = await mkdtemp(path.join(tmpdir(),'jinggong-expert-')), filename=path.join(directory,'test.db');
  let store = await LocalStore.open(filename);
  const session:Session = {id:'session-a',model:'demo',providerId:'p',runtimeKind:'codex',workspacePath:directory,createdAt:new Date().toISOString(),status:'idle',title:'旧会话'};
  const previousFetch = globalThis.fetch;
  try {
    store.saveSession(session);store.close();
    const db = new DatabaseSync(filename);
    db.exec('DROP TABLE expert_profiles; DROP TABLE expert_runs; DROP TABLE expert_bindings; DROP TABLE expert_eval_runs; DROP TABLE expert_eval_cases; PRAGMA user_version=17');
    db.close();const before=await readFile(filename);
    store=await LocalStore.open(filename);
    const backup=(await readdir(directory)).find(n=>n.includes('pre-v33-from-v17-'));
    assert.deepEqual(await readFile(path.join(directory,backup!)),before);
    const handlers=new Map<string,(...args:any[])=>any>();
    const call=(name:string,...args:any[])=>handlers.get('experts:'+name)!(...args);
    const sessionById=(value:unknown)=>{const item=store.getSession(String(value));if(!item)throw new Error('无会话');return item;};
    registerExpertCenter({store,handle:(k,v)=>handlers.set(k,v),session:sessionById,idle:()=>{},directory,manuals:()=>undefined,manualEnabled:()=>false,
      credentials:()=>({provider:'p',apiKey:'unit-test',baseUrl:'https://unit.invalid'}),secrets:()=>[],redact:v=>v,exportPath:async()=>undefined});
    assert.deepEqual(call('session',session.id).selection,auto);
    const copy=call('profile','copy','mes-wms-backend').find((p:any)=>!p.builtin);
    call('profile','edit',copy.id,{name:'后端评审',output:'验证事务',steps:['检查源码'],version:1});
    assert.throws(()=>call('profile','edit',copy.id,{name:'过期',output:'旧',steps:['旧'],version:1}),/版本/);
    assert.throws(()=>call('profile','edit','mes-wms-backend',{}),/复制/);
    call('select',session.id,{profileId:copy.id,scope:'WMS'});
    assert.equal(store.getSession(session.id)?.system,undefined);
    assert.throws(()=>call('select',session.id,{profileId:'missing',scope:'WMS'}),/不存在/);
    assert.throws(()=>call('save-case',{...benchmarkCases[0],prompt:'password=secret123'}),/敏感/);
    type RequestBody={instructions:string;input:any[];model:string;tools:{name:string}[]};
    const payloads:RequestBody[]=[];
    globalThis.fetch=async (_url,init)=>{
      payloads.push(JSON.parse(String(init?.body)));
      return Response.json({status:'completed',output:[{type:'message',content:[{type:'output_text',text:'测试替身结果'}]}]});
    };
    await call('compare',session.id,benchmarkCases[0].id,'mes-wms-requirements');
    assert.equal(payloads.length,2);assert.equal(payloads[0].model,payloads[1].model);assert.deepEqual(payloads[0].input,payloads[1].input);
    assert.deepEqual(payloads[0].tools,payloads[1].tools);assert.ok(payloads[0].tools.every(t=>!/(shell|write|agent_task)/.test(t.name)));
    assert.ok(!payloads[0].instructions.includes('【本轮专业工作流】'));assert.ok(payloads[1].instructions.includes('【本轮专业工作流】'));
    const record=store.expertComparisons()[0];assert.equal(record.expert.status,'completed');assert.equal(record.baseline.answer,'测试替身结果');
    const run=(id:string,profileId:string,createdAt:string):ExpertRun=>({id,sessionId:session.id,createdAt,router:'router',routerHash:'router-hash',profileId,name:profileId,version:1,hash:'profile-hash',workflowId:'workflow',reason:'测试',scope:['MES6'],runtime:'codex',model:'demo',sources:[],status:'completed'});
    store.saveExpertRun(run('usage-a',copy.id,'2026-11-20T00:00:00.000Z'));
    store.saveExpertRun(run('usage-b',copy.id,'2026-11-22T00:00:00.000Z'));
    store.saveExpertRun(run('usage-c','mes-wms-backend','2026-11-21T00:00:00.000Z'));
    assert.deepEqual(store.expertUsage().map(item=>({...item})),[
      {profileId:copy.id,usageCount:2,lastUsedAt:'2026-11-22T00:00:00.000Z'},
      {profileId:'mes-wms-backend',usageCount:1,lastUsedAt:'2026-11-21T00:00:00.000Z'},
    ]);
    call('grade',record.id,'expert',{scores:[3,4,5,2,3,4,5],citation:'不适用',mismatch:false,complete:true,notes:'人工样例'});
    const speakers = [undefined, {id:copy.id,name:'后端评审'}, {id:'project-manager',name:'项目经理专家'}];
    speakers.forEach((expert,index)=>store.appendEvent({
      id:'answer-'+index, sessionId:session.id, type:index===1?'delta':'message',
      text:'测试回复', createdAt:new Date().toISOString(), expert
    }));
    store.close();store=await LocalStore.open(filename);
    assert.deepEqual(store.events(session.id).map(event=>event.expert),speakers);
    assert.equal(store.expertComparisons()[0].expert.grade?.scores.length,7);
    assert.equal(store.expertProfiles().length,11);assert.equal(store.expertCases().length,40);
    assert.equal(store.expertSelection(session.id).profileId,copy.id);
    store.deleteSession(session.id);assert.deepEqual(store.expertSelection(session.id),auto);
  } finally {globalThis.fetch=previousFetch;store.close();await rm(directory,{recursive:true,force:true});}
});

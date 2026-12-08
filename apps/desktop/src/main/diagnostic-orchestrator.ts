import { randomUUID } from 'node:crypto';
import { taskContentHash } from '../../../../packages/agent-orchestrator/src';
import { diagnosticStages, type DiagnosticStage, type DiagnosticStageRun, type SourceRef } from '../../../../packages/domain/src';
import type { LocalStore } from '../../../../packages/storage/src';

export class DiagnosticOrchestrator {
  constructor(private readonly store: Pick<LocalStore, 'listDiagnosticStageRuns' | 'saveDiagnosticBundle'>) {}

  latest(caseId: string): DiagnosticStageRun[] {
    const runs = this.store.listDiagnosticStageRuns(caseId);
    return diagnosticStages.flatMap(stage => {
      const latest = runs.find(run => run.stage === stage);
      return latest ? [latest] : [];
    });
  }

  begin(caseId: string, stage: DiagnosticStage, input: unknown, executedBy: DiagnosticStageRun['executedBy'], sourceRefs: SourceRef[]): DiagnosticStageRun {
    const latest = this.latest(caseId);
    if (latest.some(run => run.status === 'running')) throw new Error('当前诊断案件已有阶段正在运行');
    const index = diagnosticStages.indexOf(stage);
    const missing = diagnosticStages.slice(0, index).find(previous => !latest.some(run => run.stage === previous && run.status === 'succeeded'));
    if (missing) throw new Error('请先完成当前阶段之前的诊断记录');
    const startedAt = new Date().toISOString();
    const run: DiagnosticStageRun = { id: randomUUID(), caseId, stage, revision: (latest.find(item => item.stage === stage)?.revision ?? 0) + 1,
      status: 'running', inputSnapshotHash: taskContentHash(input), sourceRefs, executedBy, startedAt };
    const downstream = latest.filter(item => diagnosticStages.indexOf(item.stage) > index).map(item => ({
      ...item, status: 'stale' as const, errorSummary: '上游阶段已重跑，请重新核对已有结果',
    }));
    this.store.saveDiagnosticBundle({ stageRuns: [run, ...downstream], events: [{
      id: randomUUID(), caseId, eventType: 'diagnostics.stage.started', summary: '开始诊断阶段 ' + stage, createdAt: startedAt,
    }] });
    return run;
  }

  complete(run: DiagnosticStageRun, output: unknown, skipReason?: string): DiagnosticStageRun {
    const outputJson = JSON.stringify(output);
    return { ...run, status: 'succeeded', finishedAt: new Date().toISOString(), outputHash: taskContentHash(output), outputJson, ...(skipReason ? { skipReason } : {}) };
  }

  fail(run: DiagnosticStageRun, status: 'cancelled' | 'failed', errorSummary: string): DiagnosticStageRun {
    return { ...run, status, errorSummary, finishedAt: new Date().toISOString() };
  }
}

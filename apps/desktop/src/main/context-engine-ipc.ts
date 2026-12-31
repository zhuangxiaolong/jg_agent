import { z } from 'zod';
import { ContextEngine, type ContextSearchQuery } from '../../../../packages/context-engine/src';
import { localContextAdapters } from '../../../../packages/context-engine/src/adapters';
import { citationReport, contextInstructions } from '../../../../packages/context-engine/src/citations';
import type { ContextRunResult } from '../../../../packages/domain/src/context';
import type { Session } from '../../../../packages/domain/src';
import type { LocalStore } from '../../../../packages/storage/src';

const kind = z.enum(['code_symbol', 'code_file', 'business_dictionary', 'operation_manual', 'diagnostic_case', 'project_knowledge', 'memory', 'verification', 'evidence']);
const querySchema = z.object({
  text: z.string().trim().min(1).max(24000),
  system: z.enum(['MES5', 'MES6', 'WMS', '前端', '通用']).optional(), projectId: z.string().max(128).optional(),
  sessionId: z.string().max(128).optional(), caseId: z.string().max(128).optional(),
  kinds: z.array(kind).max(9).optional(), maxItems: z.number().int().min(0).max(100).optional(),
  maxChars: z.number().int().min(0).max(100000).optional(),
}).strict();

export class DesktopContextEngine {
  private readonly engine: ContextEngine;
  private readonly latest = new Map<string, ContextRunResult>();

  constructor(private readonly store: LocalStore, private readonly scan: (text: string) => boolean,
    private readonly credentialScanner: () => (text: string) => boolean = () => () => false) {
    this.engine = new ContextEngine(localContextAdapters(store, scan), () => store.contextRevision(), () => store.listKnowledgeRelations());
  }

  async query(input: ContextSearchQuery) {
    const result = await this.engine.query(input);
    const matchesCredential = this.credentialScanner();
    const hits = result.hits.filter(hit => {
      if (hit.kind === 'memory' || ![hit.title, hit.snippet, ...hit.locators].some(matchesCredential)) return true;
      result.excluded.push({ kind: hit.kind, title: '敏感来源', reason: '检测到连接凭据' });
      return false;
    });
    return { ...result, hits, stats: { ...result.stats, returned: hits.length, chars: hits.reduce((sum, hit) => sum + hit.snippet.length, 0) } };
  }

  async forSession(session: Session, text: string): Promise<string> {
    const projectId = session.projectId ?? session.deliveryProjectId;
    const rawSettings = this.store.readPerformanceState() as { settings?: { contextSources?: Record<string, boolean> } } | undefined;
    const enabled = rawSettings?.settings?.contextSources;
    const kinds = kind.options.filter(item => {
      if (item === 'operation_manual') return session.manualKnowledgeScope !== 'off' && enabled?.operation_manual !== false;
      if (item === 'business_dictionary') return enabled?.dictionary !== false;
      if (item === 'memory') return enabled?.memory !== false;
      return true;
    });
    const query = text.slice(0, 12000);
    const isDelivery = session.workMode === 'delivery';
    // 控制注入到模型首轮提示词中的来源数量与单条摘录长度，避免宽泛词触发十余条长手册切片导致输入 Token 膨胀。
    const result = await this.query({
      text: query, projectId, sessionId: session.id, system: session.system, kinds, workMode: session.workMode,
      maxItems: isDelivery ? 5 : 8,
      maxChars: isDelivery ? 2400 : 6000,
      maxItemChars: isDelivery ? 600 : 1000,
    });
    if (this.latest.size >= 50 && !this.latest.has(session.id)) this.latest.delete(this.latest.keys().next().value!);
    this.latest.set(session.id, { text: this.scan(query) || this.credentialScanner()(query) ? '查询含敏感内容' : query, result });
    return contextInstructions(result);
  }

  review(sessionId: string, text: string) {
    const context = this.latest.get(sessionId);
    if (!context) return;
    const report = citationReport(text, context.result.hits.map(hit => hit.ref));
    context.citation = report;
    const cited = new Set([...text.matchAll(/\[ref:([^\]\r\n]{1,400})\]/g)].map(match => match[1]));
    return { report, refs: context.result.hits.filter(hit => cited.has(hit.id)).map(hit => hit.ref) };
  }

  register(handle: (channel: string, callback: (...args: any[]) => unknown) => void): void {
    handle('context:query', (raw: unknown) => {
      const input = querySchema.parse(raw);
      if (input.sessionId) {
        const session = this.store.getSession(input.sessionId);
        if (!session) throw new Error('会话不存在');
        const projectId = session.projectId ?? session.deliveryProjectId;
        if (input.projectId && input.projectId !== projectId) throw new Error('检索范围与会话所属项目不一致');
        return this.query({ ...input, projectId, system: input.system ?? session.system, workMode: session.workMode });
      }
      return this.query(input);
    });
    handle('context:latest', (value: unknown) => {
      const id = z.string().max(128).parse(value);
      return this.latest.get(id) ?? null;
    });
  }
}

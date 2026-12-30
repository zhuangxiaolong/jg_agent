import { randomUUID } from 'node:crypto';
import type { RuntimeSkillToolDefinition, RuntimeSkillToolProvider } from '../../../../packages/agent-runtime/src';
import type { Memory, MemoryCategory, MemoryScope, Session } from '../../../../packages/domain/src';
import { memoriesConflict, normalizeMemory, scanMemoryText, validateMemoryFields } from '../../../../packages/memory-engine/src';
import type { LocalStore } from '../../../../packages/storage/src';

const MEMORY_CATEGORIES = ['preference', 'working_style', 'constraint', 'tool_preference', 'role_context', 'reusable_experience', 'other'] as const;

export const MEMORY_RUNTIME_TOOL_DEFINITIONS: RuntimeSkillToolDefinition[] = [
  {
    type: 'function',
    name: 'save_memory',
    description: '将用户明确要求长期记住的偏好、规则、工作方式或当前项目事实保存到精工Agent本地记忆库。严禁保存明文密码、API Key、Token、连接串或私钥；绝不写入本机 Codex 记忆文件。',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '简洁标题（1-120字）' },
        content: { type: 'string', description: '要长期保存的记忆正文（1-12000字，不含明文凭据）' },
        category: { type: 'string', enum: [...MEMORY_CATEGORIES], description: '记忆分类，默认 other' },
        scope: { type: 'string', enum: ['global', 'project'], description: '作用域：global 全局跨项目生效，project 仅当前项目生效' },
      },
      required: ['title', 'content'],
      additionalProperties: false,
    },
  },
  {
    type: 'function',
    name: 'search_memories',
    description: '检索精工Agent本地记忆库（含单向只读同步的 Codex 记忆）中对当前会话可见的生效记忆。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '检索关键词，留空返回最近记忆' },
        scope: { type: 'string', enum: ['all', 'global', 'project'], description: '按作用域筛选，默认 all' },
        category: { type: 'string', enum: [...MEMORY_CATEGORIES], description: '按分类筛选' },
        limit: { type: 'integer', description: '返回数量上限（1-20），默认 10' },
      },
      additionalProperties: false,
    },
  },
];

export function buildMemoryToolInstructions(runtimeKind: string): string {
  const prefix = runtimeKind === 'claude_agent_sdk' ? 'mcp__jinggong_memory__' : '';
  return [
    '\n【精工Agent记忆工具】精工Agent使用自有本地记忆库作为主记忆源；Codex 本机记忆仅做单向只读同步。',
    `当用户明确要求“记住/永久记录/以后统一……”或需要查询历史偏好、规范、项目事实时，调用 ${prefix}save_memory 或 ${prefix}search_memories。`,
    '严禁通过 Shell 或文件工具直接修改 ~/.codex/memories/memory_summary.md、MEMORY.md 或其他 Codex 记忆文件。',
    `调用 ${prefix}save_memory 前严禁传入明文密码、API Key、Token、数据库连接串或私钥；若用户提供了凭据，只记录脱敏信息（如地址、库名、账号占位说明，并注明密码未落盘）。`,
  ].join('');
}

function normalizeTextKey(text: string): string {
  return text.normalize('NFKC').replace(/\s+/g, ' ').replace(/[。！!]+$/, '').trim().toLocaleLowerCase();
}

export function createMemoryToolProvider(options: {
  store: LocalStore;
  session: Session;
  developmentMode: boolean;
  getKnownSecrets: () => string[];
  assertCurrent: () => void;
}): RuntimeSkillToolProvider {
  const { store, session, developmentMode, getKnownSecrets, assertCurrent } = options;
  const scopedProjectId = developmentMode ? session.projectId : undefined;

  return {
    definitions: MEMORY_RUNTIME_TOOL_DEFINITIONS,
    call: async request => {
      assertCurrent();
      const args = (request.arguments && typeof request.arguments === 'object' ? request.arguments : {}) as Record<string, unknown>;
      const knownSecrets = getKnownSecrets();

      if (request.toolName === 'save_memory') {
        const title = typeof args.title === 'string' ? args.title.trim() : '';
        const content = typeof args.content === 'string' ? args.content.trim() : '';
        const categoryRaw = typeof args.category === 'string' ? args.category : 'other';
        if (!(MEMORY_CATEGORIES as readonly string[]).includes(categoryRaw)) {
          throw new Error('无效的记忆分类');
        }
        const category = categoryRaw as MemoryCategory;
        const requestedScope = args.scope === 'global' || args.scope === 'project' ? args.scope : undefined;
        const scope: MemoryScope = requestedScope === 'project'
          ? (scopedProjectId ? 'project' : 'global')
          : requestedScope === 'global'
            ? 'global'
            : (scopedProjectId && /(?:当前项目|本项目|系统地址|接口地址|测试库|正式库|\b\d{1,3}(?:\.\d{1,3}){3}\b)/.test(`${title}
${content}`) ? 'project' : 'global');
        const projectId = scope === 'project' ? scopedProjectId : undefined;
        if (requestedScope === 'project' && !scopedProjectId) {
          throw new Error('当前会话未绑定开发项目，无法保存为项目级记忆；请改用 global 或先绑定项目。');
        }
        if (!title || !content) throw new Error('记忆标题与内容均不能为空');
        validateMemoryFields({ title, content });
        const security = scanMemoryText(`${title}
${content}`, knownSecrets);
        if (!security.safe) {
          return {
            saved: false,
            blocked: true,
            reasons: security.reasons,
            message: `记忆包含敏感凭据或密钥（${security.reasons.join('、')}），已阻止落盘。请移除明文密码/Token 后仅保存脱敏说明。`,
          };
        }

        const existing = store.listMemories();
        const now = new Date().toISOString();
        const contentKey = normalizeTextKey(content);
        const same = existing.find(item => {
          const normalized = normalizeMemory(item, knownSecrets);
          return normalized.scope === scope
            && (normalized.projectId ?? '') === (projectId ?? '')
            && normalizeTextKey(normalized.content) === contentKey;
        });
        const evidenceEntry = {
          sourceType: 'session_event' as const,
          sourceId: request.turnId,
          sessionId: session.id,
          createdAt: now,
        };
        if (same) {
          const mergedEvidence = [...(same.evidence ?? []), evidenceEntry]
            .filter((item, index, all) => all.findIndex(other => (other.sourceId ?? `${other.sourceType}:${other.createdAt}`) === (item.sourceId ?? `${item.sourceType}:${item.createdAt}`)) === index)
            .slice(-10);
          const updated: Memory = {
            ...same,
            title,
            content,
            category: category === 'other' && same.category ? same.category : category,
            scope,
            ...(projectId ? { projectId } : {}),
            status: same.status === 'blocked_sensitive' ? 'blocked_sensitive' : 'active',
            memorySource: same.memorySource === 'codex_sync' ? 'explicit_user' : (same.memorySource ?? 'explicit_user'),
            confidence: Math.max(same.confidence ?? 0, 0.98),
            evidence: mergedEvidence,
            updatedAt: now,
          };
          validateMemoryFields(updated);
          store.saveMemory(updated);
          assertCurrent();
          return {
            saved: true,
            updated: true,
            memoryId: updated.id,
            title: updated.title,
            scope,
            ...(projectId ? { projectId } : {}),
            status: updated.status,
            message: `已更新精工Agent本地记忆「${updated.title}」（${scope === 'project' ? '项目级' : '全局'}）`,
          };
        }

        if (existing.length >= 500) {
          throw new Error('精工Agent本地记忆已达 500 条上限，请先在【设置 → 记忆】中清理后再保存。');
        }

        const scopedExisting = existing.filter(item => {
          const normalized = normalizeMemory(item, knownSecrets);
          return normalized.scope === scope && (normalized.projectId ?? '') === (projectId ?? '');
        });
        const conflicted = memoriesConflict(
          { title, content, category, confidence: 1, tags: [category], evidence: [evidenceEntry], status: 'active' },
          scopedExisting,
        );
        const created: Memory = {
          id: randomUUID(),
          title,
          content,
          createdAt: now,
          updatedAt: now,
          scope,
          ...(projectId ? { projectId } : {}),
          category,
          status: conflicted ? 'pending_review' : 'active',
          memorySource: 'explicit_user',
          confidence: 1,
          tags: [category, ...(scope === 'project' ? ['project'] : ['global'])],
          evidence: [evidenceEntry],
          ...(conflicted ? { reviewReason: '可能与现有同作用域记忆冲突，需在【设置 → 记忆】人工确认' } : {}),
        };
        validateMemoryFields(created);
        store.saveMemory(created);
        assertCurrent();
        return {
          saved: true,
          updated: false,
          memoryId: created.id,
          title: created.title,
          scope,
          ...(projectId ? { projectId } : {}),
          status: created.status,
          message: conflicted
            ? `已写入精工Agent本地记忆「${created.title}」（检测到可能与旧记忆冲突，已标记为待复核）`
            : `已写入精工Agent本地记忆「${created.title}」（${scope === 'project' ? '项目级' : '全局'}）`,
        };
      }

      if (request.toolName === 'search_memories') {
        const query = typeof args.query === 'string' ? args.query.trim().slice(0, 200).toLocaleLowerCase() : '';
        const scopeFilter = args.scope === 'global' || args.scope === 'project' ? args.scope : 'all';
        const categoryFilter = typeof args.category === 'string' && (MEMORY_CATEGORIES as readonly string[]).includes(args.category)
          ? args.category as MemoryCategory
          : undefined;
        const rawLimit = typeof args.limit === 'number' && Number.isInteger(args.limit) ? args.limit : 10;
        const limit = Math.max(1, Math.min(20, rawLimit));
        const terms = query ? query.split(/\s+/).filter(Boolean) : [];

        const matches = store.listMemories()
          .map(item => normalizeMemory(item, knownSecrets))
          .filter(item => {
            if (item.status !== 'active') return false;
            if (!scanMemoryText(`${item.title}
${item.content}`, knownSecrets).safe) return false;
            const isProjectScoped = item.scope === 'project' || Boolean(item.projectId);
            if (isProjectScoped && (!scopedProjectId || item.projectId !== scopedProjectId)) return false;
            if (scopeFilter === 'global' && isProjectScoped) return false;
            if (scopeFilter === 'project' && (!isProjectScoped || !scopedProjectId)) return false;
            if (categoryFilter && (item.category ?? 'other') !== categoryFilter) return false;
            if (!terms.length) return true;
            const haystack = `${item.title}
${item.content}
${(item.tags ?? []).join(' ')}`.toLocaleLowerCase();
            return terms.every(term => haystack.includes(term));
          })
          .sort((left, right) => (right.updatedAt ?? right.createdAt).localeCompare(left.updatedAt ?? left.createdAt))
          .slice(0, limit)
          .map(item => ({
            id: item.id,
            title: item.title,
            content: item.content,
            category: item.category ?? 'other',
            scope: item.scope ?? (item.projectId ? 'project' : 'global'),
            ...(item.projectId ? { projectId: item.projectId } : {}),
            memorySource: item.memorySource ?? 'manual',
            status: item.status ?? 'active',
            updatedAt: item.updatedAt ?? item.createdAt,
          }));

        return { memories: matches, total: matches.length };
      }

      throw new Error(`未授权的记忆工具：${request.toolName}`);
    },
  };
}

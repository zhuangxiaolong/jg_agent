import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { AgentEvent, AutoLearningStatus, MemorySettings, Session, SkillScope } from '../../../../packages/domain/src';
import { normalizeMemorySettings, scanMemoryText } from '../../../../packages/memory-engine/src';
import { inspectPluginDirectory } from '../../../../packages/plugin-manager/src';
import type { LocalStore } from '../../../../packages/storage/src';
import { scanLearningText } from './learning-engine';
import type { PluginManagerService } from './plugin-manager';
import { rememberCompletedSession, rememberSessionAllTurns } from './session-memory';

export interface ScannedSessionRecord {
  lastEventId: string;
  scannedAt: string;
  memoriesSaved: number;
  skillPublished?: boolean;
  publishedPluginId?: string;
}

export interface AutoLearningState {
  lastScanAt?: string;
  scannedSessions: Record<string, ScannedSessionRecord>;
  dismissedCandidateIds?: string[];
  dismissedSkillNames?: string[];
}

export interface AutoLearningScanSummary {
  scannedCount: number;
  memoriesSaved: number;
  skillsPublished: number;
  skippedReason?: string;
}

export interface AutoSkillDraft {
  title: string;
  skillName: string;
  description: string;
  systemScope: Array<'MES5' | 'MES6' | 'WMS' | 'GENERAL'>;
  markdown: string;
  fingerprint: string;
}

interface CompletedTurn {
  users: string[];
  assistant: string;
  toolCount: number;
}

const MAX_SCANNED_SESSIONS = 500;
const MAX_DISMISSED_ITEMS = 500;
const MAX_SESSIONS_PER_SCAN = 50;
const STARTUP_CATCHUP_DELAY_MS = 60_000;

function shortHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 8);
}

function asciiSlug(value: string): string {
  return value.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);
}

function normalizeTitleKey(value: string): string {
  return value.normalize('NFKC').replace(/[\s\p{P}]+/gu, '').toLocaleLowerCase();
}

function stripAttachments(text: string): string {
  return text.split(/\r?\n?【本轮上传附件】/, 1)[0].trim();
}

function collectCompletedTurns(events: AgentEvent[]): CompletedTurn[] {
  const turns: CompletedTurn[] = [];
  let users: string[] = [];
  let messages: string[] = [];
  let deltas: string[] = [];
  let toolCount = 0;
  for (const event of events) {
    if (event.type === 'user') {
      const cleaned = stripAttachments(event.text);
      if (cleaned) users.push(cleaned);
    } else if (event.type === 'message') {
      if (event.text.trim()) messages.push(event.text.trim());
    } else if (event.type === 'delta') {
      if (event.text) deltas.push(event.text);
    } else if (event.type === 'tool') {
      toolCount += 1;
    } else if (event.type === 'status' && event.text === 'completed') {
      const assistant = (messages.length ? messages.join('\n\n') : deltas.join('')).trim();
      if (users.length || assistant) turns.push({ users, assistant, toolCount });
      users = []; messages = []; deltas = []; toolCount = 0;
    } else if (event.type === 'status' && ['failed', 'interrupted'].includes(event.text)) {
      users = []; messages = []; deltas = []; toolCount = 0;
    }
  }
  return turns;
}

function inferSystemScope(session: Session, combinedText: string): Array<'MES5' | 'MES6' | 'WMS' | 'GENERAL'> {
  const scopes = new Set<'MES5' | 'MES6' | 'WMS' | 'GENERAL'>();
  if (session.system === 'MES5' || session.system === 'MES6' || session.system === 'WMS') scopes.add(session.system);
  if (/\bMES5\b|JZ\.IMS/i.test(combinedText)) scopes.add('MES5');
  if (/\bMES6\b|iMES/i.test(combinedText)) scopes.add('MES6');
  if (/\bWMS\b/i.test(combinedText)) scopes.add('WMS');
  if (!scopes.size) scopes.add('GENERAL');
  return [...scopes];
}

const NON_STEP_BULLET_RE = /^(?:已修改|修改了|新增了|删除了|文件路径|推送时间|新闻数量|采集范围|企业微信回执|耗时|结果|结论|当前状态|备注|说明|链接|来源)[:：]/;

function extractStructuredSteps(text: string): string[] {
  const withoutCode = text.replace(/```[\s\S]*?(?:```|$)/g, '').replace(/~~~[\s\S]*?(?:~~~|$)/g, '');
  const steps: string[] = [];
  for (const rawLine of withoutCode.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.length < 8 || line.length > 260) continue;
    if (/^(?:\d+[.)、]|[-*+]\s+|#{2,4}\s+|第[一二三四五六七八九十\d]+步[:：])/.test(line)) {
      const cleaned = line.replace(/^(?:\d+[.)、]\s*|[-*+]\s+|#{2,4}\s+|第[一二三四五六七八九十\d]+步[:：]\s*)/, '').replace(/\*\*|__/g, '').trim();
      if (cleaned.length < 6 || NON_STEP_BULLET_RE.test(cleaned)) continue;
      if (!steps.includes(cleaned)) steps.push(cleaned);
      if (steps.length >= 8) break;
    }
  }
  return steps;
}

function redactKnownSecrets(text: string, redactFn: (value: string) => string, knownSecrets: string[]): string {
  let value = redactFn(text);
  for (const secret of knownSecrets) {
    if (secret) value = value.split(secret).join('[已脱敏]');
  }
  return value;
}

function isScheduledOrOneOffSession(session: Session, title: string, combinedUsers: string): boolean {
  if (/^\s*【(?:精工Agent交付)?定时任务】/.test(combinedUsers)) return true;
  const trimmedTitle = title.trim();
  if (session.jiraIssue?.key) return true;
  if (/^[A-Z][A-Z0-9]{1,12}-\d+\s*[·:：\-\s]/i.test(trimmedTitle)) return true;
  if (/(?:请处理关联的\s*Jira\s*任务|处理\s*Jira\s*任务\s*[A-Z][A-Z0-9]+-\d+)/i.test(combinedUsers)) return true;
  if (/[A-Za-z]:\\/.test(trimmedTitle) || /^\/?api\/[A-Za-z0-9_/-]+/i.test(trimmedTitle)) return true;
  if (/[?？]$/.test(trimmedTitle) || /(?:怎么样|吗|么|呢)$/.test(trimmedTitle)) return true;
  if (/^(?:为什么|怎么|如何|能不能|可以吗|感觉|分析一下这个项目的后续|规划这个项目的后续|这个.+怎么帮)/.test(trimmedTitle)) return true;
  const text = `${title}\n${combinedUsers}`;
  if (/(?:天气|气温|降雨|空气质量|穿衣建议|今日新闻|每天.{0,4}新闻|AI新闻|汇率|金价|股价|彩票|翻译一下|帮我翻译|闲聊|讲个笑话|写首诗|生成.{0,12}(?:图片|视频)|画一张|能喝茶吗|好听吗)/i.test(text)) {
    return true;
  }
  if (/^(?:分析本轮上传的?附件|读一下(?:目录|文件|这个)|看看这个(?:文件|目录)|帮我看下这个(?:文件|目录)|定时读目录并形成记忆|我验收了几个项目|把第.{1,3}页的样式改成|写(?:个|一)?封感谢信|给我报价|停止\s*\d+\s*端口|修复\s*openclaw)/i.test(trimmedTitle)) {
    return true;
  }
  if (/(?:分析本轮上传的?附件|定时读目录并形成记忆|这\s*\d+\s*天.{0,12}天气|未来\s*\d+\s*天.{0,12}天气)/i.test(text)) {
    return true;
  }
  return false;
}

const ACTIONABLE_STEP_RE = /(?:检查|核对|排查|定位|执行|运行|查询|修改|调整|配置|验证|测试|回归|部署|构建|打包|备份|清理|对比|导出|同步|更新|生成|重启|修复|确认|校验|梳理|安装|卸载|补齐)/;

function countActionableSteps(steps: string[]): number {
  return steps.filter(step => ACTIONABLE_STEP_RE.test(step)).length;
}

function hasReusableWorkflowValue(
  title: string,
  combinedUsers: string,
  combinedAssistant: string,
  steps: string[],
  system?: string
): boolean {
  const text = `${title}\n${combinedUsers}\n${combinedAssistant}`;
  const hasDomainCue = Boolean(system && system !== 'GENERAL')
    || /(?:MES5|MES6|WMS|ERP|QMS|SRM|APS|JZ\.IMS|iMES|Oracle|SQL|Redis|WebApi|Git|Docker|Electron|CI\/CD|数据库|工单|过站|盘点|库存|报废|返工|部署|发布|构建|打包|排查|巡检|对账|验收|测试|回归|SOP|工作流|流水线|诊断)/i.test(text);
  if (!hasDomainCue) return false;
  const hasMethodologyCue = /(?:流程|步骤|排查|验收|规范|标准|模板|SOP|巡检|发布|打包|回归|清单|指南|手册|一致性)/.test(`${title}\n${combinedUsers}\n${combinedAssistant}`);
  if (!hasMethodologyCue) return false;
  return countActionableSteps(steps) >= 3;
}

export function evaluateSessionForAutoSkill(
  session: Session,
  events: AgentEvent[],
  options: { redact?: (text: string) => string; knownSecrets?: string[] } = {}
): AutoSkillDraft | null {
  if (session.status !== 'completed' || session.imported) return null;
  const turns = collectCompletedTurns(events);
  if (!turns.length) return null;

  const userTexts = turns.flatMap(turn => turn.users);
  const assistantTexts = turns.map(turn => turn.assistant).filter(Boolean);
  const totalTools = turns.reduce((sum, turn) => sum + turn.toolCount, 0);
  const combinedUsers = userTexts.join('\n');
  const combinedAssistant = assistantTexts.join('\n\n');
  if (!userTexts.length || combinedAssistant.length < 60) return null;

  if (/^\s*【(?:精工Agent交付)?定时任务】/.test(combinedUsers)) return null;

  const redactFn = options.redact ?? (value => value);
  const knownSecrets = options.knownSecrets ?? [];
  const rawTitle = (session.alias || session.title || userTexts[0] || '自动沉淀技能').replace(/[\r\n]+/g, ' ').trim().slice(0, 60);

  const isMetaSkillInquiry = /(?:有哪些|有什么|什么可以|看看.{0,12}(?:哪些|能否|可以)|是否可以|能不能).{0,16}(?:记忆|技能|Skill)/i.test(combinedUsers);
  const explicitSkillCue = !isMetaSkillInquiry && (
    /(?:把|将).{0,24}(?:沉淀|整理|提炼|固化|保存|生成|总结)(?:为|成).{0,8}(?:可复用)?(?:技能|Skill|SOP|标准流程|规范)/i.test(combinedUsers)
    || /(?:形成|沉淀|提炼|固化)(?:一套|一个|为|成)?(?:可复用)?(?:技能|Skill|SOP)/i.test(combinedUsers)
    || /(?:以后|今后|每次|统一|固定|通用).{0,14}(?:都?按这个|流程|步骤|规范|核对|排查|校验|执行)/i.test(combinedUsers)
  );
  const steps = extractStructuredSteps(combinedAssistant);
  if (explicitSkillCue) {
    if (steps.length < 3 || countActionableSteps(steps) < 2) return null;
  } else {
    if (isScheduledOrOneOffSession(session, rawTitle, combinedUsers)) return null;
    const multiStepWorkflow = turns.length >= 2
      && totalTools >= 3
      && steps.length >= 3
      && combinedAssistant.length >= 100
      && hasReusableWorkflowValue(rawTitle, combinedUsers, combinedAssistant, steps, session.system);
    if (!multiStepWorkflow) return null;
  }
  const title = redactKnownSecrets(rawTitle, redactFn, knownSecrets).trim() || '自动沉淀技能';
  const fingerprint = shortHash(`${normalizeTitleKey(title)}:${session.system ?? 'GENERAL'}`);
  const ascii = asciiSlug(title);
  const skillName = `auto-${ascii ? `${ascii}-` : ''}${fingerprint}`;
  const description = `从已完成会话自动沉淀的可复用流程：${title}`.slice(0, 200);
  const systemScope = inferSystemScope(session, `${title}\n${combinedUsers}\n${combinedAssistant}`);

  const goals = userTexts.slice(0, 4).map(item => redactKnownSecrets(item.replace(/[\r\n]+/g, ' ').slice(0, 180), redactFn, knownSecrets));
  const stepLines = (steps.length ? steps : combinedAssistant.split(/[。！？\r\n]+/).map(s => s.trim()).filter(s => s.length >= 10).slice(0, 5))
    .slice(0, 8)
    .map((step, index) => `${index + 1}. ${redactKnownSecrets(step, redactFn, knownSecrets)}`);
  const escapedDesc = description.replaceAll("'", "''");
  const markdown = [
    '---',
    `name: ${skillName}`,
    `description: '${escapedDesc}'`,
    '---',
    '',
    `# ${title}`,
    '',
    '## 适用场景',
    '',
    `- 适用系统：${systemScope.join(' / ')}`,
    `- 来源会话：${session.id}`,
    ...goals.map(goal => `- 典型需求：${goal}`),
    '',
    '## 执行步骤',
    '',
    ...stepLines,
    '',
    '## 注意事项',
    '',
    '- 本技能由系统根据已完成会话静默沉淀，执行时请结合当前工作区实际代码与环境核对。',
    '- 严禁在技能或输出中写入明文密码、API Key、Token 或客户敏感数据。',
    ''
  ].join('\n');

  if (scanLearningText(markdown).some(finding => finding.severity === 'block')) return null;
  if (!scanMemoryText(markdown, knownSecrets).safe) return null;
  return { title, skillName, description, systemScope, markdown, fingerprint };
}

export interface AutoLearningServiceOptions {
  store: LocalStore;
  dataRoot: string;
  pluginManager: PluginManagerService;
  getKnownSecrets: () => string[];
  redact: (text: string) => string;
  isBusy?: () => boolean;
}

export class AutoLearningService {
  private intervalTimer?: ReturnType<typeof setInterval>;
  private startupTimer?: ReturnType<typeof setTimeout>;
  private scanning = false;
  private stopped = false;

  constructor(private readonly options: AutoLearningServiceOptions) {}

  getState(): AutoLearningState {
    const saved = this.options.store.getAutoLearningState<AutoLearningState>();
    return {
      ...(saved?.lastScanAt ? { lastScanAt: saved.lastScanAt } : {}),
      scannedSessions: saved?.scannedSessions && typeof saved.scannedSessions === 'object' ? { ...saved.scannedSessions } : {},
      ...(Array.isArray(saved?.dismissedCandidateIds) ? { dismissedCandidateIds: saved.dismissedCandidateIds.filter(item => typeof item === 'string') } : {}),
      ...(Array.isArray(saved?.dismissedSkillNames) ? { dismissedSkillNames: saved.dismissedSkillNames.filter(item => typeof item === 'string') } : {}),
    };
  }

  getStatusSummary(): AutoLearningStatus {
    const state = this.getState();
    const entries = Object.values(state.scannedSessions);
    const learnedSkillsCount = this.options.store.listPlugins().filter(plugin => plugin.origin === 'learned').length;
    const activeMemoriesCount = this.options.store.listMemories().filter(memory => (memory.status ?? (memory.source === 'session' ? 'pending_review' : 'active')) === 'active').length;
    return {
      ...(state.lastScanAt ? { lastScanAt: state.lastScanAt } : {}),
      scannedSessionsCount: entries.length,
      totalMemoriesSaved: entries.reduce((sum, item) => sum + (item.memoriesSaved || 0), 0),
      totalSkillsPublished: entries.filter(item => item.skillPublished).length,
      learnedSkillsCount,
      activeMemoriesCount,
      periodicTimerActive: Boolean(this.intervalTimer),
    };
  }

  private saveState(state: AutoLearningState): void {
    const entries = Object.entries(state.scannedSessions)
      .sort((left, right) => (right[1].scannedAt ?? '').localeCompare(left[1].scannedAt ?? ''))
      .slice(0, MAX_SCANNED_SESSIONS);
    const dismissedCandidateIds = Array.isArray(state.dismissedCandidateIds)
      ? [...new Set(state.dismissedCandidateIds.filter(item => typeof item === 'string' && item.trim()))].slice(-MAX_DISMISSED_ITEMS)
      : undefined;
    const dismissedSkillNames = Array.isArray(state.dismissedSkillNames)
      ? [...new Set(state.dismissedSkillNames.filter(item => typeof item === 'string' && item.trim()))].slice(-MAX_DISMISSED_ITEMS)
      : undefined;
    this.options.store.saveAutoLearningState<AutoLearningState>({
      ...(state.lastScanAt ? { lastScanAt: state.lastScanAt } : {}),
      scannedSessions: Object.fromEntries(entries),
      ...(dismissedCandidateIds?.length ? { dismissedCandidateIds } : {}),
      ...(dismissedSkillNames?.length ? { dismissedSkillNames } : {}),
    });
  }

  private getSettings(): MemorySettings {
    return normalizeMemorySettings(this.options.store.getMemorySettings());
  }

  private async publishAutoSkill(session: Session, draft: AutoSkillDraft, scopePreference: MemorySettings['defaultLearnedSkillScope']): Promise<string | undefined> {
    const safeSessionId = session.id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) || shortHash(session.id);
    const candidateId = `auto-session-${safeSessionId}`;
    const state = this.getState();
    if (state.dismissedCandidateIds?.includes(candidateId) || state.dismissedSkillNames?.includes(draft.skillName)) {
      return undefined;
    }
    const existingPlugins = this.options.store.listPlugins().filter(plugin => plugin.origin === 'learned');
    if (existingPlugins.some(plugin => plugin.sourceCandidateId === candidateId || plugin.name === `learned-${draft.skillName}`)) {
      return undefined;
    }
    const existingSkills = await this.options.pluginManager.listSkills();
    if (existingSkills.some(skill => skill.name === draft.skillName)) return undefined;

    const stageDir = path.join(this.options.dataRoot, 'learning', 'auto-staging', randomUUID());
    const pluginName = `learned-${draft.skillName}`;
    try {
      await mkdir(path.join(stageDir, 'skills', draft.skillName), { recursive: true });
      await writeFile(path.join(stageDir, 'plugin.json'), JSON.stringify({ name: pluginName, version: '0.1.0', description: draft.description }), { flag: 'wx' });
      await writeFile(path.join(stageDir, 'skills', draft.skillName, 'SKILL.md'), draft.markdown, { flag: 'wx' });
      const review = await inspectPluginDirectory(stageDir);
      if (review.diagnostics.some(item => item.severity === 'error') || review.skills.length !== 1 || review.executableResources.length) return undefined;

      const imported = await this.options.pluginManager.importPlugin({
        path: stageDir,
        sourceType: 'folder',
        provenance: {
          origin: 'learned',
          sourceCandidateId: candidateId,
          sourceTaskIds: [candidateId],
          systemScope: draft.systemScope,
          createdBy: 'auto-learning',
          publishedAt: new Date().toISOString(),
        },
      });
      const validation = await this.options.pluginManager.validatePlugin(imported.plugin.id);
      if (!validation.valid) return undefined;
      const skill = (await this.options.pluginManager.listSkills(imported.plugin.id)).find(item => item.name === draft.skillName);
      if (!skill) return undefined;

      await this.options.pluginManager.trustPlugin(imported.plugin.id, 'install');
      await this.options.pluginManager.enablePlugin(imported.plugin.id, true);
      const effectiveScope: SkillScope = scopePreference === 'project' && !session.projectId ? 'global' : scopePreference;
      await this.options.pluginManager.setSkillScope({
        skillId: skill.id,
        scope: effectiveScope,
        ...(effectiveScope === 'project' && session.projectId ? { projectId: session.projectId } : {}),
      });
      return imported.plugin.id;
    } finally {
      await rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async handleSessionCompleted(session: Session, options: { skipMemory?: boolean } = {}): Promise<{ memoriesSaved: number; skillPublished: boolean; publishedPluginId?: string }> {
    if (session.status !== 'completed' || session.imported) return { memoriesSaved: 0, skillPublished: false };
    const memorySettings = this.getSettings();
    const knownSecrets = this.options.getKnownSecrets();
    let memoriesSaved = 0;
    if (!options.skipMemory && memorySettings.autoCaptureEnabled) {
      try {
        memoriesSaved = rememberCompletedSession(this.options.store, session, { enabled: true, knownSecrets }).length;
      } catch {
        console.warn('[auto-learning] 会话后记忆摘录跳过');
      }
    }

    const events = this.options.store.events(session.id);
    const lastEventId = events.at(-1)?.id ?? '';
    let publishedPluginId: string | undefined;
    if (memorySettings.autoSkillCaptureEnabled) {
      try {
        const draft = evaluateSessionForAutoSkill(session, events, { redact: this.options.redact, knownSecrets });
        if (draft) publishedPluginId = await this.publishAutoSkill(session, draft, memorySettings.defaultLearnedSkillScope);
      } catch (error) {
        console.warn('[auto-learning] 会话后技能沉淀跳过', this.options.redact(error instanceof Error ? error.message : String(error)));
      }
    }

    if (lastEventId) {
      const state = this.getState();
      const prev = state.scannedSessions[session.id];
      state.scannedSessions[session.id] = {
        lastEventId,
        scannedAt: new Date().toISOString(),
        memoriesSaved: (prev?.memoriesSaved ?? 0) + memoriesSaved,
        skillPublished: Boolean(publishedPluginId || prev?.skillPublished),
        ...(publishedPluginId ? { publishedPluginId } : prev?.publishedPluginId ? { publishedPluginId: prev.publishedPluginId } : {}),
      };
      this.saveState(state);
    }
    return { memoriesSaved, skillPublished: Boolean(publishedPluginId), ...(publishedPluginId ? { publishedPluginId } : {}) };
  }

  async runPeriodicScan(options: { force?: boolean } = {}): Promise<AutoLearningScanSummary> {
    const memorySettings = this.getSettings();
    if (!options.force && !memorySettings.periodicScanEnabled) return { scannedCount: 0, memoriesSaved: 0, skillsPublished: 0, skippedReason: 'disabled' };
    if (this.scanning || this.stopped) return { scannedCount: 0, memoriesSaved: 0, skillsPublished: 0, skippedReason: 'busy' };
    if (this.options.isBusy?.()) return { scannedCount: 0, memoriesSaved: 0, skillsPublished: 0, skippedReason: 'app-busy' };

    this.scanning = true;
    try {
      const state = this.getState();
      const knownSecrets = this.options.getKnownSecrets();
      const sessions = this.options.store.listSessions()
        .filter(session => session.status === 'completed' && !session.imported)
        .slice(0, MAX_SESSIONS_PER_SCAN);
      let scannedCount = 0;
      let memoriesSaved = 0;
      let skillsPublished = 0;

      for (const session of sessions) {
        if (this.stopped) break;
        const events = this.options.store.events(session.id);
        const lastEventId = events.at(-1)?.id;
        if (!lastEventId) continue;
        const prev = state.scannedSessions[session.id];
        if (prev?.lastEventId === lastEventId) continue;

        scannedCount += 1;
        let sessionMemories = 0;
        if (memorySettings.autoCaptureEnabled) {
          try {
            sessionMemories = rememberSessionAllTurns(this.options.store, session, { enabled: true, knownSecrets }).length;
            memoriesSaved += sessionMemories;
          } catch {
            console.warn(`[auto-learning] 周期扫描记忆跳过: ${session.id}`);
          }
        }

        let publishedPluginId = prev?.publishedPluginId;
        if (memorySettings.autoSkillCaptureEnabled && !prev?.skillPublished) {
          try {
            const draft = evaluateSessionForAutoSkill(session, events, { redact: this.options.redact, knownSecrets });
            if (draft) {
              const createdId = await this.publishAutoSkill(session, draft, memorySettings.defaultLearnedSkillScope);
              if (createdId) {
                publishedPluginId = createdId;
                skillsPublished += 1;
              }
            }
          } catch (error) {
            console.warn(`[auto-learning] 周期扫描技能跳过: ${session.id}`, this.options.redact(error instanceof Error ? error.message : String(error)));
          }
        }

        state.scannedSessions[session.id] = {
          lastEventId,
          scannedAt: new Date().toISOString(),
          memoriesSaved: (prev?.memoriesSaved ?? 0) + sessionMemories,
          skillPublished: Boolean(publishedPluginId),
          ...(publishedPluginId ? { publishedPluginId } : {}),
        };
      }

      state.lastScanAt = new Date().toISOString();
      this.saveState(state);
      return { scannedCount, memoriesSaved, skillsPublished };
    } finally {
      this.scanning = false;
    }
  }

  start(): void {
    this.stopped = false;
    this.reschedule(true);
  }

  reschedule(includeStartupCatchup = false): void {
    if (this.intervalTimer) { clearInterval(this.intervalTimer); this.intervalTimer = undefined; }
    if (this.startupTimer) { clearTimeout(this.startupTimer); this.startupTimer = undefined; }
    if (this.stopped) return;
    const memorySettings = this.getSettings();
    if (!memorySettings.periodicScanEnabled) return;
    const intervalMs = Math.max(1, memorySettings.periodicScanIntervalHours) * 60 * 60 * 1000;
    this.intervalTimer = setInterval(() => { void this.runPeriodicScan().catch(() => undefined); }, intervalMs);
    this.intervalTimer.unref?.();

    if (includeStartupCatchup) {
      const lastScanAt = this.getState().lastScanAt;
      const elapsed = lastScanAt ? Date.now() - Date.parse(lastScanAt) : Number.POSITIVE_INFINITY;
      if (!Number.isFinite(elapsed) || elapsed >= intervalMs) {
        this.startupTimer = setTimeout(() => {
          this.startupTimer = undefined;
          void this.runPeriodicScan().catch(() => undefined);
        }, STARTUP_CATCHUP_DELAY_MS);
        this.startupTimer.unref?.();
      }
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.intervalTimer) { clearInterval(this.intervalTimer); this.intervalTimer = undefined; }
    if (this.startupTimer) { clearTimeout(this.startupTimer); this.startupTimer = undefined; }
  }
}

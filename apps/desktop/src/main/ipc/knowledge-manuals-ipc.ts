import { dialog } from 'electron';
import { randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { ManualProductType } from '../../../../../packages/operation-manuals/src';
import { LearningEngineService } from '../learning-engine';
import { idSchema, operationManualIdSchema, projectIdSchema } from '../security';
import { TaskEngineeringService } from '../task-engineering';
import type { MainIpcContext } from './context';

const manualProductTypeSchema = z.enum(['MES5', 'MES6', 'WMS', 'SRM', 'JMOM', 'PDA', 'COMMON']);
const manualMetadataSchema = z.object({
  productType: manualProductTypeSchema,
  productVersion: z.string().trim().max(100).optional(),
  manualVersion: z.string().trim().max(100).optional(),
  effectiveDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  scopeNote: z.string().trim().max(1000).optional(),
}).strict();

export function registerKnowledgeManualsIpc(ctx: MainIpcContext): void {
  const {
    handle, getWindow, dataRoot, store, settings, pluginManager,
    operationManualLibrary, knowledgeEngine, assertIdle,
    developmentSessionById, developmentLearningCandidate,
  } = ctx;

  const pendingManualFileSelections = new Map<string, { expiresAt: number; files: Map<string, string> }>();
  const engineering = () => new TaskEngineeringService(store, path.join(dataRoot, 'verification'));
  const learning = () => new LearningEngineService(store, dataRoot, pluginManager, engineering, text => settings.redact(text), settings);

  handle('manuals:list', () => operationManualLibrary!.list());
  handle('manuals:get', (value: unknown) => operationManualLibrary!.get(operationManualIdSchema.parse(value)) ?? null);
  handle('manuals:select-files', async () => {
    const now = Date.now();
    for (const [selectionId, selection] of pendingManualFileSelections) if (selection.expiresAt <= now) pendingManualFileSelections.delete(selectionId);
    const selected = await dialog.showOpenDialog(getWindow(), { title: '选择产品操作手册', properties: ['openFile', 'multiSelections'], filters: [{ name: '支持的手册', extensions: ['pdf', 'docx', 'xlsx', 'pptx', 'md', 'txt', 'html', 'htm'] }, { name: '所有文件', extensions: ['*'] }] });
    if (selected.canceled || !selected.filePaths.length) return null;
    if (selected.filePaths.length > 20) throw new Error('每次最多选择 20 份手册。');
    const selectionId = randomUUID();
    const files = new Map<string, string>();
    const descriptors = await Promise.all(selected.filePaths.map(async filename => {
      const id = randomUUID();
      const info = await lstat(filename);
      files.set(id, filename);
      return { id, name: path.basename(filename), size: info.size };
    }));
    pendingManualFileSelections.set(selectionId, { expiresAt: now + 60 * 60 * 1000, files });
    return { selectionId, files: descriptors };
  });
  handle('manuals:import-selected', (value: unknown) => {
    const input = z.object({
      selectionId: idSchema,
      files: z.array(z.object({ id: idSchema, metadata: manualMetadataSchema }).strict()).min(1).max(20),
    }).strict().parse(value);
    const selection = pendingManualFileSelections.get(input.selectionId);
    if (!selection || selection.expiresAt <= Date.now()) {
      pendingManualFileSelections.delete(input.selectionId);
      throw new Error('文件选择已过期，请重新选择。');
    }
    pendingManualFileSelections.delete(input.selectionId);
    const selectedIds = new Set<string>();
    const entries = input.files.map(item => {
      if (selectedIds.has(item.id)) throw new Error('不能重复导入同一个所选文件。');
      selectedIds.add(item.id);
      const filename = selection.files.get(item.id);
      if (!filename) throw new Error('导入文件不属于本次文件选择，请重新选择。');
      return { filename, metadata: item.metadata };
    });
    return operationManualLibrary!.importFiles(entries);
  });
  handle('manuals:replace-file', (value: unknown) => {
    const input = z.object({ manualId: operationManualIdSchema, selectionId: idSchema, fileId: idSchema }).strict().parse(value);
    const selection = pendingManualFileSelections.get(input.selectionId);
    if (!selection || selection.expiresAt <= Date.now()) {
      pendingManualFileSelections.delete(input.selectionId);
      throw new Error('文件选择已过期，请重新选择。');
    }
    pendingManualFileSelections.delete(input.selectionId);
    const filename = selection.files.get(input.fileId);
    if (!filename || selection.files.size !== 1) throw new Error('替换操作必须选择且仅选择一个文件。');
    return operationManualLibrary!.replaceFile(input.manualId, filename);
  });
  handle('manuals:import', async (value: unknown) => {
    const metadata = manualMetadataSchema.parse(value);
    const selected = await dialog.showOpenDialog(getWindow(), { title: '导入产品操作手册', properties: ['openFile', 'multiSelections'], filters: [{ name: '支持的手册', extensions: ['pdf', 'docx', 'xlsx', 'pptx', 'md', 'txt', 'html', 'htm'] }, { name: '所有文件', extensions: ['*'] }] });
    if (selected.canceled) return { imported: [], duplicates: [], errors: [] };
    return operationManualLibrary!.importFiles(selected.filePaths, metadata);
  });
  handle('manuals:update', (value: unknown, patchValue: unknown) => {
    const id = operationManualIdSchema.parse(value);
    const patch = z.object({ name: z.string().trim().min(1).max(200).optional(), productType: manualProductTypeSchema.optional(), productVersion: z.string().trim().max(100).optional(), manualVersion: z.string().trim().max(100).optional(), effectiveDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), scopeNote: z.string().trim().max(1000).optional() }).strict().parse(patchValue);
    return operationManualLibrary!.update(id, patch);
  });
  handle('manuals:enabled', (value: unknown, enabled: unknown) => {
    if (typeof enabled !== 'boolean') throw new Error('无效启用状态。');
    return operationManualLibrary!.setEnabled(operationManualIdSchema.parse(value), enabled);
  });
  handle('manuals:delete', (value: unknown) => operationManualLibrary!.delete(operationManualIdSchema.parse(value)));
  handle('manuals:reparse', (value: unknown) => operationManualLibrary!.reparse(operationManualIdSchema.parse(value)));
  handle('manuals:cancel', (value: unknown) => operationManualLibrary!.cancel(idSchema.parse(value)));
  handle('manuals:test-search', (value: unknown) => {
    const input = z.object({ productTypes: z.array(manualProductTypeSchema).min(1).max(7), query: z.string().trim().min(1).max(2000) }).strict().parse(value);
    return operationManualLibrary!.search(input.productTypes as ManualProductType[], input.query, 20);
  });

  handle('knowledge:sources', () => knowledgeEngine!.listSources());
  handle('knowledge:search', (value: unknown) => {
    const input = z.object({ query: z.string().trim().min(1).max(2000), system: z.enum(['MES5', 'MES6', 'WMS', '前端', '通用']).optional(), projectId: projectIdSchema.optional(), limit: z.number().int().min(1).max(100).optional() }).strict().parse(value);
    if (input.projectId && !store.listProjects().some(item => item.id === input.projectId)) throw new Error('项目未授权');
    return knowledgeEngine!.search(input);
  });
  handle('knowledge:index-project', async (value: unknown) => {
    assertIdle();
    const input = z.object({ projectId: projectIdSchema, sourceId: idSchema.optional() }).strict().parse(value);
    if (!store.listProjects().some(item => item.id === input.projectId)) throw new Error('项目未授权');
    return knowledgeEngine!.indexProject(input);
  });
  handle('knowledge:project-list', (value: unknown) => {
    const projectId = projectIdSchema.parse(value);
    if (!store.listProjects().some(item => item.id === projectId)) throw new Error('项目未授权');
    return knowledgeEngine!.listProjectKnowledge(projectId);
  });
  handle('knowledge:project-save', (value: unknown) => {
    const input = z.object({ projectId: projectIdSchema, title: z.string().trim().min(1).max(200), content: z.string().trim().min(1).max(20000), source: z.literal('user_confirmed'), confirmed: z.literal(true) }).strict().parse(value);
    return knowledgeEngine!.saveProjectKnowledge(input);
  });

  handle('learning:eligibility', (sessionValue: unknown, taskValue: unknown) => learning().eligibility(developmentSessionById(sessionValue).id, idSchema.parse(taskValue)));
  handle('learning:candidates', (sessionValue: unknown) => learning().listCandidates(developmentSessionById(sessionValue).id));
  handle('learning:create', value => {
    assertIdle();
    const input = z.object({ sessionId: idSchema, taskId: idSchema, candidateType: z.enum(['skill', 'failure_lesson']), selectedEvidenceIds: z.array(idSchema).max(100), manualConfirmation: z.boolean() }).strict().parse(value);
    developmentSessionById(input.sessionId);
    return learning().createCandidate(input);
  });
  handle('learning:update', value => {
    assertIdle();
    developmentLearningCandidate(value);
    return learning().updateCandidate(z.object({ candidateId: idSchema, expectedRevision: z.number().int().min(1), title: z.string().trim().min(1).max(120), suggestedSkillName: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(80), description: z.string().trim().min(1).max(300), draftSkillMarkdown: z.string().min(1).max(100000), systemScope: z.array(z.enum(['MES5', 'MES6', 'WMS', 'GENERAL'])).min(1).max(4) }).strict().parse(value));
  });
  handle('learning:ai-providers', () => learning().listAiProviders());
  handle('learning:ai-draft', value => {
    assertIdle();
    developmentLearningCandidate(value);
    return learning().generateAiDraft(z.object({ candidateId: idSchema, expectedRevision: z.number().int().min(1), providerId: idSchema, model: z.string().regex(/^[A-Za-z0-9._:/-]{1,160}$/), selectedEvidenceIds: z.array(idSchema).max(100), selectedExcerpt: z.string().max(8000).optional() }).strict().parse(value));
  });
  handle('learning:validate', value => {
    developmentLearningCandidate({ candidateId: idSchema.parse(value) });
    return learning().validateCandidate(idSchema.parse(value));
  });
  handle('learning:approve', value => {
    assertIdle();
    developmentLearningCandidate(value);
    return learning().approveCandidate(z.object({ candidateId: idSchema, expectedRevision: z.number().int().min(1) }).strict().parse(value));
  });
  handle('learning:publish', value => {
    assertIdle();
    developmentLearningCandidate(value);
    return learning().publishCandidate(z.object({ candidateId: idSchema, expectedRevision: z.number().int().min(1), scope: z.enum(['disabled', 'project', 'global']) }).strict().parse(value));
  });
  handle('learning:reject', value => {
    assertIdle();
    developmentLearningCandidate(value);
    return learning().rejectCandidate(z.object({ candidateId: idSchema, expectedRevision: z.number().int().min(1) }).strict().parse(value));
  });
  handle('learning:usage', value => learning().listUsage(developmentSessionById(value).id));
  handle('learning:feedback', value => {
    assertIdle();
    const input = z.object({ eventId: idSchema, feedback: z.enum(['helpful', 'not_helpful', 'incorrect']) }).strict().parse(value);
    const event = store.listSkillUsageEvents(500).find(item => item.id === input.eventId);
    if (!event) throw new Error('Skill 使用记录不存在');
    developmentSessionById(event.sessionId);
    return learning().submitFeedback(input);
  });
}

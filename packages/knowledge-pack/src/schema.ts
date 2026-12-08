import { z } from 'zod';
import type { KnowledgePackPayload } from '../../domain/src/knowledge-pack';

const text = z.string().max(2_000_000);
const short = z.string().min(1).max(4000);
const id = short.refine(value => !/[\x00-\x1f]/.test(value));
const date = z.iso.datetime({ offset: true });
const hash = z.string().regex(/^[a-f0-9]{64}$/i);
const trust = z.enum(['system', 'user_confirmed', 'untrusted_project_data', 'inferred']);
const system = z.enum(['MES5', 'MES6', 'WMS', '前端', '通用']);
const product = z.enum(['MES5', 'MES6', 'WMS', 'SRM', 'JMOM', 'PDA', 'COMMON']);
const count = z.number().int().nonnegative();
const manualVersion = { productType: product, manualVersion: short.optional(), productVersion: short.optional(), effectiveDate: short.optional() };
const dateFields = { createdAt: date, updatedAt: date };
const scoped = { projectId: id.optional(), system: system.optional() };
const manualLocator = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('pdf'), page: count }),
  z.object({ kind: z.literal('xlsx'), sheet: short, range: short.optional() }),
  z.object({ kind: z.literal('pptx'), slide: count }),
  z.object({ kind: z.enum(['docx', 'text', 'html']), lineStart: count.optional(), lineEnd: count.optional() }),
]);

export const payloadSchema: z.ZodType<KnowledgePackPayload> = z.object({
  sources: z.array(z.object({
    id, kind: z.enum(['operation_manual', 'managed_document', 'project_file', 'code_index', 'project_memory', 'expert']),
    name: short, ...scoped, status: z.enum(['active', 'disabled', 'error', 'indexing']), trust,
    version: short.optional(), contentHash: hash.optional(), ...dateFields, lastIndexedAt: date.optional(),
  })),
  documents: z.array(z.object({
    id, sourceId: id, kind: z.enum(['manual', 'requirement', 'dictionary', 'code', 'memory', 'expert']),
    title: short, locator: short, contentHash: hash, version: short.optional(), ...scoped, updatedAt: date,
    metadata: z.record(z.string(), z.union([text, z.number(), z.boolean()])).optional(),
  })),
  chunks: z.array(z.object({ id, documentId: id, ordinal: count, text, locator: short, contentHash: hash, tokenTerms: z.array(short) })),
  symbols: z.array(z.object({
    id, sourceId: id, projectId: id, filePath: short, language: short,
    kind: z.enum(['class', 'interface', 'struct', 'enum', 'function', 'method', 'sql-table', 'sql-view', 'unknown']),
    name: short, line: count, signature: text.optional(), contentHash: hash, commitHash: short.optional(),
  })),
  relations: z.array(z.object({
    id, fromId: id, toId: id, relation: z.enum(['calls', 'references', 'maps-to', 'belongs-to', 'derived-from']),
    trust, evidence: text.optional(), createdAt: date,
  })),
  projectKnowledge: z.array(z.object({
    id, projectId: id, title: short, content: text, source: z.enum(['user_confirmed', 'session_extract']), confirmed: z.boolean(), ...dateFields,
  })),
  knowledgeCases: z.array(z.object({
    id, sourceCaseId: id, title: short, product: z.enum(['MES5', 'MES6', 'WMS', 'OTHER']),
    productVersionRange: text.optional(), module: text.optional(), symptom: text, diagnosisPath: text, rootCause: text,
    resolution: text, verification: text, constraints: z.array(text), anonymizedContentHash: hash,
    status: z.literal('approved'), sharedAcrossProjects: z.boolean(), reviewerLabel: text.optional(), reviewNote: text.optional(),
    reviewedAt: date.optional(), ...dateFields,
  })),
  manuals: z.array(z.object({
    manual: z.object({
      id: z.uuid().or(z.string().regex(/^[\w-]{1,128}$/)), name: short, ...manualVersion, scopeNote: text.optional(),
      originalName: short, fileExtension: short, fileSize: count, sha256: hash,
      status: z.enum(['pending', 'processing', 'ready', 'partial', 'failed', 'disabled']),
      parserVersion: short.optional(), pageCount: count.optional(), sheetCount: count.optional(), slideCount: count.optional(),
      extractedChars: count, errorSummary: text.optional(), chunkCount: count, ...dateFields,
    }),
    chunks: z.array(z.object({
      id, manualId: id, ...manualVersion, sectionPath: z.array(text), locator: manualLocator,
      content: text, contentHash: hash, tokenEstimate: count, ordinal: count,
    })),
  })),
  experts: z.array(z.object({
    id, name: short, familyId: id,
    role: z.enum(['requirements_analyst', 'backend_developer', 'frontend_developer', 'fullstack_developer', 'test_quality',
      'project_director', 'project_manager', 'implementation_engineer', 'after_sales']).optional(),
    builtin: z.boolean(), version: count, contentHash: hash, enabled: z.boolean(), isDefault: z.boolean(),
    workflowId: id, steps: z.array(text), sources: z.array(text), skillTags: z.array(text), output: text, checks: text,
  })),
});

export const manifestSchema = z.object({
  format: z.literal('jinggong-knowledge-pack'), version: z.literal(1), exportedAt: date,
  producer: z.object({ app: z.literal('jinggong-agent'), appVersion: short }), payloadHash: hash,
  scope: z.enum(['all', 'selected']), skippedSensitive: count,
  counts: z.object({
    sources: count, documents: count, chunks: count, symbols: count, relations: count,
    projectKnowledge: count, knowledgeCases: count, manuals: count, experts: count,
  }),
});

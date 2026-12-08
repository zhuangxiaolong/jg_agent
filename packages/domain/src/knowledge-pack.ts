import type { DiagnosticKnowledgeCase } from './diagnostics';
import type { ExpertProfile } from './expert';
import type { PackageEnvelope } from './evidence';
import type { CodeIndexSymbol, KnowledgeChunk, KnowledgeDocument, KnowledgeRelation, KnowledgeSource, ProjectKnowledgeItem } from './knowledge';
import type { ManualChunk, OperationManual } from '../../operation-manuals/src';

export interface KnowledgePackPayload {
  sources: KnowledgeSource[];
  documents: KnowledgeDocument[];
  chunks: KnowledgeChunk[];
  symbols: CodeIndexSymbol[];
  relations: KnowledgeRelation[];
  projectKnowledge: ProjectKnowledgeItem[];
  knowledgeCases: DiagnosticKnowledgeCase[];
  manuals: Array<{ manual: Omit<OperationManual, 'originalStorageKey' | 'pendingReplacement' | 'resumeStatus' | 'bundled'>; chunks: ManualChunk[] }>;
  experts: ExpertProfile[];
}

export type KnowledgePackKind = keyof KnowledgePackPayload;
export type PackCounts = Record<KnowledgePackKind, number>;
export interface ExportRequest {
  scope: 'all' | 'selected';
  sourceIds?: string[];
  projectKnowledgeIds?: string[];
  knowledgeCaseIds?: string[];
  manualIds?: string[];
  expertIds?: string[];
}
export interface PackageManifest extends Omit<PackageEnvelope<KnowledgePackPayload>, 'payload'> {
  scope: ExportRequest['scope'];
  counts: PackCounts;
  skippedSensitive: number;
}
export interface ExportPreview { counts: PackCounts; estimatedBytes: number; skippedSensitive: number; product: string }
export interface ExportResult { filePath: string; counts: PackCounts; skippedSensitive: number; bytes: number }
export interface PackEntry { kind: KnowledgePackKind; id: string; title: string }
export interface ImportPreview {
  token: string;
  manifest: PackageManifest;
  additions: PackEntry[];
  duplicates: PackEntry[];
  conflicts: PackEntry[];
  skippedSensitive: number;
}
export type PackDecision = 'skip' | 'overwrite' | 'copy';
export interface ImportResult { applied: number; skipped: number; overwritten: number }
export interface KnowledgePackApi {
  packCatalog(): Promise<PackEntry[]>;
  packExportPreview(input: ExportRequest): Promise<ExportPreview>;
  packExport(input: ExportRequest): Promise<ExportResult | null>;
  packImportPreview(): Promise<ImportPreview | null>;
  packImportApply(token: string, decisions: Record<string, PackDecision>): Promise<ImportResult>;
}

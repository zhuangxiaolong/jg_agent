import type { ProductSystem } from './index';
import type { SourceKind, SourceRef } from './evidence';

export interface ContextQuery {
  text: string;
  system?: ProductSystem;
  projectId?: string;
  sessionId?: string;
  caseId?: string;
  kinds?: SourceKind[];
  maxItems?: number;
  maxChars?: number;
}

export interface ContextHit {
  id: string;
  kind: SourceKind;
  title: string;
  snippet: string;
  locator: string;
  locators: string[];
  score: number;
  scoreReasons: string[];
  trust: SourceRef['trust'];
  version?: string;
  contentHash: string;
  ref: SourceRef;
  projectId?: string;
  system?: ProductSystem;
  sourceId?: string;
}

export interface ContextResult {
  hits: ContextHit[];
  excluded: Array<{ kind: SourceKind; title: string; reason: string }>;
  stats: { elapsedMs: number; scanned: number; returned: number; chars: number };
}

export interface CitationReport {
  totalParagraphs: number;
  citedParagraphs: number;
  unknownRefs: string[];
  coverage: number;
  unverifiedParagraphs: number[];
}

export interface ContextRunResult {
  text: string;
  result: ContextResult;
  citation?: CitationReport;
}

export interface ContextApi {
  query(input: ContextQuery): Promise<ContextResult>;
  latest(sessionId: string): Promise<ContextRunResult | null>;
}

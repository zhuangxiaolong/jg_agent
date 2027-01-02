import { execFileSync, spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { existsSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const DEFAULT_TIMEOUT_MS = 30_000;

export interface FastToolsStatus {
  available: boolean;
  binaryPath?: string;
  disabled: boolean;
}

let cachedBinaryPath: string | null = null;
let worker: ChildProcessByStdio<Writable, Readable, null> | null = null;
let workerRl: readline.Interface | null = null;
let idleTimer: NodeJS.Timeout | null = null;
let nextRequestId = 1;
const pending = new Map<number, { resolve: (value: unknown) => void; reject: (reason: Error) => void; timer: NodeJS.Timeout }>();

function clearIdleTimer(): void {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
}

function scheduleIdleShutdown(): void {
  clearIdleTimer();
  idleTimer = setTimeout(() => {
    if (pending.size === 0) stopWorker();
  }, 15_000);
  idleTimer.unref();
}

function candidatePaths(): string[] {
  const candidates: string[] = [];
  if (process.env.JG_FAST_TOOLS_PATH) {
    candidates.push(process.env.JG_FAST_TOOLS_PATH);
  }
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resourcesPath) {
    candidates.push(path.join(resourcesPath, 'runtime', 'jg-fast-tools', 'jg-fast-tools.exe'));
  }
  const cwd = process.cwd();
  candidates.push(
    path.join(cwd, 'apps', 'desktop', 'resources', 'runtime', 'jg-fast-tools', 'jg-fast-tools.exe'),
    path.join(cwd, 'native', 'jg-fast-tools', 'target', 'release', 'jg-fast-tools.exe'),
  );
  return candidates;
}

export function isRustAccelDisabled(): boolean {
  return process.env.JG_DISABLE_RUST === '1' || process.env.JG_DISABLE_RUST === 'true';
}

export function resolveFastToolsBinary(): string | undefined {
  if (isRustAccelDisabled()) return undefined;
  if (cachedBinaryPath && existsSync(cachedBinaryPath)) return cachedBinaryPath;
  for (const candidate of candidatePaths()) {
    if (candidate && existsSync(candidate)) {
      cachedBinaryPath = candidate;
      return candidate;
    }
  }
  cachedBinaryPath = null;
  return undefined;
}

export function getFastToolsStatus(): FastToolsStatus {
  const disabled = isRustAccelDisabled();
  const binaryPath = disabled ? undefined : resolveFastToolsBinary();
  return { available: Boolean(binaryPath), binaryPath, disabled };
}

function updateWorkerRef(): void {
  if (!worker) {
    clearIdleTimer();
    return;
  }
  if (pending.size > 0) {
    clearIdleTimer();
    worker.ref();
  } else {
    worker.unref();
    scheduleIdleShutdown();
  }
}

function rejectAllPending(error: Error): void {
  for (const [id, entry] of pending) {
    clearTimeout(entry.timer);
    entry.reject(error);
    pending.delete(id);
  }
  updateWorkerRef();
}

function stopWorker(): void {
  clearIdleTimer();
  if (workerRl) {
    try { workerRl.close(); } catch { /* ignore */ }
    workerRl = null;
  }
  if (worker) {
    try { worker.kill(); } catch { /* ignore */ }
    worker = null;
  }
}

function ensureWorker(): ChildProcessByStdio<Writable, Readable, null> | undefined {
  if (worker && !worker.killed && worker.exitCode === null) return worker;
  const binary = resolveFastToolsBinary();
  if (!binary) return undefined;

  const child = spawn(binary, ['serve'], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  child.unref();

  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on('line', line => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: { id?: number; ok?: boolean; result?: unknown; error?: string };
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (typeof msg.id !== 'number') return;
    const entry = pending.get(msg.id);
    if (!entry) return;
    clearTimeout(entry.timer);
    pending.delete(msg.id);
    updateWorkerRef();
    if (msg.ok) {
      entry.resolve(msg.result);
    } else {
      entry.reject(new Error(msg.error || 'jg-fast-tools error'));
    }
  });

  const onClose = () => {
    if (worker === child) {
      worker = null;
      workerRl = null;
    }
    rejectAllPending(new Error('jg-fast-tools worker exited'));
  };
  child.once('error', onClose);
  child.once('exit', onClose);

  worker = child;
  workerRl = rl;
  return child;
}

export function shutdownFastToolsWorker(): void {
  stopWorker();
  rejectAllPending(new Error('jg-fast-tools worker closed'));
}

export async function callFastToolsAsync<T>(
  op: string,
  payload: unknown,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<T> {
  const child = ensureWorker();
  if (!child) throw new Error('jg-fast-tools binary unavailable');
  const id = nextRequestId++;
  const encoded = `${JSON.stringify({ id, op, payload })}\n`;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      updateWorkerRef();
      reject(new Error(`jg-fast-tools ${op} timeout after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref();
    pending.set(id, {
      resolve: value => resolve(value as T),
      reject,
      timer,
    });
    updateWorkerRef();
    child.stdin.write(encoded, err => {
      if (err) {
        clearTimeout(timer);
        pending.delete(id);
        updateWorkerRef();
        reject(err);
      }
    });
  });
}

export function callFastToolsSync<T>(
  op: string,
  payload: unknown,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): T {
  const binary = resolveFastToolsBinary();
  if (!binary) throw new Error('jg-fast-tools binary unavailable');
  const stdout = execFileSync(binary, [op], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    windowsHide: true,
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
  });
  return JSON.parse(stdout) as T;
}

// ---------- Typed P1 / P2 / P3 wrappers ----------

export interface RustScanResponse {
  root: string;
  files: Array<{ relativePath: string; absolutePath: string; size: number; mtimeMs: number }>;
  skipped: Array<{ path: string; reason: string }>;
}

export function scanRepositoryWithRust(input: {
  rootPath: string;
  maxFiles?: number;
  maxFileBytes?: number;
}): Promise<RustScanResponse> {
  return callFastToolsAsync<RustScanResponse>('scan', input, 20_000);
}

export function tokenizeForFtsWithRust(text: string, maxTokens = 1200): Promise<string> {
  return callFastToolsAsync<{ tokens: string }>('tokenize-fts', { text, maxTokens }).then(r => r.tokens);
}

export function extractExactSymbolsWithRust(text: string, maxSymbols = 128): Promise<string> {
  return callFastToolsAsync<{ symbols: string }>('extract-symbols', { text, maxSymbols }).then(r => r.symbols);
}

export function contextTermsWithRust(text: string): Promise<string[]> {
  return callFastToolsAsync<{ terms: string[] }>('context-terms', { text }).then(r => r.terms);
}

export function buildFtsQueryWithRust(query: string, maxTerms = 32): Promise<string> {
  return callFastToolsAsync<{ query: string }>('build-fts-query', { query, maxTerms }).then(r => r.query);
}

export interface RustManualParseResponse {
  blocks: Array<{
    type: 'heading' | 'paragraph' | 'list' | 'table';
    text: string;
    sectionPath: string[];
    locator:
      | { kind: 'text'; lineStart?: number; lineEnd?: number }
      | { kind: 'docx'; lineStart?: number; lineEnd?: number }
      | { kind: 'html'; lineStart?: number; lineEnd?: number }
      | { kind: 'pdf'; page: number }
      | { kind: 'xlsx'; sheet: string; range?: string }
      | { kind: 'pptx'; slide: number };
    order: number;
  }>;
  pageCount?: number;
  sheetCount?: number;
  slideCount?: number;
}

export function parseManualBlocksWithRust(input: {
  content: string;
  extension: string;
}): Promise<RustManualParseResponse> {
  return callFastToolsAsync<RustManualParseResponse>('parse-manual', input, 30_000);
}

export interface RustDictionarySearchResponse {
  query: string;
  totalMatches: number;
  matches: Array<{
    documentId: string;
    name: string;
    system: string;
    digest: string;
    line: number;
    offset: number;
    excerpt: string;
  }>;
  nextOffset: number | null;
}

export function searchDictionaryWithRust(input: {
  query: string;
  offset: number;
  limit: number;
  documents: Array<{ id: string; name: string; system: string; digest: string; content: string }>;
}): Promise<RustDictionarySearchResponse> {
  return callFastToolsAsync<RustDictionarySearchResponse>('search-dictionary', input, 20_000);
}

// ---------- v2 磁盘直读 / 多线程流水线 wrappers (1-4) ----------

export interface RustTextMatchHit {
  file: string;
  line: number;
  column: number;
  snippet: string;
}

export interface RustSearchTextResponse {
  root: string;
  scannedFiles: number;
  totalHits: number;
  truncated: boolean;
  hits: RustTextMatchHit[];
}

export function searchTextWithRust(input: {
  rootPath: string;
  pattern: string;
  isRegex?: boolean;
  caseSensitive?: boolean;
  extensions?: string[];
  maxResults?: number;
  maxFiles?: number;
  maxFileBytes?: number;
  maxSnippetChars?: number;
}): Promise<RustSearchTextResponse> {
  return callFastToolsAsync<RustSearchTextResponse>('search-text', input, 30_000);
}

export interface RustIndexedFileResult {
  relativePath: string;
  size: number;
  mtimeMs: number;
  contentHash: string;
  symbols: Array<{
    id: string;
    sourceId: string;
    projectId: string;
    filePath: string;
    language: string;
    kind: string;
    name: string;
    line: number;
    signature?: string;
    contentHash: string;
    commitHash?: string;
  }>;
  relations: Array<{
    id: string;
    fromId: string;
    toId: string;
    relation: string;
    trust: string;
    evidence: string;
    createdAt: string;
  }>;
}

export interface RustIndexRepoResponse {
  root: string;
  totalFiles: number;
  changedFiles: number;
  unchangedFiles: number;
  deletedPaths: string[];
  files: RustIndexedFileResult[];
}

export function indexRepositoryWithRust(input: {
  rootPath: string;
  projectId: string;
  sourceId: string;
  commitHash?: string;
  maxFiles?: number;
  maxFileBytes?: number;
  knownHashes?: Record<string, string>;
  now?: string;
}): Promise<RustIndexRepoResponse> {
  return callFastToolsAsync<RustIndexRepoResponse>('index-repo', input, 60_000);
}

export interface RustParseManualFileResponse extends RustManualParseResponse {
  extractedChars: number;
}

export function parseManualFileWithRust(input: {
  filePath: string;
  extension?: string;
}): Promise<RustParseManualFileResponse> {
  return callFastToolsAsync<RustParseManualFileResponse>('parse-manual-file', input, 30_000);
}

export interface RustSearchDictFileResponse {
  filePath: string;
  digest: string;
  cacheHit: boolean;
  totalMatches: number;
  matches: Array<{ line: number; offset: number; excerpt: string }>;
  nextOffset: number | null;
}

export function searchDictFileWithRust(input: {
  filePath: string;
  query: string;
  offset?: number;
  limit?: number;
}): Promise<RustSearchDictFileResponse> {
  return callFastToolsAsync<RustSearchDictFileResponse>('search-dict-file', input, 20_000);
}

export interface RustManifestDiffEntry {
  path: string;
  hash: string;
  size: number;
}

export interface RustDiffManifestResponse {
  root: string;
  totalFiles: number;
  unchangedCount: number;
  added: RustManifestDiffEntry[];
  modified: RustManifestDiffEntry[];
  deleted: string[];
}

export function diffManifestWithRust(input: {
  rootPath: string;
  baseline?: Record<string, string>;
  maxFiles?: number;
  maxFileBytes?: number;
}): Promise<RustDiffManifestResponse> {
  return callFastToolsAsync<RustDiffManifestResponse>('diff-manifest', input, 60_000);
}

// ---------- v3 原生 N-API 插件（零拷贝、零 JSON 序列化）----------

export interface JgFastNapiAddon {
  version(): string;
  tokenizeForFts(text: string, maxTokens?: number): string;
  extractExactSymbols(text: string, maxSymbols?: number): string;
  buildFtsQuery(query: string, maxTerms?: number): string;
  contextTerms(text: string): string[];
}

let cachedNapiAddon: JgFastNapiAddon | null | undefined;

export function tryLoadNapiAddon(): JgFastNapiAddon | undefined {
  if (isRustAccelDisabled()) return undefined;
  if (cachedNapiAddon !== undefined) return cachedNapiAddon ?? undefined;
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const cwd = process.cwd();
  const candidates = [
    ...(process.env.JG_FAST_NAPI_PATH ? [process.env.JG_FAST_NAPI_PATH] : []),
    ...(resourcesPath ? [path.join(resourcesPath, 'runtime', 'jg-fast-tools', 'jg_fast_napi.node')] : []),
    path.join(cwd, 'apps', 'desktop', 'resources', 'runtime', 'jg-fast-tools', 'jg_fast_napi.node'),
    path.join(cwd, 'native', 'jg-fast-napi', 'target', 'release', 'jg_fast_napi.dll'),
  ];
  for (const candidate of candidates) {
    if (!candidate || !existsSync(candidate)) continue;
    try {
      const req = typeof require === 'function' ? require : undefined;
      if (req) {
        const mod = req(candidate) as JgFastNapiAddon;
        if (mod && typeof mod.tokenizeForFts === 'function') {
          cachedNapiAddon = mod;
          return mod;
        }
      }
    } catch {
      // ignore and try next candidate
    }
  }
  cachedNapiAddon = null;
  return undefined;
}

// ---------- v3 流式 Office / mmap 日志 / 持久化倒排索引 wrappers ----------

export interface RustSearchLogMmapResponse {
  filePath: string;
  fileSize: number;
  totalLines: number;
  totalHits: number;
  truncated: boolean;
  hits: Array<{ line: number; byteOffset: number; snippet: string }>;
}

export function searchLogMmapWithRust(input: {
  filePath: string;
  pattern: string;
  isRegex?: boolean;
  caseSensitive?: boolean;
  maxResults?: number;
  maxSnippetChars?: number;
}): Promise<RustSearchLogMmapResponse> {
  return callFastToolsAsync<RustSearchLogMmapResponse>('search-log-mmap', input, 60_000);
}

export interface RustParseOfficeResponse {
  filePath: string;
  kind: string;
  sections: number;
  extractedChars: number;
  truncated: boolean;
  text: string;
}

export function parseOfficeStreamWithRust(input: {
  filePath: string;
  maxChars?: number;
}): Promise<RustParseOfficeResponse> {
  return callFastToolsAsync<RustParseOfficeResponse>('parse-office-stream', input, 60_000);
}

export interface RustIndexBuildResponse {
  indexPath: string;
  docCount: number;
  termCount: number;
  indexBytes: number;
}

export function buildInvertedIndexWithRust(input: {
  rootPath: string;
  indexPath: string;
  maxFiles?: number;
  maxFileBytes?: number;
}): Promise<RustIndexBuildResponse> {
  return callFastToolsAsync<RustIndexBuildResponse>('index-build', input, 60_000);
}

export interface RustIndexQueryResponse {
  query: string;
  totalHits: number;
  hits: Array<{ path: string; score: number }>;
}

export function queryInvertedIndexWithRust(input: {
  indexPath: string;
  query: string;
  limit?: number;
}): Promise<RustIndexQueryResponse> {
  return callFastToolsAsync<RustIndexQueryResponse>('index-query', input, 20_000);
}

export interface RustHashFilesResponse {
  results: Array<{ path: string; size?: number; sha256?: string; error?: string }>;
}

export function hashFilesWithRust(input: {
  root?: string;
  files: string[];
}): Promise<RustHashFilesResponse> {
  return callFastToolsAsync<RustHashFilesResponse>('hash-files', input, 120_000);
}

export interface RustZipCreateResponse {
  outputPath: string;
  files: number;
  bytes: number;
}

export function zipCreateWithRust(input: {
  outputPath: string;
  entries: Array<{ path: string; name?: string }>;
}): Promise<RustZipCreateResponse> {
  return callFastToolsAsync<RustZipCreateResponse>('zip-create', input, 120_000);
}

export interface RustZipExtractResponse {
  outputDir: string;
  files: number;
  bytes: number;
}

export function zipExtractWithRust(input: {
  zipPath: string;
  outputDir: string;
  maxFiles?: number;
  maxBytes?: number;
}): Promise<RustZipExtractResponse> {
  return callFastToolsAsync<RustZipExtractResponse>('zip-extract', input, 120_000);
}

export interface RustClipboardSetFilesResponse {
  ok: boolean;
  count: number;
}

export function clipboardSetFilesWithRust(input: {
  files: string[];
}): Promise<RustClipboardSetFilesResponse> {
  return callFastToolsAsync<RustClipboardSetFilesResponse>('clipboard-set-files', input, 10_000);
}

export interface RustListFilesResponse {
  files: string[];
  truncated: boolean;
}

export function listFilesWithRust(input: {
  root: string;
  maxFiles?: number;
}): Promise<RustListFilesResponse> {
  return callFastToolsAsync<RustListFilesResponse>('list-files', input, 30_000);
}

export interface RustWorkspaceIndexedFileEntry {
  path: string;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  hash: string;
  symbols?: string[];
  searchBloom?: string;
  reusedByHash: boolean;
}

export interface RustWorkspaceIndexFilesResponse {
  entries: RustWorkspaceIndexedFileEntry[];
  skipped: number;
}

export function workspaceIndexFilesWithRust(input: {
  root: string;
  files: string[];
  maxFileBytes?: number;
  maxTotalBytes?: number;
  maxFiles?: number;
  knownHashes?: string[];
}): Promise<RustWorkspaceIndexFilesResponse> {
  return callFastToolsAsync<RustWorkspaceIndexFilesResponse>('workspace-index-files', input, 60_000);
}

export interface RustListSystemFontsResponse {
  fonts: Array<{ family: string; label: string }>;
}

export function listSystemFontsWithRust(): Promise<RustListSystemFontsResponse> {
  return callFastToolsAsync<RustListSystemFontsResponse>('list-system-fonts', {}, 10_000);
}

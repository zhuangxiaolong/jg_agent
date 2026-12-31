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

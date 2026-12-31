import { BrowserWindow, WebContentsView, type WebFrameMain, type WebContents } from 'electron';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { BrowserPanelState, BrowserViewport } from '../../../../packages/domain/src';
import { browserActionSchema as actionSchema, type BrowserActionInput, type BrowserBatchStep } from '../../../../packages/agent-runtime/src/browser-tool';
import { browserViewportBounds, browserViewportSchema } from './browser-viewport';

function pageUrl(value: string): string { const url = new URL(value); if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('浏览器地址须为 HTTP 或 HTTPS'); return url.toString(); }
interface Tab { id: string; view: WebContentsView; contents: WebContents }
interface BrowserState { tabs: Tab[]; active: string; downloads: string[]; sessionId: string; visible: boolean }

const namedKeys: Record<string, number> = { Backspace: 8, Tab: 9, Enter: 13, Escape: 27, ' ': 32, PageUp: 33, PageDown: 34, End: 35, Home: 36, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Insert: 45, Delete: 46 };
const keyAliases: Record<string, string> = { Return: 'Enter', Esc: 'Escape', Space: ' ', Left: 'ArrowLeft', Up: 'ArrowUp', Right: 'ArrowRight', Down: 'ArrowDown' };

function browserDebugger(contents: WebContents) {
  const connection = contents.debugger;
  if (!connection.isAttached()) connection.attach();
  return connection;
}

async function pressKey(contents: WebContents, requested: string) {
  const key = keyAliases[requested] ?? requested;
  const functionKey = /^F([1-9]|1[0-9]|2[0-4])$/.exec(key);
  const virtualKey = namedKeys[key] ?? (functionKey ? 111 + Number(functionKey[1]) : /^[a-z0-9]$/i.test(key) ? key.toUpperCase().charCodeAt(0) : undefined);
  const text = key === 'Enter' ? '\r' : [...key].length === 1 ? key : '';
  if (!virtualKey && !text) throw new Error(`浏览器不支持该按键：${requested}`);
  const connection = browserDebugger(contents);
  const options = { key, windowsVirtualKeyCode: virtualKey };
  await connection.sendCommand('Input.dispatchKeyEvent', { ...options, type: text ? 'keyDown' : 'rawKeyDown', ...(text ? { text } : {}) });
  await connection.sendCommand('Input.dispatchKeyEvent', { ...options, type: 'keyUp' });
}

function elapsedMs(started: number): number {
  return Math.round((performance.now() - started) * 10) / 10;
}

function waitForNavigationReady(contents: WebContents, timeoutMs = 8000): Promise<void> {
  return new Promise(resolve => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      contents.removeListener('dom-ready', finish);
      contents.removeListener('did-stop-loading', finish);
      contents.removeListener('did-fail-load', finish);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    contents.once('dom-ready', finish);
    contents.once('did-stop-loading', finish);
    contents.once('did-fail-load', finish);
  });
}

async function loadPageUrl(contents: WebContents, url: string, waitUntil: 'domcontentloaded' | 'load' = 'load', timeoutMs = 15000): Promise<void> {
  if (waitUntil !== 'domcontentloaded') {
    await contents.loadURL(url);
    return;
  }
  const ready = waitForNavigationReady(contents, timeoutMs);
  const loading = contents.loadURL(url);
  // 防止 dom-ready 提前返回后 loadURL 被拒绝成为未处理的 Promise 异常。
  loading.catch(() => {});
  await ready;
}

async function waitForCondition(frame: WebFrameMain, step: { selector?: string; text?: string; url?: string; timeoutMs?: number }): Promise<void> {
  const timeoutMs = step.timeoutMs ?? 5000;
  if (!step.selector && !step.text && !step.url) {
    await new Promise(resolve => setTimeout(resolve, Math.min(timeoutMs, 1000)));
    return;
  }
  const matched = await frame.executeJavaScript(`(async () => {
    const target = ${JSON.stringify({ selector: step.selector ?? '', text: step.text ?? '', url: step.url ?? '', timeoutMs })};
    const deadline = Date.now() + target.timeoutMs;
    const isReady = () => {
      if (target.url && !location.href.includes(target.url)) return false;
      if (target.selector) {
        const el = document.querySelector(target.selector);
        if (!el || !(el instanceof HTMLElement)) return false;
        if (el.offsetParent === null && el.getClientRects().length === 0) return false;
      }
      if (target.text && !(document.body?.innerText || '').includes(target.text)) return false;
      return true;
    };
    while (Date.now() <= deadline) {
      if (isReady()) return true;
      await new Promise(r => setTimeout(r, 100));
    }
    return false;
  })()`, true) as boolean;
  if (!matched) {
    const desc = [step.selector && `selector=${step.selector}`, step.text && `text=${step.text}`, step.url && `url=${step.url}`].filter(Boolean).join(', ');
    throw new Error(`等待页面条件超时（${timeoutMs}ms）：${desc}`);
  }
}

async function pointerGesture(contents: WebContents, action: BrowserActionInput | BrowserBatchStep) {
  const { x, y, toX, toY } = action;
  const drag = action.action === 'drag';
  const steps = Math.max(1, Math.min(32, action.steps ?? 3));
  if (x === undefined || y === undefined || (drag && (toX === undefined || toY === undefined))) throw new Error('请提供浏览器视口坐标');
  const end = drag ? { x: toX!, y: toY! } : { x, y };
  const connection = browserDebugger(contents);
  await connection.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await connection.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
  try {
    if (drag) for (let step = 1; step <= steps; step++) {
      await connection.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x + (end.x - x) * step / steps, y: y + (end.y - y) * step / steps, button: 'left', buttons: 1 });
    }
  } finally {
    await connection.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', ...end, button: 'left', buttons: 0, clickCount: 1 });
  }
}

/** 网页运行于独立 WebContents，无本机 Node 和应用 IPC。面板只负责展示会话网页。 */
export class BrowserManager {
  private readonly states = new Map<string, BrowserState>();
  private viewport?: BrowserViewport;
  private readonly onResize = () => this.layout();
  private readonly onNavigate = (_event: unknown, _url: string, _inPlace: boolean, mainFrame: boolean) => {
    if (mainFrame) { this.viewport = undefined; this.layout(); }
  };
  constructor(private readonly owner: BrowserWindow, private readonly root: string) {
    owner.on('resize', this.onResize);
    owner.webContents.on('did-start-navigation', this.onNavigate);
  }
  private state(sessionId: string): BrowserState {
    const existing = this.states.get(sessionId); if (existing) return existing;
    const state: BrowserState = { tabs: [], active: '', downloads: [], sessionId, visible: false };
    this.states.set(sessionId, state);
    this.newTab(state); return state;
  }
  private partitionFor(sessionId: string): string {
    const safeId = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_');
    return `persist:jinggong-browser-${safeId}`;
  }
  private newTab(state: BrowserState, contents?: WebContents): Tab {
    const partition = this.partitionFor(state.sessionId);
    const view = new WebContentsView(contents ? { webContents: contents } : { webPreferences: { partition, contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true, backgroundThrottling: false } });
    const tab = { id: randomUUID(), view, contents: view.webContents }; state.tabs.push(tab);
    if (contents) contents.setBackgroundThrottling(false);
    // 从后台首次打开时没有面板尺寸，给报表设计器一个可布局的视口。
    view.setBounds({ x: 0, y: 0, width: 1280, height: 800 });
    view.setVisible(false);
    this.owner.contentView.addChildView(view); state.active = tab.id;
    view.webContents.setWindowOpenHandler(details => {
      try { if (details.url && details.url !== 'about:blank') pageUrl(details.url); } catch { return { action: 'deny' }; }
      return { action: 'allow', createWindow: options => this.newTab(state, (options as { webContents?: WebContents }).webContents).contents };
    });
    view.webContents.on('will-navigate', (event, url) => { try { pageUrl(url); } catch { event.preventDefault(); } });
    const publish = () => this.publish(state);
    view.webContents.on('did-start-loading', publish);
    view.webContents.on('did-stop-loading', publish);
    view.webContents.on('did-navigate', publish);
    view.webContents.on('did-navigate-in-page', publish);
    view.webContents.on('page-title-updated', publish);
    view.webContents.session.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
    if (!(view.webContents.session as any).__jinggongDownloads) {
      (view.webContents.session as any).__jinggongDownloads = true;
      view.webContents.session.on('will-download', (_event, item, contents) => {
        const target = [...this.states.values()].find(state => state.tabs.some(tab => tab.contents === contents));
        if (!target) { item.cancel(); return; }
        const folder = path.join(this.root, 'exports/browser'); mkdirSync(folder, { recursive: true });
        const filename = path.join(folder, `${randomUUID()}-${path.basename(item.getFilename()).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')}`);
        item.setSavePath(filename); item.once('done', (_event, status) => { if (status === 'completed') { target.downloads.push(filename); this.publish(target); } });
      });
    }
    this.layout(); this.publish(state); return tab;
  }
  private layout(): void {
    if (this.owner.isDestroyed()) return;
    const viewport = this.viewport;
    const bounds = viewport?.bounds ? browserViewportBounds(viewport.bounds, this.owner.getContentSize(), this.owner.webContents.getZoomFactor()) : undefined;
    for (const state of this.states.values()) for (const tab of state.tabs) {
      const visible = !!(state.visible && viewport?.visible && state.sessionId === viewport.sessionId && tab.id === state.active && bounds?.width && bounds.height);
      if (visible && bounds) tab.view.setBounds(bounds);
      tab.view.setVisible(visible);
    }
  }
  private status(state: BrowserState): BrowserPanelState {
    return { sessionId: state.sessionId, visible: state.visible, tabs: state.tabs.filter(tab => !tab.contents.isDestroyed()).map(tab => ({ id: tab.id, title: tab.contents.getTitle() || '新标签页', url: tab.contents.getURL(), active: tab.id === state.active, canGoBack: tab.contents.navigationHistory.canGoBack(), canGoForward: tab.contents.navigationHistory.canGoForward(), loading: tab.contents.isLoading() })), downloads: state.downloads.slice(-20) };
  }
  private publish(state: BrowserState): void {
    if (!this.owner.isDestroyed() && !this.owner.webContents.isDestroyed() && this.states.get(state.sessionId) === state) this.owner.webContents.send('browser:state', this.status(state));
  }
  getState(sessionId: string): BrowserPanelState {
    const state = this.states.get(sessionId);
    return state ? this.status(state) : { sessionId, visible: false, tabs: [], downloads: [] };
  }
  setViewport(input: unknown): void {
    const viewport = browserViewportSchema.parse(input);
    if (!viewport.visible && this.viewport?.sessionId !== viewport.sessionId) return;
    this.viewport = viewport;
    this.layout();
  }
  hide(sessionId: string): void {
    const state = this.states.get(sessionId);
    if (state) { state.visible = false; this.layout(); this.publish(state); }
  }
  async open(sessionId: string, url?: string): Promise<void> { await this.action(sessionId, { action: 'open', ...(url ? { url } : {}) }); }
  async action(sessionId: string, input: unknown, showPanelOnOpen = true): Promise<{ text: string; imageUrl?: string }> {
    const startedAt = performance.now();
    const action = actionSchema.parse(input);
    if (action.action === 'http_status') {
      if (!action.url) throw new Error('请提供待验证的 HTTP(S) 地址');
      const url = pageUrl(action.url);
      const headers = action.headers ?? {};
      if (Object.keys(headers).some(name => /^(host|connection|content-length|cookie|origin|referer)$/i.test(name))) throw new Error('HTTP 请求头包含不允许的字段');
      const response = await fetch(url, { method: 'GET', headers, redirect: 'manual', credentials: 'omit', signal: AbortSignal.timeout(action.timeoutMs ?? 10000) });
      const reader = response.body?.getReader();
      const chunks: Uint8Array[] = [];
      let byteLength = 0;
      while (reader && byteLength < 24000) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = value.subarray(0, 24000 - byteLength);
        chunks.push(chunk);
        byteLength += chunk.byteLength;
        if (chunk.byteLength !== value.byteLength) { await reader.cancel(); break; }
      }
      if (reader && byteLength >= 24000) await reader.cancel();
      const body = Buffer.concat(chunks).toString('utf8');
      return { text: JSON.stringify({ method: 'GET', url, status: response.status, body, timings: { totalMs: elapsedMs(startedAt) } }) };
    }
    const state = this.state(sessionId);
    if (action.tabId) { if (!state.tabs.some(tab => tab.id === action.tabId)) throw new Error('浏览器标签不存在'); state.active = action.tabId; this.layout(); this.publish(state); }
    let tab = state.tabs.find(tab => tab.id === state.active)!;
    let contents = tab.contents;
    const snapshotMode = action.snapshotMode ?? (action.returnSnapshot === false ? 'none' : 'full');

    if (action.action === 'screenshot') {
      const screenshot = await contents.capturePage(undefined, { stayHidden: true });
      if (screenshot.isEmpty()) throw new Error('浏览器截图为空，请等待页面完成渲染后重试');
      const format = action.imageFormat ?? 'jpeg';
      const quality = action.imageQuality ?? 75;
      const imageUrl = format === 'png'
        ? screenshot.toDataURL()
        : `data:image/jpeg;base64,${screenshot.toJPEG(quality).toString('base64')}`;
      return { text: JSON.stringify({ ...this.status(state), imageFormat: format, timings: { totalMs: elapsedMs(startedAt) } }), imageUrl };
    }

    const actionStartedAt = performance.now();
    if (action.action === 'batch') {
      if (!action.batch?.length) throw new Error('请提供 batch 操作步骤');
      let completedSteps = 0;
      let lastEvaluate: unknown;
      for (const step of action.batch) {
        if (step.tabId) {
          if (!state.tabs.some(item => item.id === step.tabId)) throw new Error('浏览器标签不存在');
          state.active = step.tabId;
          this.layout();
          this.publish(state);
          tab = state.tabs.find(item => item.id === state.active)!;
          contents = tab.contents;
        }
        try {
          const stepResult = await this.executeStep(state, contents, step, showPanelOnOpen);
          if (stepResult !== undefined) lastEvaluate = stepResult;
          completedSteps++;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          throw new Error(`batch 第 ${completedSteps + 1} 步（${step.action}）失败：${message}`);
        }
      }
      const actionMs = elapsedMs(actionStartedAt);
      if (snapshotMode === 'none') {
        return { text: JSON.stringify({ ...this.status(state), completedSteps, ...(lastEvaluate !== undefined ? { result: lastEvaluate } : {}), timings: { actionMs, snapshotMs: 0, totalMs: elapsedMs(startedAt) } }).slice(0, 60000) };
      }
      const snapshotStartedAt = performance.now();
      const frames = await this.snapshotFrames(contents, snapshotMode);
      const snapshotMs = elapsedMs(snapshotStartedAt);
      return { text: JSON.stringify({ ...this.status(state), completedSteps, ...(lastEvaluate !== undefined ? { result: lastEvaluate } : {}), frames, timings: { actionMs, snapshotMs, totalMs: elapsedMs(startedAt) } }).slice(0, 60000) };
    }

    const evalResult = await this.executeStep(state, contents, action, showPanelOnOpen);
    const actionMs = elapsedMs(actionStartedAt);
    if (action.action === 'evaluate') {
      return { text: JSON.stringify({ result: evalResult, ...this.status(state), timings: { actionMs, snapshotMs: 0, totalMs: elapsedMs(startedAt) } }).slice(0, 50000) };
    }
    if (snapshotMode === 'none' && action.action !== 'snapshot') {
      return { text: JSON.stringify({ ...this.status(state), timings: { actionMs, snapshotMs: 0, totalMs: elapsedMs(startedAt) } }) };
    }
    const snapshotStartedAt = performance.now();
    const snapshots = await this.snapshotFrames(contents, snapshotMode === 'none' ? 'full' : snapshotMode);
    const snapshotMs = elapsedMs(snapshotStartedAt);
    return { text: JSON.stringify({ ...this.status(state), frames: snapshots, timings: { actionMs, snapshotMs, totalMs: elapsedMs(startedAt) } }).slice(0, 60000) };
  }
  private async executeStep(state: BrowserState, contents: WebContents, action: BrowserActionInput | BrowserBatchStep, showPanelOnOpen: boolean): Promise<unknown> {
    if (action.action === 'open') {
      if (action.showPanel ?? showPanelOnOpen) { state.visible = true; this.layout(); this.publish(state); }
      if (action.url) await loadPageUrl(contents, pageUrl(action.url), action.waitUntil ?? 'load', action.timeoutMs ?? 15000);
      return undefined;
    }
    if (action.action === 'back') {
      if (contents.navigationHistory.canGoBack()) {
        const ready = waitForNavigationReady(contents, action.timeoutMs ?? 8000);
        contents.navigationHistory.goBack();
        await ready;
      }
      return undefined;
    }
    if (action.action === 'forward') {
      if (contents.navigationHistory.canGoForward()) {
        const ready = waitForNavigationReady(contents, action.timeoutMs ?? 8000);
        contents.navigationHistory.goForward();
        await ready;
      }
      return undefined;
    }
    if (action.action === 'reload') {
      const ready = waitForNavigationReady(contents, action.timeoutMs ?? 8000);
      contents.reload();
      await ready;
      return undefined;
    }
    if (action.action === 'click_at' || action.action === 'drag') {
      await pointerGesture(contents, action);
      return undefined;
    }
    if (action.action === 'snapshot' || action.action === 'tab') return undefined;
    const frames = contents.mainFrame.framesInSubtree;
    const frame = action.frame ? frames.find(item => `${item.processId}:${item.routingId}` === action.frame) : contents.mainFrame;
    if (!frame) throw new Error('页面框架已变化，请重新读取页面');
    if (action.action === 'wait') {
      await waitForCondition(frame, action);
      return undefined;
    }
    if (action.action === 'evaluate') {
      if (!action.script?.trim()) throw new Error('请提供页面脚本');
      return frame.executeJavaScript(action.script, true);
    }
    const result = await frame.executeJavaScript(`(async () => {
      const args = ${JSON.stringify(action)};
      const element = args.ref ? document.querySelector('[data-jinggong-ref="' + CSS.escape(args.ref) + '"]') : args.selector ? document.querySelector(args.selector) : document.activeElement;
      if (!element || !(element instanceof HTMLElement)) throw Error('未找到页面元素，请重新读取页面');
      const rect = element.getBoundingClientRect();
      if (rect.top < 0 || rect.bottom > window.innerHeight || rect.left < 0 || rect.right > window.innerWidth) {
        element.scrollIntoView({ block: 'nearest', behavior: 'instant' });
      }
      element.focus({ preventScroll: true });
      if (args.action === 'click') element.click();
      if (args.action === 'fill') {
        if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) { const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(prototype, 'value').set.call(element, args.value || ''); }
        else if (element.isContentEditable) element.textContent = args.value || '';
        else throw Error('该元素不支持填写');
        element.dispatchEvent(new Event('input', { bubbles: true })); element.dispatchEvent(new Event('change', { bubbles: true }));
      }
      if (args.action === 'select') { if (!(element instanceof HTMLSelectElement)) throw Error('该元素不是下拉框'); element.value = args.value || ''; element.dispatchEvent(new Event('change', { bubbles: true })); }
      return { done: true };
    })()`, true) as { done?: boolean };
    if (!result?.done) throw new Error('浏览器操作未完成');
    if (action.action === 'press') await pressKey(contents, action.key || 'Enter');
    return undefined;
  }
  private async snapshotFrames(contents: WebContents, mode: 'compact' | 'full') {
    const frames = contents.mainFrame.framesInSubtree.slice(0, 16);
    const settled = await Promise.allSettled(frames.map(frame => this.snapshot(frame, mode)));
    return settled.filter((item): item is PromiseFulfilledResult<{ frame: string; [key: string]: unknown }> => item.status === 'fulfilled').map(item => item.value);
  }
  private async snapshot(frame: WebFrameMain, mode: 'compact' | 'full') {
    const maxElements = mode === 'compact' ? 120 : 300;
    const maxText = mode === 'compact' ? 3000 : 16000;
    const maxOptions = mode === 'compact' ? 30 : 100;
    const result = await frame.executeJavaScript(`(() => {
      let index = 0;
      const elements = [];
      const nodes = document.querySelectorAll('a,button,input,textarea,select,[role="button"],[contenteditable="true"]');
      for (const e of nodes) {
        if (elements.length >= ${maxElements}) break;
        if (e.offsetParent === null && e.getClientRects().length === 0) continue;
        const ref = 'e' + (++index);
        if (e.getAttribute('data-jinggong-ref') !== ref) e.setAttribute('data-jinggong-ref', ref);
        elements.push({ ref, tag: e.tagName.toLowerCase(), type: e.type || '', text: (e.getAttribute('aria-label') || e.innerText || e.getAttribute('placeholder') || '').slice(0, 200), value: e.type === 'password' ? '[密码输入框]' : (e.value || '').slice(0, 200), options: e instanceof HTMLSelectElement ? [...e.options].slice(0, ${maxOptions}).map(o => ({ value: o.value, text: o.text })) : undefined });
      }
      return { title: document.title, url: location.href, text: (document.body?.innerText || '').slice(0, ${maxText}), elements };
    })()`) as Record<string, unknown>;
    return { frame: `${frame.processId}:${frame.routingId}`, ...result };
  }
  closeSession(sessionId: string): void {
    const state = this.states.get(sessionId); if (!state) return;
    this.states.delete(sessionId);
    if (this.viewport?.sessionId === sessionId) this.viewport = undefined;
    for (const tab of state.tabs) {
      if (!this.owner.isDestroyed()) this.owner.contentView.removeChildView(tab.view);
      if (!tab.contents.isDestroyed()) tab.contents.close();
    }
  }
  close(): void {
    this.owner.removeListener('resize', this.onResize);
    if (!this.owner.webContents.isDestroyed()) this.owner.webContents.removeListener('did-start-navigation', this.onNavigate);
    for (const id of [...this.states.keys()]) this.closeSession(id);
  }
}

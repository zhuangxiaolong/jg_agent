import { BrowserWindow, WebContentsView, type WebFrameMain, type WebContents } from 'electron';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { BrowserPanelState, BrowserViewport } from '../../../../packages/domain/src';
import { browserActionSchema as actionSchema } from '../../../../packages/agent-runtime/src/browser-tool';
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

async function pointerGesture(contents: WebContents, action: ReturnType<typeof actionSchema.parse>) {
  const { x, y, toX, toY } = action;
  const drag = action.action === 'drag';
  if (x === undefined || y === undefined || (drag && (toX === undefined || toY === undefined))) throw new Error('请提供浏览器视口坐标');
  const end = drag ? { x: toX!, y: toY! } : { x, y };
  const connection = browserDebugger(contents);
  await connection.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await connection.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
  try {
    if (drag) for (let step = 1; step <= 8; step++) {
      await connection.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x + (end.x - x) * step / 8, y: y + (end.y - y) * step / 8, button: 'left', buttons: 1 });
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
    const action = actionSchema.parse(input);
    if (action.action === 'http_status') {
      if (!action.url) throw new Error('请提供待验证的 HTTP(S) 地址');
      const url = pageUrl(action.url);
      const headers = action.headers ?? {};
      if (Object.keys(headers).some(name => /^(host|connection|content-length|cookie|origin|referer)$/i.test(name))) throw new Error('HTTP 请求头包含不允许的字段');
      const response = await fetch(url, { method: 'GET', headers, redirect: 'manual', credentials: 'omit', signal: AbortSignal.timeout(10000) });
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
      return { text: JSON.stringify({ method: 'GET', url, status: response.status, body }) };
    }
    const state = this.state(sessionId);
    if (action.tabId) { if (!state.tabs.some(tab => tab.id === action.tabId)) throw new Error('浏览器标签不存在'); state.active = action.tabId; this.layout(); this.publish(state); }
    const tab = state.tabs.find(tab => tab.id === state.active)!;
    const contents = tab.contents;
    if (action.action === 'open') {
      if (action.showPanel ?? showPanelOnOpen) { state.visible = true; this.layout(); this.publish(state); }
      if (action.url) await contents.loadURL(pageUrl(action.url));
    }
    else if (action.action === 'back' && contents.navigationHistory.canGoBack()) contents.navigationHistory.goBack();
    else if (action.action === 'forward' && contents.navigationHistory.canGoForward()) contents.navigationHistory.goForward();
    else if (action.action === 'reload') contents.reload();
    else if (action.action === 'screenshot') {
      const screenshot = await contents.capturePage(undefined, { stayHidden: true });
      if (screenshot.isEmpty()) throw new Error('浏览器截图为空，请等待页面完成渲染后重试');
      return { text: JSON.stringify(this.status(state)), imageUrl: screenshot.toDataURL() };
    }
    else if (action.action === 'click_at' || action.action === 'drag') await pointerGesture(contents, action);
    else if (action.action !== 'snapshot' && action.action !== 'tab') {
      const frames = contents.mainFrame.framesInSubtree;
      const frame = action.frame ? frames.find(item => `${item.processId}:${item.routingId}` === action.frame) : contents.mainFrame;
      if (!frame) throw new Error('页面框架已变化，请重新读取页面');
      if (action.action === 'evaluate') { if (!action.script?.trim()) throw new Error('请提供页面脚本'); const value = await frame.executeJavaScript(action.script, true); return { text: JSON.stringify({ result: value, ...this.status(state) }).slice(0, 50000) }; }
      const result = await frame.executeJavaScript(`(async () => {
        const args = ${JSON.stringify(action)};
        const element = args.ref ? document.querySelector('[data-jinggong-ref="' + CSS.escape(args.ref) + '"]') : args.selector ? document.querySelector(args.selector) : document.activeElement;
        if (!element || !(element instanceof HTMLElement)) throw Error('未找到页面元素，请重新读取页面');
        element.scrollIntoView({ block: 'center' }); element.focus();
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
    }
    const snapshots = [];
    for (const frame of contents.mainFrame.framesInSubtree.slice(0, 16)) {
      try { snapshots.push(await this.snapshot(frame)); } catch { /* 页面跳转时已销毁的框架在下一次快照重新获取。 */ }
    }
    return { text: JSON.stringify({ ...this.status(state), frames: snapshots }).slice(0, 60000) };
  }
  private async snapshot(frame: WebFrameMain) {
    const result = await frame.executeJavaScript(`(() => {
      let index = 0;
      const elements = [...document.querySelectorAll('a,button,input,textarea,select,[role="button"],[contenteditable="true"]')].filter(e => e.getClientRects().length).slice(0, 300).map(e => {
        const ref = 'e' + (++index); e.setAttribute('data-jinggong-ref', ref);
        return { ref, tag: e.tagName.toLowerCase(), type: e.type || '', text: (e.getAttribute('aria-label') || e.innerText || e.getAttribute('placeholder') || '').slice(0, 200), value: e.type === 'password' ? '[密码输入框]' : (e.value || '').slice(0, 200), options: e instanceof HTMLSelectElement ? [...e.options].slice(0,100).map(o => ({ value: o.value, text: o.text })) : undefined };
      });
      return { title: document.title, url: location.href, text: (document.body?.innerText || '').slice(0, 16000), elements };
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

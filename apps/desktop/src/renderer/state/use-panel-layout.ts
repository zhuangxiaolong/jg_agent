import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import type { DesktopApi, LayoutPreferences, WorkMode } from '../../../../../packages/domain/src';
import { defaultLayout, message } from '../utils/session-format';

export type ResizeKind = 'left' | 'right' | 'composer' | 'standalone' | 'browser';
interface PanelResizeDrag { kind: ResizeKind; startX: number; startY: number; startValue: number; latest: number; pointerId: number; handle: HTMLButtonElement }

export function layoutForMode(layout: LayoutPreferences, mode: WorkMode): LayoutPreferences {
  const rightVisibleByMode = layout.rightVisibleByMode ?? { development: true, delivery: false };
  return { ...layout, rightVisibleByMode, rightVisible: rightVisibleByMode[mode] };
}

function resizeValue(kind: ResizeKind, current: LayoutPreferences) {
  return kind === 'left' ? current.leftWidth ?? 220 : kind === 'right' ? current.rightWidth ?? 420 : kind === 'composer' ? current.composerHeight ?? 110 : kind === 'standalone' ? current.standaloneSessionsHeight ?? 30 : current.browserWidthPercent ?? 58;
}

function resizePatch(kind: ResizeKind, value: number): Partial<LayoutPreferences> {
  return kind === 'left' ? { leftWidth: value } : kind === 'right' ? { rightWidth: value } : kind === 'composer' ? { composerHeight: value } : kind === 'standalone' ? { standaloneSessionsHeight: value } : { browserWidthPercent: value };
}

export function usePanelLayout(options: {
  api: DesktopApi;
  mode: WorkMode;
  onLayoutSaved: (saved: LayoutPreferences) => void;
  onError: (text: string) => void;
}) {
  const { api, mode, onLayoutSaved, onError } = options;
  const [storedLayout, setLayout] = useState<LayoutPreferences>(defaultLayout);
  const layout = layoutForMode(storedLayout, mode);
  const layoutRef = useRef<LayoutPreferences>(layout);
  layoutRef.current = layout;
  const initialized = useRef(false);
  const activeMode = useRef(mode);
  activeMode.current = mode;
  const layoutRevision = useRef(0);
  const savedLayoutRef = useRef<LayoutPreferences>(defaultLayout);
  const layoutQueue = useRef<Promise<void>>(Promise.resolve());
  const resizeDrag = useRef<PanelResizeDrag | null>(null);
  const onLayoutSavedRef = useRef(onLayoutSaved);
  const onErrorRef = useRef(onError);
  onLayoutSavedRef.current = onLayoutSaved;
  onErrorRef.current = onError;

  const resetLayout = useCallback((next: LayoutPreferences) => {
    // 布局跨模式共享同一份实时状态，切换时的缓存快照不能覆盖刚保存的偏好。
    if (initialized.current) return;
    initialized.current = true;
    layoutRef.current = layoutForMode(next, activeMode.current);
    savedLayoutRef.current = next;
    setLayout(next);
  }, []);

  const resizeBounds = useCallback((kind: ResizeKind) => {
    const current = layoutRef.current;
    if (kind === 'browser') {
      const available = document.querySelector('.workspace-body')?.clientWidth ?? window.innerWidth;
      const min = Math.max(25, Math.min(80, available > 0 ? Math.ceil((320 / available) * 100) : 25));
      const max = Math.max(min, Math.min(80, available > 0 ? Math.floor(((available - 300) / available) * 100) : 80));
      return { min, max };
    }
    const min = kind === 'left' ? 200 : kind === 'right' ? 320 : kind === 'composer' ? 80 : 15;
    let max = kind === 'left' ? 520 : kind === 'right' ? 840 : kind === 'composer' ? 400 : 75;
    if (kind === 'left' || kind === 'right') {
      const responsiveMax = kind === 'left' ? 520 : window.innerWidth <= 1199 ? 600 : window.innerWidth <= 1439 ? 720 : 840;
      max = Math.min(max, responsiveMax);
      const other = kind === 'left' ? current.rightVisible ? current.rightWidth ?? 420 : 0 : current.leftVisible ? current.leftWidth ?? 220 : 0;
      max = Math.min(max, window.innerWidth - other - 360);
    } else if (kind === 'composer') {
      const available = document.querySelector('.conversation')?.clientHeight ?? window.innerHeight;
      max = Math.min(max, Math.round(available * 0.5));
    }
    return { min, max: Math.max(min, max) };
  }, []);

  const changeLayout = useCallback((patch: Partial<LayoutPreferences>) => {
    const revision = ++layoutRevision.current;
    const next = { ...layoutRef.current, ...patch };
    if (patch.rightVisible !== undefined) {
      next.rightVisibleByMode = { ...layoutForMode(layoutRef.current, mode).rightVisibleByMode!, [mode]: patch.rightVisible };
    }
    layoutRef.current = next;
    setLayout(next);
    layoutQueue.current = layoutQueue.current.catch(() => {}).then(async () => {
      try {
        const saved = await api.saveLayout(next);
        savedLayoutRef.current = saved;
        onLayoutSavedRef.current(saved);
      } catch (reason) {
        if (layoutRevision.current === revision) {
          layoutRef.current = layoutForMode(savedLayoutRef.current, activeMode.current);
          setLayout(savedLayoutRef.current);
        }
        onErrorRef.current(`布局保存失败：${message(reason)}`);
      }
    });
  }, [api, mode]);

  const beginResize = useCallback((kind: ResizeKind, event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const startValue = resizeValue(kind, layoutRef.current);
    const handle = event.currentTarget;
    resizeDrag.current = { kind, startX: event.clientX, startY: event.clientY, startValue, latest: startValue, pointerId: event.pointerId, handle };
    handle.dataset.resizing = 'true';
    document.body.dataset.resizing = kind === 'left' || kind === 'right' || kind === 'browser' ? 'column' : 'row';
    handle.setPointerCapture(event.pointerId);
  }, []);

  const adjustResize = useCallback((kind: ResizeKind, event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'Home') {
      event.preventDefault();
      changeLayout(resizePatch(kind, kind === 'left' ? 220 : kind === 'right' ? 420 : kind === 'composer' ? 110 : kind === 'standalone' ? 30 : 58));
      return;
    }
    const step = kind === 'standalone' || kind === 'browser' ? (event.shiftKey ? 10 : 5) : event.shiftKey ? 40 : 12;
    let delta = 0;
    if (kind === 'left') delta = event.key === 'ArrowRight' ? step : event.key === 'ArrowLeft' ? -step : 0;
    else if (kind === 'right' || kind === 'browser') delta = event.key === 'ArrowLeft' ? step : event.key === 'ArrowRight' ? -step : 0;
    else delta = event.key === 'ArrowUp' ? step : event.key === 'ArrowDown' ? -step : 0;
    if (!delta) return;
    event.preventDefault();
    const value = resizeValue(kind, layoutRef.current);
    const { min, max } = resizeBounds(kind);
    changeLayout(resizePatch(kind, Math.max(min, Math.min(max, value + delta))));
  }, [changeLayout, resizeBounds]);

  useEffect(() => {
    function move(event: PointerEvent) {
      const drag = resizeDrag.current;
      if (!drag || event.pointerId !== drag.pointerId) return;
      const { min, max } = resizeBounds(drag.kind);
      if (drag.kind === 'standalone') {
        const sidebarHeight = document.querySelector<HTMLElement>('#project-sidebar')?.clientHeight ?? window.innerHeight;
        const deltaPercent = sidebarHeight > 0 ? (drag.startY - event.clientY) / sidebarHeight * 100 : 0;
        drag.latest = Math.max(min, Math.min(max, Math.round(drag.startValue + deltaPercent)));
      } else if (drag.kind === 'browser') {
        const workspaceWidth = document.querySelector<HTMLElement>('.workspace-body')?.clientWidth ?? window.innerWidth;
        const deltaPercent = workspaceWidth > 0 ? (drag.startX - event.clientX) / workspaceWidth * 100 : 0;
        drag.latest = Math.max(min, Math.min(max, Math.round(drag.startValue + deltaPercent)));
      } else {
        const delta = drag.kind === 'left' ? event.clientX - drag.startX : drag.kind === 'right' ? drag.startX - event.clientX : drag.startY - event.clientY;
        drag.latest = Math.max(min, Math.min(max, Math.round(drag.startValue + delta)));
      }
      const variable = drag.kind === 'left' ? '--sidebar-width' : drag.kind === 'right' ? '--inspector-width' : drag.kind === 'composer' ? '--composer-height' : drag.kind === 'standalone' ? '--standalone-height' : '--browser-width';
      const unit = drag.kind === 'standalone' || drag.kind === 'browser' ? '%' : 'px';
      document.querySelector<HTMLElement>('.dock-layout')?.style.setProperty(variable, `${drag.latest}${unit}`);
    }
    function finish(event: PointerEvent) {
      const drag = resizeDrag.current;
      if (!drag || event.pointerId !== drag.pointerId) return;
      resizeDrag.current = null;
      delete drag.handle.dataset.resizing;
      delete document.body.dataset.resizing;
      if (drag.handle.hasPointerCapture(event.pointerId)) drag.handle.releasePointerCapture(event.pointerId);
      changeLayout(resizePatch(drag.kind, drag.latest));
    }
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
    window.addEventListener('lostpointercapture', finish);
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      window.removeEventListener('lostpointercapture', finish);
    };
  }, [changeLayout, resizeBounds]);

  return { layout, layoutRef, resetLayout, changeLayout, beginResize, adjustResize };
}

import { useCallback, useEffect, useRef, useState } from 'react';
import type { DesktopApi, FileDiff, Session } from '../../../../../packages/domain/src';
import { message } from '../utils/session-format';

export interface FileContextMenu { file: FileDiff; x: number; y: number }

export function useGitDiff(options: {
  api: DesktopApi;
  sessions?: Session[];
  session?: Session;
  sessionId: string;
  selectedSessionRef: React.MutableRefObject<string>;
  running: boolean;
  pollActive?: boolean;
  status: string;
  refresh: () => Promise<unknown>;
  setError: (text: string) => void;
  setNotice: (text: string) => void;
}) {
  const { api, sessions, session, sessionId, selectedSessionRef, running, pollActive = true, status, refresh, setError, setNotice } = options;
  const [diffs, setDiffs] = useState<FileDiff[]>([]);
  const [selectedFile, setSelectedFile] = useState('');
  const [diffExpanded, setDiffExpanded] = useState(false);
  const [diffBusy, setDiffBusy] = useState(false);
  const [diffError, setDiffError] = useState('');
  const [gitDiffHeight, setGitDiffHeight] = useState<number | null>(null);
  const [fileContextMenu, setFileContextMenu] = useState<FileContextMenu | null>(null);
  const [fileAction, setFileAction] = useState('');
  const diffSequence = useRef(0);
  const diffInFlight = useRef(new Map<string, number>());

  const refreshDiff = useCallback(async (id = sessionId, background = false) => {
    if (id !== selectedSessionRef.current) return;
    if (background && diffInFlight.current.has(id)) return;
    const sequence = ++diffSequence.current;
    const targetSession = sessions?.find(item => item.id === id);
    if (!id || (targetSession && !targetSession.projectId) || (session?.id === id && !session.projectId)) {
      setDiffs([]);
      setSelectedFile('');
      setDiffError('');
      setDiffBusy(false);
      return;
    }
    diffInFlight.current.set(id, sequence);
    if (!background) setDiffBusy(true);
    setDiffError('');
    try {
      const next = await api.getDiff(id);
      if (sequence !== diffSequence.current || id !== selectedSessionRef.current) return;
      setDiffs(next);
      setSelectedFile(current => next.some(file => file.path === current) ? current : '');
    } catch (reason) {
      if (sequence === diffSequence.current && id === selectedSessionRef.current) {
        setDiffs([]);
        setDiffError(message(reason));
      }
    } finally {
      if (diffInFlight.current.get(id) === sequence) diffInFlight.current.delete(id);
      if (sequence === diffSequence.current) setDiffBusy(false);
    }
  }, [api, selectedSessionRef, session?.id, session?.projectId, sessionId, sessions]);

  const runFileAction = useCallback(async (action: 'stage' | 'unstage' | 'discard', file: FileDiff) => {
    if (!session?.projectId) return;
    setFileContextMenu(null);
    setFileAction(`${action}:${file.path}`);
    setError('');
    setNotice('');
    try {
      if (action === 'stage') await api.stageFile(sessionId, file.path);
      else if (action === 'unstage') await api.unstageFile(sessionId, file.path);
      else await api.discardFile(sessionId, file.path);
      await refreshDiff(sessionId);
      await refresh();
      setNotice(action === 'stage' ? `已暂存文件：${file.path}` : action === 'unstage' ? `已取消暂存：${file.path}` : `已撤销文件变更：${file.path}`);
    } catch (reason) {
      setError(message(reason));
    } finally {
      setFileAction('');
    }
  }, [api, refresh, refreshDiff, session?.projectId, sessionId, setError, setNotice]);

  useEffect(() => {
    if (sessionId && !running) void refreshDiff(sessionId);
  }, [sessionId, status, running, refreshDiff]);

  useEffect(() => {
    if (!running || !sessionId || !session?.projectId) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const intervalMs = pollActive ? 2000 : 6000;
    const poll = async () => {
      await refreshDiff(sessionId, true);
      if (!stopped) timer = setTimeout(() => { void poll(); }, intervalMs);
    };
    timer = setTimeout(() => { void poll(); }, pollActive ? 1000 : 3000);
    return () => { stopped = true; clearTimeout(timer); };
  }, [sessionId, session?.projectId, running, pollActive, refreshDiff]);

  const activeDiff = diffs.find(file => file.path === selectedFile);

  return {
    diffs, setDiffs, selectedFile, setSelectedFile, diffExpanded, setDiffExpanded,
    diffBusy, diffError, setDiffError, gitDiffHeight, setGitDiffHeight,
    fileContextMenu, setFileContextMenu, fileAction, activeDiff, refreshDiff, runFileAction,
  };
}

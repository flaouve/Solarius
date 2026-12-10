import '@xterm/xterm/css/xterm.css';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import { useEffect, useRef, useState, type DragEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { formatIpcError, ipc, isSolariusError, type TerminalEvent } from '../../lib/ipc';
import { useSettingsStore } from '../../stores/settingsStore';
import { useVaultStore } from '../../stores/vaultStore';
import {
  type DropTargetPayload,
  SOLARIUS_DND_MIME,
  type SplitDirection,
  type SplitLeaf,
  type SplitNode,
  type SplitPosition,
  useWorkspaceStore,
} from '../../stores/workspaceStore';
import { HostKeyModal, type HostKeyModalState } from './HostKeyModal';
import {
  getOrCreateTerminalRuntime,
  getXtermTheme,
  type TerminalRuntime,
} from './terminalRegistry';

export interface TerminalPaneProps {
  tabId: string;
  pane: SplitLeaf;
  isActive: boolean;
  isTabVisible?: boolean;
  onFocus?: () => void;
}

function isMismatchMessage(message: string): boolean {
  const lower = message.toLowerCase();
  return lower.includes('host_key_mismatch') || lower.includes('host key mismatch');
}

function findLeafInTree(node: SplitNode, paneId: string): SplitLeaf | null {
  if (node.type === 'leaf') {
    return node.paneId === paneId ? node : null;
  }
  return findLeafInTree(node.first, paneId) ?? findLeafInTree(node.second, paneId);
}

type DropQuadrant = 'left' | 'right' | 'top' | 'bottom';

const QUADRANT_SPLIT_MAP: Record<
  DropQuadrant,
  { direction: SplitDirection; position: SplitPosition; overlayClass: string }
> = {
  left: { direction: 'horizontal', position: 'before', overlayClass: 'inset-y-0 left-0 w-1/2' },
  right: { direction: 'horizontal', position: 'after', overlayClass: 'inset-y-0 right-0 w-1/2' },
  top: { direction: 'vertical', position: 'before', overlayClass: 'inset-x-0 top-0 h-1/2' },
  bottom: { direction: 'vertical', position: 'after', overlayClass: 'inset-x-0 bottom-0 h-1/2' },
};

function isSessionDrag(dataTransfer: DataTransfer | null): boolean {
  if (!dataTransfer) {
    return false;
  }
  return Array.from(dataTransfer.types ?? []).includes(SOLARIUS_DND_MIME);
}

function computeDropQuadrant(rect: DOMRect, clientX: number, clientY: number): DropQuadrant {
  if (rect.width <= 0 || rect.height <= 0) {
    return 'right';
  }
  const nx = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
  const ny = Math.min(1, Math.max(0, (clientY - rect.top) / rect.height));
  const distances: Array<[DropQuadrant, number]> = [
    ['left', nx],
    ['right', 1 - nx],
    ['top', ny],
    ['bottom', 1 - ny],
  ];
  let best: DropQuadrant = 'right';
  let minDist = Infinity;
  for (const [quadrant, dist] of distances) {
    if (dist < minDist) {
      minDist = dist;
      best = quadrant;
    }
  }
  return best;
}

function parseDropTargetPayload(raw: string): DropTargetPayload | null {
  if (!raw) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') {
      return null;
    }
    const candidate = parsed as Record<string, unknown>;
    if (candidate.paneKind === 'local' && typeof candidate.title === 'string') {
      return { paneKind: 'local', title: candidate.title };
    }
    if (
      candidate.paneKind === 'ssh' &&
      typeof candidate.hostId === 'string' &&
      candidate.hostId.length > 0 &&
      typeof candidate.title === 'string'
    ) {
      return { paneKind: 'ssh', hostId: candidate.hostId, title: candidate.title };
    }
    return null;
  } catch {
    return null;
  }
}

/** Interactive xterm.js terminal pane with WebGL->Canvas fallback, debounced resize, and TOFU modal. */
export function TerminalPane({ tabId, pane, isActive, isTabVisible = true, onFocus }: TerminalPaneProps) {
  const { t } = useTranslation();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const runtimeRef = useRef<TerminalRuntime | null>(null);
  const prevTabVisibleRef = useRef(isTabVisible);
  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;

  const [hostKeyModal, setHostKeyModal] = useState<HostKeyModalState | null>(null);
  const [dropQuadrant, setDropQuadrant] = useState<DropQuadrant | null>(null);

  const theme = useSettingsStore((state) => state.theme);
  const fontFamily = useSettingsStore((state) => state.fontFamily);
  const fontSize = useSettingsStore((state) => state.fontSize);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) {
      return;
    }

    let mounted = true;
    let resizeTimer: number | undefined;

    const isLocal = pane.paneKind === 'local';
    const runtime = getOrCreateTerminalRuntime(pane.paneId, pane.paneKind ?? 'ssh');
    runtimeRef.current = runtime;
    termRef.current = runtime.term;
    fitAddonRef.current = runtime.fitAddon;
    runtime.onModalChange = setHostKeyModal;
    setHostKeyModal(runtime.hostKeyModal);

    if (runtime.hostElement.parentElement !== container) {
      container.appendChild(runtime.hostElement);
    }

    try {
      runtime.fitAddon.fit();
    } catch {
      // Ignore initial fit errors when container has zero size.
    }

    const resizeObserver = new ResizeObserver(() => {
      if (resizeTimer !== undefined) {
        window.clearTimeout(resizeTimer);
      }
      resizeTimer = window.setTimeout(() => {
        if (!mounted || runtime.disposed || container.clientWidth <= 0 || container.clientHeight <= 0) {
          return;
        }
        try {
          runtime.fitAddon.fit();
        } catch {
          // Ignore fit errors during unmount or hidden state.
        }
        const activeSessionId = runtime.sessionId;
        if (activeSessionId) {
          const cols = Math.max(1, runtime.term.cols);
          const rows = Math.max(1, runtime.term.rows);
          const resizePromise = isLocal
            ? ipc.localPtyResize(activeSessionId, cols, rows)
            : ipc.sshResize(activeSessionId, cols, rows);
          void resizePromise.catch(() => {});
        }
      }, 75);
    });
    resizeObserver.observe(container);

    const resolveHostMeta = () => {
      const host = useVaultStore.getState().hosts.find((h) => h.id === pane.hostId);
      return { hostname: host?.hostname ?? '', port: host?.port ?? 22 };
    };

    const setRuntimeModal = (modal: HostKeyModalState | null) => {
      runtime.hostKeyModal = modal;
      runtime.onModalChange?.(modal);
    };

    const handleTerminalEvent = (event: TerminalEvent) => {
      if (runtime.disposed) {
        return;
      }
      const store = useWorkspaceStore.getState();
      if (event.event === 'data') {
        runtime.term.write(new Uint8Array(event.data));
      } else if (event.event === 'host_key_prompt') {
        runtime.pendingPromptRequestId = event.data.request_id;
        setRuntimeModal({ mode: 'prompt', prompt: event.data });
      } else if (event.event === 'state_changed') {
        const stateEvent = event.data;
        if (stateEvent.state === 'connecting') {
          store.setPaneStatus(pane.paneId, 'connecting');
        } else if (stateEvent.state === 'connected') {
          runtime.wasConnected = true;
          store.setPaneStatus(pane.paneId, 'connected');
        } else if (stateEvent.state === 'disconnected') {
          runtime.pendingPromptRequestId = null;
          if (runtime.hostKeyModal?.mode === 'prompt') {
            setRuntimeModal(null);
          }
          store.setPaneStatus(pane.paneId, 'disconnected', stateEvent.reason);
          if (isMismatchMessage(stateEvent.reason)) {
            const meta = resolveHostMeta();
            setRuntimeModal({
              mode: 'mismatch',
              host: meta.hostname,
              port: meta.port,
              message: stateEvent.reason,
            });
          } else if (
            runtime.wasConnected &&
            useSettingsStore.getState().autoCloseOnExit
          ) {
            void useWorkspaceStore.getState().closePane(tabId, pane.paneId);
          }
        }
      }
    };

    if (
      (isLocal || pane.hostId) &&
      !runtime.connecting &&
      !runtime.sessionId &&
      useWorkspaceStore.getState().tryBeginConnect(pane.paneId)
    ) {
      runtime.connecting = true;
      const cols = Math.max(1, runtime.term.cols || 80);
      const rows = Math.max(1, runtime.term.rows || 24);
      const connectPromise = isLocal
        ? ipc.localPtySpawn(cols, rows, handleTerminalEvent)
        : ipc.sshConnect(pane.hostId!, cols, rows, handleTerminalEvent);

      connectPromise
        .then((sessionId) => {
          runtime.connecting = false;
          if (runtime.disposed) {
            if (isLocal) {
              void ipc.localPtyClose(sessionId).catch(() => {});
            } else {
              void ipc.sshDisconnect(sessionId).catch(() => {});
            }
            return;
          }
          runtime.sessionId = sessionId;
          const store = useWorkspaceStore.getState();
          store.setPaneSession(pane.paneId, sessionId);

          let currentLeaf: SplitLeaf | null = null;
          for (const tab of store.tabs) {
            currentLeaf = findLeafInTree(tab.root, pane.paneId);
            if (currentLeaf) {
              break;
            }
          }
          if (currentLeaf && currentLeaf.status !== 'disconnected' && currentLeaf.status !== 'error') {
            store.setPaneStatus(pane.paneId, 'connected');
          }
        })
        .catch((err: unknown) => {
          runtime.connecting = false;
          if (runtime.disposed) {
            return;
          }
          runtime.pendingPromptRequestId = null;
          if (runtime.hostKeyModal?.mode === 'prompt') {
            setRuntimeModal(null);
          }
          const message = formatIpcError(err);
          useWorkspaceStore.getState().setPaneStatus(pane.paneId, 'error', message);
          if (
            (isSolariusError(err) && err.kind === 'host_key_mismatch') ||
            isMismatchMessage(message)
          ) {
            const meta = resolveHostMeta();
            setRuntimeModal({
              mode: 'mismatch',
              host: meta.hostname,
              port: meta.port,
              message,
            });
          }
        });
    }

    return () => {
      mounted = false;
      if (resizeTimer !== undefined) {
        window.clearTimeout(resizeTimer);
      }
      resizeObserver.disconnect();
      runtime.onModalChange = null;
      if (runtime.hostElement.parentElement === container) {
        container.removeChild(runtime.hostElement);
      }
      termRef.current = null;
      fitAddonRef.current = null;
      runtimeRef.current = null;
    };
  }, [pane.paneId, pane.hostId, pane.paneKind]);

  useEffect(() => {
    const term = termRef.current;
    if (!term) {
      return;
    }
    term.options.theme = getXtermTheme(theme, useSettingsStore.getState().customThemes);
    term.options.fontFamily = fontFamily;
    term.options.fontSize = fontSize;
    try {
      fitAddonRef.current?.fit();
    } catch {
      // Ignore fit errors when hidden.
    }
  }, [theme, fontFamily, fontSize]);

  useEffect(() => {
    const becameVisible = isTabVisible && !prevTabVisibleRef.current;
    prevTabVisibleRef.current = isTabVisible;
    if (!becameVisible) {
      return;
    }

    const rafId = window.requestAnimationFrame(() => {
      const runtime = runtimeRef.current;
      if (!runtime || runtime.disposed) {
        return;
      }
      try {
        runtime.fitAddon.fit();
      } catch {
        // Ignore fit errors when container is not laid out yet.
      }
      runtime.term.refresh(0, Math.max(0, runtime.term.rows - 1));
      if (isActiveRef.current) {
        runtime.term.focus();
      }
    });

    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, [isTabVisible]);

  function handleAcceptHostKey() {
    if (hostKeyModal?.mode !== 'prompt') {
      return;
    }
    const requestId = hostKeyModal.prompt.request_id;
    if (runtimeRef.current) {
      runtimeRef.current.pendingPromptRequestId = null;
      runtimeRef.current.hostKeyModal = null;
    }
    setHostKeyModal(null);
    void ipc.sshAcceptHostKey(requestId, true).catch(() => {});
  }

  function handleRejectHostKey() {
    if (hostKeyModal?.mode !== 'prompt') {
      return;
    }
    const requestId = hostKeyModal.prompt.request_id;
    if (runtimeRef.current) {
      runtimeRef.current.pendingPromptRequestId = null;
      runtimeRef.current.hostKeyModal = null;
    }
    setHostKeyModal(null);
    void ipc.sshAcceptHostKey(requestId, false).catch(() => {});
  }

  function handleCloseModal() {
    if (runtimeRef.current) {
      runtimeRef.current.hostKeyModal = null;
    }
    setHostKeyModal(null);
  }

  function handleDragOver(e: DragEvent<HTMLDivElement>) {
    if (!isSessionDrag(e.dataTransfer)) {
      return;
    }
    e.preventDefault();
    if (e.dataTransfer) {
      e.dataTransfer.dropEffect = 'copy';
    }
    const quadrant = computeDropQuadrant(e.currentTarget.getBoundingClientRect(), e.clientX, e.clientY);
    setDropQuadrant((prev) => (prev === quadrant ? prev : quadrant));
  }

  function handleDragLeave(e: DragEvent<HTMLDivElement>) {
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) {
      return;
    }
    setDropQuadrant(null);
  }

  function handleDrop(e: DragEvent<HTMLDivElement>) {
    setDropQuadrant(null);
    const raw = e.dataTransfer?.getData(SOLARIUS_DND_MIME) ?? '';
    const payload = parseDropTargetPayload(raw);
    if (!payload) {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    const quadrant = computeDropQuadrant(e.currentTarget.getBoundingClientRect(), e.clientX, e.clientY);
    const { direction, position } = QUADRANT_SPLIT_MAP[quadrant];
    useWorkspaceStore.getState().splitPaneWithTarget(pane.paneId, direction, position, payload);
  }

  return (
    <div
      data-testid={`terminal-pane-${pane.paneId}`}
      onMouseDown={() => onFocus?.()}
      onFocus={(e) => {
        onFocus?.();
        if (e.target === e.currentTarget || containerRef.current?.contains(e.target as Node)) {
          termRef.current?.focus();
        }
      }}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      className={`relative flex h-full w-full flex-col overflow-hidden bg-[var(--terminal-bg)] ${
        isActive ? 'ring-1 ring-inset ring-[var(--accent)]/60' : ''
      }`}
    >
      <div
        ref={containerRef}
        className="h-full w-full flex-1 overflow-hidden p-1"
      />

      {dropQuadrant && (
        <div
          data-testid="terminal-drop-overlay"
          data-quadrant={dropQuadrant}
          className={`pointer-events-none absolute z-20 flex items-center justify-center rounded-sm border-2 border-[var(--accent)] bg-[var(--accent-muted)] transition-all duration-75 ${QUADRANT_SPLIT_MAP[dropQuadrant].overlayClass}`}
        >
          <span className="rounded bg-[var(--bg-secondary)]/90 px-2 py-1 text-xs font-medium text-[var(--text-primary)] shadow-sm">
            {t('terminal.dropToSplit')}
          </span>
        </div>
      )}

      {(pane.status === 'disconnected' || pane.status === 'error') && (
        <div className="flex items-center justify-between border-t border-[var(--border-color)] bg-[var(--bg-secondary)] px-3 py-1.5 text-xs">
          <span className={pane.status === 'error' ? 'text-red-400' : 'text-[var(--text-secondary)]'}>
            {pane.status === 'error'
              ? t('terminal.status.error')
              : t('terminal.status.disconnected')}
            {pane.disconnectReason ? `: ${pane.disconnectReason}` : ''}
          </span>
        </div>
      )}

      {hostKeyModal && (
        <div onFocus={(e) => e.stopPropagation()}>
          <HostKeyModal
            state={hostKeyModal}
            onAccept={handleAcceptHostKey}
            onReject={handleRejectHostKey}
            onClose={handleCloseModal}
          />
        </div>
      )}
    </div>
  );
}

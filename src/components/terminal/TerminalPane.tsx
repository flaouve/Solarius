import '@xterm/xterm/css/xterm.css';
import { FitAddon } from '@xterm/addon-fit';
import { WebglAddon } from '@xterm/addon-webgl';
import { type ITheme, Terminal } from '@xterm/xterm';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatIpcError, ipc, isSolariusError, type TerminalEvent } from '../../lib/ipc';
import type { ThemeMode } from '../../lib/theme';
import { useSettingsStore } from '../../stores/settingsStore';
import { useVaultStore } from '../../stores/vaultStore';
import { type SplitLeaf, useWorkspaceStore } from '../../stores/workspaceStore';
import { HostKeyModal, type HostKeyModalState } from './HostKeyModal';

export interface TerminalPaneProps {
  tabId: string;
  pane: SplitLeaf;
  isActive: boolean;
  onFocus?: () => void;
}

const DARK_XTERM_THEME: ITheme = {
  background: '#0f1219',
  foreground: '#e6edf7',
  cursor: '#818cf8',
  selectionBackground: 'rgba(99, 102, 241, 0.35)',
};

const LIGHT_XTERM_THEME: ITheme = {
  background: '#ffffff',
  foreground: '#0f172a',
  cursor: '#4f46e5',
  selectionBackground: 'rgba(79, 70, 229, 0.2)',
};

function getXtermTheme(mode: ThemeMode): ITheme {
  return mode === 'light' ? LIGHT_XTERM_THEME : DARK_XTERM_THEME;
}

function isMismatchMessage(message: string): boolean {
  const lower = message.toLowerCase();
  return lower.includes('host_key_mismatch') || lower.includes('host key mismatch');
}

/** Interactive xterm.js terminal pane with WebGL->Canvas fallback, debounced resize, and TOFU modal. */
export function TerminalPane({ pane, isActive, onFocus }: TerminalPaneProps) {
  const { t } = useTranslation();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const sessionIdRef = useRef<string | undefined>(pane.sessionId);

  const [hostKeyModal, setHostKeyModal] = useState<HostKeyModalState | null>(null);

  const theme = useSettingsStore((state) => state.theme);
  const fontFamily = useSettingsStore((state) => state.fontFamily);
  const fontSize = useSettingsStore((state) => state.fontSize);

  useEffect(() => {
    sessionIdRef.current = pane.sessionId;
  }, [pane.sessionId]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) {
      return;
    }

    let disposed = false;
    let resizeTimer: number | undefined;
    const initialSettings = useSettingsStore.getState();

    const term = new Terminal({
      cursorBlink: true,
      fontFamily: initialSettings.fontFamily,
      fontSize: initialSettings.fontSize,
      theme: getXtermTheme(initialSettings.theme),
      allowProposedApi: true,
    });

    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);

    try {
      const webglAddon = new WebglAddon();
      term.loadAddon(webglAddon);
    } catch {
      // Fallback to default Canvas renderer when WebGL2 is unavailable.
    }

    term.open(container);
    try {
      fitAddon.fit();
    } catch {
      // Ignore initial fit errors when container has zero size.
    }

    termRef.current = term;
    fitAddonRef.current = fitAddon;

    const encoder = new TextEncoder();
    const dataDisposable = term.onData((data) => {
      const activeSessionId = sessionIdRef.current;
      if (!activeSessionId) {
        return;
      }
      void ipc.sshSendInput(activeSessionId, Array.from(encoder.encode(data)));
    });

    const resizeObserver = new ResizeObserver(() => {
      if (resizeTimer !== undefined) {
        window.clearTimeout(resizeTimer);
      }
      resizeTimer = window.setTimeout(() => {
        if (disposed || container.clientWidth <= 0 || container.clientHeight <= 0) {
          return;
        }
        try {
          fitAddon.fit();
        } catch {
          // Ignore fit errors during unmount or hidden state.
        }
        const activeSessionId = sessionIdRef.current;
        if (activeSessionId) {
          void ipc.sshResize(
            activeSessionId,
            Math.max(1, term.cols),
            Math.max(1, term.rows),
          );
        }
      }, 75);
    });
    resizeObserver.observe(container);

    const resolveHostMeta = () => {
      const host = useVaultStore.getState().hosts.find((h) => h.id === pane.hostId);
      return { hostname: host?.hostname ?? '', port: host?.port ?? 22 };
    };

    const handleTerminalEvent = (event: TerminalEvent) => {
      if (disposed) {
        return;
      }
      const store = useWorkspaceStore.getState();
      if (event.event === 'data') {
        term.write(new Uint8Array(event.data));
      } else if (event.event === 'host_key_prompt') {
        setHostKeyModal({ mode: 'prompt', prompt: event.data });
      } else if (event.event === 'state_changed') {
        const stateEvent = event.data;
        if (stateEvent.state === 'connecting') {
          store.setPaneStatus(pane.paneId, 'connecting');
        } else if (stateEvent.state === 'connected') {
          store.setPaneStatus(pane.paneId, 'connected');
        } else if (stateEvent.state === 'disconnected') {
          store.setPaneStatus(pane.paneId, 'disconnected', stateEvent.reason);
          if (isMismatchMessage(stateEvent.reason)) {
            const meta = resolveHostMeta();
            setHostKeyModal({
              mode: 'mismatch',
              host: meta.hostname,
              port: meta.port,
              message: stateEvent.reason,
            });
          }
        }
      }
    };

    if (pane.hostId && useWorkspaceStore.getState().tryBeginConnect(pane.paneId)) {
      const cols = Math.max(1, term.cols || 80);
      const rows = Math.max(1, term.rows || 24);
      ipc
        .sshConnect(pane.hostId, cols, rows, handleTerminalEvent)
        .then((sessionId) => {
          if (disposed) {
            void ipc.sshDisconnect(sessionId);
            return;
          }
          sessionIdRef.current = sessionId;
          const store = useWorkspaceStore.getState();
          store.setPaneSession(pane.paneId, sessionId);
          store.setPaneStatus(pane.paneId, 'connected');
        })
        .catch((err: unknown) => {
          if (disposed) {
            return;
          }
          const message = formatIpcError(err);
          useWorkspaceStore.getState().setPaneStatus(pane.paneId, 'error', message);
          if (
            (isSolariusError(err) && err.kind === 'host_key_mismatch') ||
            isMismatchMessage(message)
          ) {
            const meta = resolveHostMeta();
            setHostKeyModal({
              mode: 'mismatch',
              host: meta.hostname,
              port: meta.port,
              message,
            });
          }
        });
    }

    return () => {
      disposed = true;
      if (resizeTimer !== undefined) {
        window.clearTimeout(resizeTimer);
      }
      resizeObserver.disconnect();
      dataDisposable.dispose();
      term.dispose();
      termRef.current = null;
      fitAddonRef.current = null;
      if (!sessionIdRef.current) {
        useWorkspaceStore.getState().setPaneStatus(pane.paneId, 'idle');
      }
    };
  }, [pane.paneId, pane.hostId]);

  useEffect(() => {
    const term = termRef.current;
    if (!term) {
      return;
    }
    term.options.theme = getXtermTheme(theme);
    term.options.fontFamily = fontFamily;
    term.options.fontSize = fontSize;
    try {
      fitAddonRef.current?.fit();
    } catch {
      // Ignore fit errors when hidden.
    }
  }, [theme, fontFamily, fontSize]);

  function handleAcceptHostKey() {
    if (hostKeyModal?.mode !== 'prompt') {
      return;
    }
    const requestId = hostKeyModal.prompt.request_id;
    setHostKeyModal(null);
    void ipc.sshAcceptHostKey(requestId, true);
  }

  function handleRejectHostKey() {
    if (hostKeyModal?.mode !== 'prompt') {
      return;
    }
    const requestId = hostKeyModal.prompt.request_id;
    setHostKeyModal(null);
    void ipc.sshAcceptHostKey(requestId, false);
  }

  return (
    <div
      data-testid={`terminal-pane-${pane.paneId}`}
      onMouseDown={() => onFocus?.()}
      onFocus={() => {
        onFocus?.();
        termRef.current?.focus();
      }}
      className={`relative flex h-full w-full flex-col overflow-hidden bg-[var(--bg-primary)] ${
        isActive ? 'ring-1 ring-inset ring-[var(--accent)]/60' : ''
      }`}
    >
      <div
        ref={containerRef}
        className="h-full w-full flex-1 overflow-hidden p-1"
      />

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
        <HostKeyModal
          state={hostKeyModal}
          onAccept={handleAcceptHostKey}
          onReject={handleRejectHostKey}
          onClose={() => setHostKeyModal(null)}
        />
      )}
    </div>
  );
}

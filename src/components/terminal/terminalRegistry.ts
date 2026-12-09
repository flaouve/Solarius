import { FitAddon } from '@xterm/addon-fit';
import { WebglAddon } from '@xterm/addon-webgl';
import { type IDisposable, type ITheme, Terminal } from '@xterm/xterm';
import { ipc } from '../../lib/ipc';
import type { ThemeMode } from '../../lib/theme';
import { useSettingsStore } from '../../stores/settingsStore';
import type { HostKeyModalState } from './HostKeyModal';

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

export function getXtermTheme(mode: ThemeMode): ITheme {
  return mode === 'light' ? LIGHT_XTERM_THEME : DARK_XTERM_THEME;
}

export interface TerminalRuntime {
  paneId: string;
  hostElement: HTMLDivElement;
  term: Terminal;
  fitAddon: FitAddon;
  webglAddon: WebglAddon | null;
  sessionId: string | null;
  connecting: boolean;
  disposed: boolean;
  pendingPromptRequestId: string | null;
  hostKeyModal: HostKeyModalState | null;
  onModalChange: ((modal: HostKeyModalState | null) => void) | null;
  dataDisposable: IDisposable;
  dispose: () => void;
}

const runtimeRegistry = new Map<string, TerminalRuntime>();

/** Returns an existing terminal runtime for `paneId`, or creates and caches a new one. */
export function getOrCreateTerminalRuntime(paneId: string): TerminalRuntime {
  const existing = runtimeRegistry.get(paneId);
  if (existing && !existing.disposed) {
    return existing;
  }

  const initialSettings = useSettingsStore.getState();
  const hostElement = document.createElement('div');
  hostElement.className = 'h-full w-full';

  const term = new Terminal({
    cursorBlink: true,
    fontFamily: initialSettings.fontFamily,
    fontSize: initialSettings.fontSize,
    theme: getXtermTheme(initialSettings.theme),
    allowProposedApi: true,
  });

  const fitAddon = new FitAddon();
  term.loadAddon(fitAddon);

  // Open terminal into host element before loading WebglAddon so WebGL context attaches to a live DOM canvas.
  term.open(hostElement);

  let webglAddon: WebglAddon | null = null;
  let candidate: WebglAddon | null = null;
  try {
    candidate = new WebglAddon();
    const activeCandidate = candidate;
    if (typeof activeCandidate.onContextLoss === 'function') {
      activeCandidate.onContextLoss(() => {
        activeCandidate.dispose();
        if (runtime.webglAddon === activeCandidate) {
          runtime.webglAddon = null;
        }
      });
    }
    term.loadAddon(activeCandidate);
    webglAddon = activeCandidate;
  } catch {
    try {
      candidate?.dispose();
    } catch {
      // Ignore cleanup errors when WebGL2 initialization fails.
    }
    webglAddon = null;
  }

  const encoder = new TextEncoder();
  const dataDisposable = term.onData((data) => {
    const activeSessionId = runtime.sessionId;
    if (!activeSessionId) {
      return;
    }
    void ipc.sshSendInput(activeSessionId, Array.from(encoder.encode(data))).catch(() => {});
  });

  const runtime: TerminalRuntime = {
    paneId,
    hostElement,
    term,
    fitAddon,
    webglAddon,
    sessionId: null,
    connecting: false,
    disposed: false,
    pendingPromptRequestId: null,
    hostKeyModal: null,
    onModalChange: null,
    dataDisposable,
    dispose: () => {
      disposeTerminalRuntime(paneId);
    },
  };

  runtimeRegistry.set(paneId, runtime);
  return runtime;
}

/** Disposes and removes the terminal runtime for `paneId`, rejecting any open TOFU prompt. */
export function disposeTerminalRuntime(paneId: string): void {
  const runtime = runtimeRegistry.get(paneId);
  if (!runtime) {
    return;
  }
  runtimeRegistry.delete(paneId);
  runtime.disposed = true;

  if (runtime.pendingPromptRequestId) {
    const reqId = runtime.pendingPromptRequestId;
    runtime.pendingPromptRequestId = null;
    void ipc.sshAcceptHostKey(reqId, false).catch(() => {});
  }

  runtime.onModalChange = null;
  runtime.hostKeyModal = null;
  runtime.dataDisposable.dispose();

  try {
    runtime.webglAddon?.dispose();
  } catch {
    // Ignore WebGL disposal errors.
  }
  runtime.webglAddon = null;

  runtime.term.dispose();
  runtime.hostElement.remove();
}

/** Disposes all active terminal runtimes (used during vault lock or test cleanup). */
export function disposeAllTerminalRuntimes(): void {
  for (const paneId of Array.from(runtimeRegistry.keys())) {
    disposeTerminalRuntime(paneId);
  }
}

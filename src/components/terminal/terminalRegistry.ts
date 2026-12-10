import { FitAddon } from '@xterm/addon-fit';
import { WebglAddon } from '@xterm/addon-webgl';
import { type IDisposable, type ITheme, Terminal } from '@xterm/xterm';
import { ipc } from '../../lib/ipc';
import {
  executeShortcutAction,
  matchesShortcut,
  type ShortcutAction,
} from '../../lib/keybindings';
import { registerTerminalThemeUpdater, resolveThemeById } from '../../lib/themes/apply';
import type { SolariusTheme, XtermColorPalette } from '../../lib/themes/types';
import { useSettingsStore } from '../../stores/settingsStore';
import type { HostKeyModalState } from './HostKeyModal';

/** Resolves a theme ID (including legacy 'dark'/'light') to its xterm.js ITheme palette. */
export function getXtermTheme(
  themeId: string,
  customThemes: readonly SolariusTheme[] = [],
): ITheme {
  return resolveThemeById(themeId, customThemes).terminal;
}

/** Updates `term.options.theme` on every live non-disposed terminal runtime without disconnecting. */
export function applyThemeToAll(palette: XtermColorPalette): void {
  for (const runtime of runtimeRegistry.values()) {
    if (!runtime.disposed) {
      runtime.term.options.theme = palette;
    }
  }
}

registerTerminalThemeUpdater(applyThemeToAll);

export interface TerminalRuntime {
  paneId: string;
  paneKind: 'ssh' | 'local';
  hostElement: HTMLDivElement;
  term: Terminal;
  fitAddon: FitAddon;
  webglAddon: WebglAddon | null;
  sessionId: string | null;
  connecting: boolean;
  wasConnected: boolean;
  disposed: boolean;
  pendingPromptRequestId: string | null;
  hostKeyModal: HostKeyModalState | null;
  onModalChange: ((modal: HostKeyModalState | null) => void) | null;
  dataDisposable: IDisposable;
  dispose: () => void;
}

const runtimeRegistry = new Map<string, TerminalRuntime>();

/** Returns an existing terminal runtime for `paneId`, or creates and caches a new one. */
export function getOrCreateTerminalRuntime(
  paneId: string,
  paneKind: 'ssh' | 'local' = 'ssh',
): TerminalRuntime {
  const existing = runtimeRegistry.get(paneId);
  if (existing && !existing.disposed) {
    existing.paneKind = paneKind;
    return existing;
  }

  const initialSettings = useSettingsStore.getState();
  const hostElement = document.createElement('div');
  hostElement.className = 'h-full w-full';

  const term = new Terminal({
    cursorBlink: true,
    fontFamily: initialSettings.fontFamily,
    fontSize: initialSettings.fontSize,
    theme: getXtermTheme(initialSettings.theme, initialSettings.customThemes),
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
    const bytes = Array.from(encoder.encode(data));
    if (runtime.paneKind === 'local') {
      void ipc.localPtySendInput(activeSessionId, bytes).catch(() => {});
    } else {
      void ipc.sshSendInput(activeSessionId, bytes).catch(() => {});
    }
  });

  const DISPATCHED_TERMINAL_ACTIONS: readonly ShortcutAction[] = [
    'newLocalTab',
    'closeActivePane',
    'splitHorizontal',
    'splitVertical',
    'nextTab',
    'prevTab',
    'toggleSidebar',
  ];

  if (typeof term.attachCustomKeyEventHandler === 'function') {
    term.attachCustomKeyEventHandler((e: KeyboardEvent) => {
      if (e.type !== 'keydown') {
        return true;
      }

      const keybindings = useSettingsStore.getState().keybindings;

      if (matchesShortcut(e, keybindings.copy)) {
        if (term.hasSelection()) {
          const selection = term.getSelection();
          if (selection && typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
            void navigator.clipboard.writeText(selection).catch(() => {});
          }
          e.preventDefault();
          return false;
        }
        // Only pass through Ctrl+C (SIGINT \x03) to xterm when there is no selection.
        // Other copy bindings (e.g. Ctrl+Shift+C) must not fall through to xterm as \x03.
        const isBareCtrlC =
          e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey && e.key.toLowerCase() === 'c';
        if (isBareCtrlC) {
          return true;
        }
        e.preventDefault();
        return false;
      }

      if (matchesShortcut(e, keybindings.paste)) {
        if (typeof navigator !== 'undefined' && navigator.clipboard?.readText) {
          void navigator.clipboard
            .readText()
            .then((text) => {
              if (text && !runtime.disposed) {
                term.paste(text);
              }
            })
            .catch(() => {});
        }
        e.preventDefault();
        return false;
      }

      for (const action of DISPATCHED_TERMINAL_ACTIONS) {
        if (matchesShortcut(e, keybindings[action])) {
          e.preventDefault();
          e.stopPropagation();
          executeShortcutAction(action);
          return false;
        }
      }

      return true;
    });
  }

  const runtime: TerminalRuntime = {
    paneId,
    paneKind,
    hostElement,
    term,
    fitAddon,
    webglAddon,
    sessionId: null,
    connecting: false,
    wasConnected: false,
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

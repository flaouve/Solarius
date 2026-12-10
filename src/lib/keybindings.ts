export type ShortcutAction =
  | 'newLocalTab'
  | 'closeActivePane'
  | 'copy'
  | 'paste'
  | 'splitHorizontal'
  | 'splitVertical'
  | 'nextTab'
  | 'prevTab'
  | 'toggleSidebar';

export const SHORTCUT_ACTIONS: readonly ShortcutAction[] = [
  'newLocalTab',
  'closeActivePane',
  'copy',
  'paste',
  'splitHorizontal',
  'splitVertical',
  'nextTab',
  'prevTab',
  'toggleSidebar',
] as const;

export const DEFAULT_KEYBINDINGS: Record<ShortcutAction, string> = {
  newLocalTab: 'Ctrl+Shift+T',
  closeActivePane: 'Ctrl+Shift+W',
  copy: 'Ctrl+Shift+C',
  paste: 'Ctrl+Shift+V',
  splitHorizontal: 'Ctrl+Shift+D',
  splitVertical: 'Ctrl+Shift+E',
  nextTab: 'Ctrl+Tab',
  prevTab: 'Ctrl+Shift+Tab',
  toggleSidebar: 'Ctrl+B',
};

export type ShortcutExecutor = (action: ShortcutAction) => void;

let registeredExecutor: ShortcutExecutor | null = null;

/**
 * Registers the active shortcut action executor (e.g. from AppShell) so
 * terminal key handlers can trigger workspace/UI actions without circular store imports.
 */
export function registerShortcutExecutor(executor: ShortcutExecutor): () => void {
  registeredExecutor = executor;
  return () => {
    if (registeredExecutor === executor) {
      registeredExecutor = null;
    }
  };
}

/** Dispatches a shortcut action to the registered executor, if any. */
export function executeShortcutAction(action: ShortcutAction): void {
  registeredExecutor?.(action);
}

const BARE_MODIFIER_KEYS = new Set([
  'Control',
  'Shift',
  'Alt',
  'Meta',
  'OS',
  'AltGraph',
  'CapsLock',
  'NumLock',
  'ScrollLock',
]);

function normalizeKeyToken(key: string): string {
  if (key === ' ') {
    return 'space';
  }
  return key.trim().toLowerCase();
}

function formatKeyToken(key: string): string {
  if (key === ' ') {
    return 'Space';
  }
  if (key.length === 1) {
    return key.toUpperCase();
  }
  return key.charAt(0).toUpperCase() + key.slice(1);
}

interface ParsedCombo {
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  meta: boolean;
  key: string;
}

function parseShortcutCombo(combo: string): ParsedCombo | null {
  const parts = combo
    .split('+')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length === 0) {
    return null;
  }

  let ctrl = false;
  let alt = false;
  let shift = false;
  let meta = false;
  let key: string | null = null;

  for (const part of parts) {
    const lower = part.toLowerCase();
    if (lower === 'ctrl' || lower === 'control') {
      ctrl = true;
    } else if (lower === 'alt') {
      alt = true;
    } else if (lower === 'shift') {
      shift = true;
    } else if (lower === 'meta' || lower === 'cmd' || lower === 'super') {
      meta = true;
    } else {
      key = normalizeKeyToken(part);
    }
  }

  if (!key) {
    return null;
  }

  return { ctrl, alt, shift, meta, key };
}

/** Returns true when a KeyboardEvent matches a shortcut string like `Ctrl+Shift+T`. */
export function matchesShortcut(e: KeyboardEvent, combo: string): boolean {
  const parsed = parseShortcutCombo(combo);
  if (!parsed) {
    return false;
  }

  if (
    e.ctrlKey !== parsed.ctrl ||
    e.altKey !== parsed.alt ||
    e.shiftKey !== parsed.shift ||
    e.metaKey !== parsed.meta
  ) {
    return false;
  }

  return normalizeKeyToken(e.key) === parsed.key;
}

/**
 * Formats a KeyboardEvent into a canonical shortcut string (e.g. `Ctrl+T`).
 * Returns `null` for bare modifier keys or unmodified non-function keys.
 */
export function eventToShortcutString(e: KeyboardEvent): string | null {
  if (!e.key || e.key === 'Unidentified' || BARE_MODIFIER_KEYS.has(e.key)) {
    return null;
  }

  const hasModifier = e.ctrlKey || e.altKey || e.shiftKey || e.metaKey;
  const isFunctionKey = /^F([1-9]|1[0-2])$/i.test(e.key);
  if (!hasModifier && !isFunctionKey) {
    return null;
  }

  const parts: string[] = [];
  if (e.ctrlKey) parts.push('Ctrl');
  if (e.altKey) parts.push('Alt');
  if (e.shiftKey) parts.push('Shift');
  if (e.metaKey) parts.push('Meta');
  parts.push(formatKeyToken(e.key));

  return parts.join('+');
}

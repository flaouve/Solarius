import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_KEYBINDINGS,
  eventToShortcutString,
  matchesShortcut,
  registerShortcutExecutor,
} from './keybindings';
import { useSettingsStore } from '../stores/settingsStore';
import {
  disposeAllTerminalRuntimes,
  getOrCreateTerminalRuntime,
} from '../components/terminal/terminalRegistry';

const mockHandlers: Array<(e: KeyboardEvent) => boolean> = [];
let mockHasSelection = false;
let mockSelectionText = '';
const mockPaste = vi.fn();

vi.mock('@xterm/xterm', () => {
  class MockTerminal {
    options: Record<string, unknown> = {};
    cols = 80;
    rows = 24;
    open = vi.fn();
    loadAddon = vi.fn();
    write = vi.fn();
    onData = vi.fn(() => ({ dispose: vi.fn() }));
    dispose = vi.fn();
    focus = vi.fn();
    refresh = vi.fn();
    hasSelection = vi.fn(() => mockHasSelection);
    getSelection = vi.fn(() => mockSelectionText);
    paste = mockPaste;
    attachCustomKeyEventHandler = vi.fn((handler: (e: KeyboardEvent) => boolean) => {
      mockHandlers.push(handler);
    });
  }
  return { Terminal: MockTerminal };
});

vi.mock('@xterm/addon-fit', () => {
  class MockFitAddon {
    fit = vi.fn();
    dispose = vi.fn();
  }
  return { FitAddon: MockFitAddon };
});

vi.mock('@xterm/addon-webgl', () => {
  class MockWebglAddon {
    dispose = vi.fn();
    onContextLoss = vi.fn();
  }
  return { WebglAddon: MockWebglAddon };
});

function makeKeyEvent(
  key: string,
  opts: {
    ctrlKey?: boolean;
    shiftKey?: boolean;
    altKey?: boolean;
    metaKey?: boolean;
    type?: 'keydown' | 'keyup';
  } = {},
): KeyboardEvent {
  return new KeyboardEvent(opts.type ?? 'keydown', {
    key,
    ctrlKey: opts.ctrlKey ?? false,
    shiftKey: opts.shiftKey ?? false,
    altKey: opts.altKey ?? false,
    metaKey: opts.metaKey ?? false,
    cancelable: true,
  });
}

describe('keybindings engine', () => {
  beforeEach(() => {
    mockHandlers.length = 0;
    mockHasSelection = false;
    mockSelectionText = '';
    mockPaste.mockReset();
    disposeAllTerminalRuntimes();
    useSettingsStore.getState().resetKeybindings();
  });

  it('matchesShortcut handles Ctrl+T, Ctrl+W, Ctrl+Shift+C, Ctrl+Tab and rejects mismatched modifiers', () => {
    expect(matchesShortcut(makeKeyEvent('t', { ctrlKey: true }), 'Ctrl+T')).toBe(true);
    expect(matchesShortcut(makeKeyEvent('T', { ctrlKey: true }), 'Ctrl+T')).toBe(true);
    expect(matchesShortcut(makeKeyEvent('w', { ctrlKey: true }), 'Ctrl+W')).toBe(true);
    expect(matchesShortcut(makeKeyEvent('C', { ctrlKey: true, shiftKey: true }), 'Ctrl+Shift+C')).toBe(
      true,
    );
    expect(matchesShortcut(makeKeyEvent('Tab', { ctrlKey: true }), 'Ctrl+Tab')).toBe(true);

    // Mismatched modifiers must be rejected
    expect(matchesShortcut(makeKeyEvent('t', { ctrlKey: true, shiftKey: true }), 'Ctrl+T')).toBe(
      false,
    );
    expect(matchesShortcut(makeKeyEvent('t', { ctrlKey: true, altKey: true }), 'Ctrl+T')).toBe(
      false,
    );
    expect(matchesShortcut(makeKeyEvent('c', { ctrlKey: true }), 'Ctrl+Shift+C')).toBe(false);
    expect(matchesShortcut(makeKeyEvent('t'), 'Ctrl+T')).toBe(false);
  });

  it('eventToShortcutString formats user-pressed combos cleanly and ignores bare modifier keys', () => {
    expect(eventToShortcutString(makeKeyEvent('t', { ctrlKey: true }))).toBe('Ctrl+T');
    expect(eventToShortcutString(makeKeyEvent('C', { ctrlKey: true, shiftKey: true }))).toBe(
      'Ctrl+Shift+C',
    );
    expect(eventToShortcutString(makeKeyEvent('Tab', { ctrlKey: true }))).toBe('Ctrl+Tab');
    expect(eventToShortcutString(makeKeyEvent('Tab', { ctrlKey: true, shiftKey: true }))).toBe(
      'Ctrl+Shift+Tab',
    );

    // Bare modifier keys return null
    expect(eventToShortcutString(makeKeyEvent('Control', { ctrlKey: true }))).toBeNull();
    expect(eventToShortcutString(makeKeyEvent('Shift', { shiftKey: true }))).toBeNull();
    expect(eventToShortcutString(makeKeyEvent('Alt', { altKey: true }))).toBeNull();
    expect(eventToShortcutString(makeKeyEvent('Meta', { metaKey: true }))).toBeNull();
  });

  it('implements smart Ctrl+C copy rule in terminal attachCustomKeyEventHandler', () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText, readText: vi.fn().mockResolvedValue('pasted') },
      configurable: true,
    });

    useSettingsStore.getState().setKeybinding('copy', 'Ctrl+C');
    getOrCreateTerminalRuntime('pane-smart-copy', 'local');

    expect(mockHandlers.length).toBe(1);
    const handler = mockHandlers[0];

    // No selection -> return true so xterm sends SIGINT (\x03)
    mockHasSelection = false;
    mockSelectionText = '';
    expect(handler(makeKeyEvent('c', { ctrlKey: true }))).toBe(true);
    expect(writeText).not.toHaveBeenCalled();

    // Has selection -> copies selection and returns false
    mockHasSelection = true;
    mockSelectionText = 'selected-text';
    expect(handler(makeKeyEvent('c', { ctrlKey: true }))).toBe(false);
    expect(writeText).toHaveBeenCalledWith('selected-text');
  });

  it('does not pass default Ctrl+Shift+C through to xterm as SIGINT when no text is selected', () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText, readText: vi.fn().mockResolvedValue('pasted') },
      configurable: true,
    });

    // Default copy shortcut is Ctrl+Shift+C
    expect(useSettingsStore.getState().keybindings.copy).toBe('Ctrl+Shift+C');
    getOrCreateTerminalRuntime('pane-ctrl-shift-c', 'local');

    expect(mockHandlers.length).toBe(1);
    const handler = mockHandlers[0];

    mockHasSelection = false;
    mockSelectionText = '';
    const shiftCEvent = makeKeyEvent('C', { ctrlKey: true, shiftKey: true });
    expect(handler(shiftCEvent)).toBe(false);
    expect(shiftCEvent.defaultPrevented).toBe(true);
    expect(writeText).not.toHaveBeenCalled();

    // Bare Ctrl+C with no selection still passes through to xterm for SIGINT
    useSettingsStore.getState().setKeybinding('copy', 'Ctrl+C');
    const ctrlCEvent = makeKeyEvent('c', { ctrlKey: true });
    expect(handler(ctrlCEvent)).toBe(true);
    expect(ctrlCEvent.defaultPrevented).toBe(false);
  });

  it('dispatches registered shortcut actions from xterm key handler and returns false', () => {
    const executor = vi.fn();
    const unregister = registerShortcutExecutor(executor);

    useSettingsStore.getState().setKeybinding('newLocalTab', 'Ctrl+T');
    getOrCreateTerminalRuntime('pane-dispatch', 'local');

    const handler = mockHandlers[0];
    // keyup should be ignored (return true)
    expect(handler(makeKeyEvent('t', { ctrlKey: true, type: 'keyup' }))).toBe(true);
    expect(executor).not.toHaveBeenCalled();

    // keydown should dispatch newLocalTab and return false
    expect(handler(makeKeyEvent('t', { ctrlKey: true }))).toBe(false);
    expect(executor).toHaveBeenCalledWith('newLocalTab');

    unregister();
  });

  it('exposes expected DEFAULT_KEYBINDINGS', () => {
    expect(DEFAULT_KEYBINDINGS).toEqual({
      newLocalTab: 'Ctrl+Shift+T',
      closeActivePane: 'Ctrl+Shift+W',
      copy: 'Ctrl+Shift+C',
      paste: 'Ctrl+Shift+V',
      splitHorizontal: 'Ctrl+Shift+D',
      splitVertical: 'Ctrl+Shift+E',
      nextTab: 'Ctrl+Tab',
      prevTab: 'Ctrl+Shift+Tab',
      toggleSidebar: 'Ctrl+B',
    });
  });
});

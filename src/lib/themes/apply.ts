import { BUILT_IN_THEMES } from './presets';
import type { SolariusTheme, UiColorTokens, XtermColorPalette } from './types';

export const HEX_COLOR_REGEX = /^#([0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

const UI_CSS_VAR_MAP: ReadonlyArray<readonly [keyof UiColorTokens, string]> = [
  ['bgPrimary', '--bg-primary'],
  ['bgSecondary', '--bg-secondary'],
  ['bgTertiary', '--bg-tertiary'],
  ['bgHover', '--bg-hover'],
  ['borderColor', '--border-color'],
  ['textPrimary', '--text-primary'],
  ['textSecondary', '--text-secondary'],
  ['accent', '--accent'],
  ['accentHover', '--accent-hover'],
  ['accentMuted', '--accent-muted'],
  ['titlebarBg', '--titlebar-bg'],
  ['sidebarBg', '--sidebar-bg'],
  ['terminalBg', '--terminal-bg'],
];

const REQUIRED_TERMINAL_KEYS: ReadonlyArray<keyof XtermColorPalette> = [
  'background',
  'foreground',
  'cursor',
  'selectionBackground',
  'black',
  'red',
  'green',
  'yellow',
  'blue',
  'magenta',
  'cyan',
  'white',
  'brightBlack',
  'brightRed',
  'brightGreen',
  'brightYellow',
  'brightBlue',
  'brightMagenta',
  'brightCyan',
  'brightWhite',
];

let terminalThemeUpdater: ((palette: XtermColorPalette) => void) | null = null;

/** Registers a callback (typically terminalRegistry.applyThemeToAll) for live terminal theme sync. */
export function registerTerminalThemeUpdater(updater: (palette: XtermColorPalette) => void): void {
  terminalThemeUpdater = updater;
}

function isValidHexColor(value: unknown): value is string {
  return typeof value === 'string' && HEX_COLOR_REGEX.test(value);
}

function slugifyThemeName(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return `custom-${base || 'theme'}`;
}

/** Validates an untrusted custom theme object, ensuring safe hex colors and required fields. */
export function validateCustomTheme(
  input: unknown,
): { ok: true; theme: SolariusTheme } | { ok: false; error: string } {
  if (!input || typeof input !== 'object') {
    return { ok: false, error: 'Theme must be an object.' };
  }

  const candidate = input as Record<string, unknown>;
  if (typeof candidate.name !== 'string' || candidate.name.trim().length === 0) {
    return { ok: false, error: 'Theme name must be a non-empty string.' };
  }
  const name = candidate.name.trim();

  if (candidate.appearance !== 'dark' && candidate.appearance !== 'light') {
    return { ok: false, error: 'Theme appearance must be "dark" or "light".' };
  }

  if (!candidate.ui || typeof candidate.ui !== 'object') {
    return { ok: false, error: 'Theme UI color tokens are required.' };
  }
  const rawUi = candidate.ui as Record<string, unknown>;
  const ui = {} as UiColorTokens;
  for (const [key] of UI_CSS_VAR_MAP) {
    const val = rawUi[key];
    if (!isValidHexColor(val)) {
      return { ok: false, error: `Invalid hex color for ui.${key}.` };
    }
    ui[key] = val;
  }

  if (!candidate.terminal || typeof candidate.terminal !== 'object') {
    return { ok: false, error: 'Theme terminal palette is required.' };
  }
  const rawTerminal = candidate.terminal as Record<string, unknown>;
  const terminal = {} as XtermColorPalette;
  for (const key of REQUIRED_TERMINAL_KEYS) {
    const val = rawTerminal[key];
    if (!isValidHexColor(val)) {
      return { ok: false, error: `Invalid hex color for terminal.${key}.` };
    }
    terminal[key] = val;
  }

  if (rawTerminal.cursorAccent !== undefined) {
    if (!isValidHexColor(rawTerminal.cursorAccent)) {
      return { ok: false, error: 'Invalid hex color for terminal.cursorAccent.' };
    }
    terminal.cursorAccent = rawTerminal.cursorAccent;
  }

  const id =
    typeof candidate.id === 'string' && candidate.id.trim().length > 0
      ? candidate.id.trim()
      : slugifyThemeName(name);

  return {
    ok: true,
    theme: {
      id,
      name,
      appearance: candidate.appearance,
      isCustom: typeof candidate.isCustom === 'boolean' ? candidate.isCustom : true,
      ui,
      terminal,
    },
  };
}

/** Resolves a theme ID (including legacy 'dark'/'light' values) to a SolariusTheme. */
export function resolveThemeById(
  themeId: string,
  customThemes: readonly SolariusTheme[] = [],
): SolariusTheme {
  const normalizedId =
    themeId === 'dark' ? 'catppuccin-mocha' : themeId === 'light' ? 'adwaita-light' : themeId;

  const builtIn = BUILT_IN_THEMES.find((t) => t.id === normalizedId);
  if (builtIn) {
    return builtIn;
  }

  const custom = customThemes.find((t) => t.id === normalizedId);
  if (custom) {
    return custom;
  }

  return BUILT_IN_THEMES[0];
}

/** Applies a SolariusTheme to document root CSS variables and updates live terminal instances. */
export function applySolariusTheme(
  theme: SolariusTheme,
  updateTerminals?: (palette: XtermColorPalette) => void,
): void {
  if (typeof document !== 'undefined') {
    const root = document.documentElement;
    root.dataset.theme = theme.appearance;
    root.dataset.themeId = theme.id;
    root.style.colorScheme = theme.appearance;

    for (const [tokenKey, cssVar] of UI_CSS_VAR_MAP) {
      root.style.setProperty(cssVar, theme.ui[tokenKey]);
    }
  }

  const updater = updateTerminals ?? terminalThemeUpdater;
  if (updater) {
    updater(theme.terminal);
  }
}

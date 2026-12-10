export type BuiltInThemeId =
  | 'catppuccin-mocha'
  | 'catppuccin-macchiato'
  | 'catppuccin-frappe'
  | 'catppuccin-latte'
  | 'adwaita-dark'
  | 'adwaita-light'
  | 'ayu-dark'
  | 'ayu-mirage'
  | 'ayu-light'
  | 'rust'
  | 'navy';

export type ThemeAppearance = 'dark' | 'light';

export interface UiColorTokens {
  bgPrimary: string;
  bgSecondary: string;
  bgTertiary: string;
  bgHover: string;
  borderColor: string;
  textPrimary: string;
  textSecondary: string;
  accent: string;
  accentHover: string;
  accentMuted: string;
  titlebarBg: string;
  sidebarBg: string;
  terminalBg: string;
}

export interface XtermColorPalette {
  background: string;
  foreground: string;
  cursor: string;
  cursorAccent?: string;
  selectionBackground: string;
  black: string;
  red: string;
  green: string;
  yellow: string;
  blue: string;
  magenta: string;
  cyan: string;
  white: string;
  brightBlack: string;
  brightRed: string;
  brightGreen: string;
  brightYellow: string;
  brightBlue: string;
  brightMagenta: string;
  brightCyan: string;
  brightWhite: string;
}

export interface SolariusTheme {
  id: BuiltInThemeId | string;
  name: string;
  appearance: ThemeAppearance;
  isCustom?: boolean;
  ui: UiColorTokens;
  terminal: XtermColorPalette;
}

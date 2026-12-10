import { applySolariusTheme, resolveThemeById } from './themes/apply';
import type { SolariusTheme } from './themes/types';

export type ThemeMode = 'dark' | 'light';

/** Apply the active theme ID (or legacy 'dark' | 'light' mode) to the document root element. */
export function applyTheme(themeIdOrMode: string, customThemes: readonly SolariusTheme[] = []): void {
  const resolved = resolveThemeById(themeIdOrMode, customThemes);
  applySolariusTheme(resolved);
}

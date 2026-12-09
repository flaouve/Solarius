export type ThemeMode = 'dark' | 'light';

/** Apply the active theme mode to the document root element. */
export function applyTheme(mode: ThemeMode): void {
  document.documentElement.dataset.theme = mode;
  document.documentElement.style.colorScheme = mode;
}

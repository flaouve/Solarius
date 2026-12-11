import { create } from 'zustand';
import i18n, { SupportedLanguage } from '../i18n';
import {
  DEFAULT_KEYBINDINGS,
  SHORTCUT_ACTIONS,
  type ShortcutAction,
} from '../lib/keybindings';
import { applyTheme } from '../lib/theme';
import { resolveThemeById, validateCustomTheme } from '../lib/themes/apply';
import type { BuiltInThemeId, SolariusTheme } from '../lib/themes/types';

export interface PersistedSettings {
  theme: BuiltInThemeId | string;
  customThemes: SolariusTheme[];
  language: SupportedLanguage;
  fontFamily: string;
  fontSize: number;
  autoLockMinutes: number;
  autoCloseOnExit: boolean;
  keybindings: Record<ShortcutAction, string>;
  metricsEnabled: boolean;
  metricsCollapsed: boolean;
  metricsIntervalMs: number;
}

export interface SettingsState extends PersistedSettings {
  setTheme: (theme: BuiltInThemeId | string) => void;
  addCustomTheme: (theme: SolariusTheme) => boolean;
  updateCustomTheme: (theme: SolariusTheme) => boolean;
  deleteCustomTheme: (themeId: string) => void;
  setLanguage: (language: SupportedLanguage) => void;
  setFontFamily: (fontFamily: string) => void;
  setFontSize: (fontSize: number) => void;
  setAutoLockMinutes: (minutes: number) => void;
  setAutoCloseOnExit: (autoCloseOnExit: boolean) => void;
  setKeybinding: (action: ShortcutAction, combo: string) => void;
  resetKeybindings: () => void;
  setMetricsEnabled: (enabled: boolean) => void;
  setMetricsCollapsed: (collapsed: boolean) => void;
  setMetricsIntervalMs: (ms: number) => void;
}

const STORAGE_KEY = 'solarius.settings';

const DEFAULT_SETTINGS: PersistedSettings = {
  theme: 'catppuccin-mocha',
  customThemes: [],
  language: 'en',
  fontFamily: "'JetBrains Mono', 'Fira Code', monospace",
  fontSize: 14,
  autoLockMinutes: 15,
  autoCloseOnExit: true,
  keybindings: { ...DEFAULT_KEYBINDINGS },
  metricsEnabled: true,
  metricsCollapsed: false,
  metricsIntervalMs: 3000,
};

function getSafeLocalStorage(): Storage | null {
  try {
    if (typeof window !== 'undefined' && typeof window.localStorage !== 'undefined') {
      return window.localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

function normalizeThemeId(rawTheme: unknown, customThemes: readonly SolariusTheme[]): string {
  if (typeof rawTheme !== 'string' || rawTheme.trim().length === 0) {
    return DEFAULT_SETTINGS.theme;
  }
  if (rawTheme === 'dark') {
    return 'catppuccin-mocha';
  }
  if (rawTheme === 'light') {
    return 'adwaita-light';
  }
  const resolved = resolveThemeById(rawTheme, customThemes);
  return resolved.id === rawTheme ? rawTheme : DEFAULT_SETTINGS.theme;
}

function normalizeKeybindings(raw: unknown): Record<ShortcutAction, string> {
  const result: Record<ShortcutAction, string> = { ...DEFAULT_KEYBINDINGS };
  if (!raw || typeof raw !== 'object') {
    return result;
  }
  const record = raw as Record<string, unknown>;
  for (const action of SHORTCUT_ACTIONS) {
    const val = record[action];
    if (typeof val === 'string' && val.trim().length > 0) {
      result[action] = val.trim();
    }
  }
  return result;
}

function loadPersistedSettings(): PersistedSettings {
  const storage = getSafeLocalStorage();
  if (!storage) {
    return { ...DEFAULT_SETTINGS, customThemes: [], keybindings: { ...DEFAULT_KEYBINDINGS } };
  }

  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) {
      return { ...DEFAULT_SETTINGS, customThemes: [], keybindings: { ...DEFAULT_KEYBINDINGS } };
    }
    const parsed = JSON.parse(raw) as Partial<PersistedSettings>;

    const customThemes: SolariusTheme[] = [];
    if (Array.isArray(parsed.customThemes)) {
      for (const item of parsed.customThemes) {
        const result = validateCustomTheme(item);
        if (result.ok) {
          customThemes.push({ ...result.theme, isCustom: true });
        }
      }
    }

    return {
      theme: normalizeThemeId(parsed.theme, customThemes),
      customThemes,
      language: parsed.language === 'tr' || parsed.language === 'en' ? parsed.language : DEFAULT_SETTINGS.language,
      fontFamily:
        typeof parsed.fontFamily === 'string' && parsed.fontFamily.trim().length > 0
          ? parsed.fontFamily
          : DEFAULT_SETTINGS.fontFamily,
      fontSize:
        typeof parsed.fontSize === 'number' && Number.isFinite(parsed.fontSize)
          ? Math.min(28, Math.max(10, parsed.fontSize))
          : DEFAULT_SETTINGS.fontSize,
      autoLockMinutes:
        typeof parsed.autoLockMinutes === 'number' && Number.isFinite(parsed.autoLockMinutes)
          ? Math.max(0, Math.floor(parsed.autoLockMinutes))
          : DEFAULT_SETTINGS.autoLockMinutes,
      autoCloseOnExit:
        typeof parsed.autoCloseOnExit === 'boolean'
          ? parsed.autoCloseOnExit
          : DEFAULT_SETTINGS.autoCloseOnExit,
      keybindings: normalizeKeybindings(parsed.keybindings),
      metricsEnabled:
        typeof parsed.metricsEnabled === 'boolean'
          ? parsed.metricsEnabled
          : DEFAULT_SETTINGS.metricsEnabled,
      metricsCollapsed:
        typeof parsed.metricsCollapsed === 'boolean'
          ? parsed.metricsCollapsed
          : DEFAULT_SETTINGS.metricsCollapsed,
      metricsIntervalMs:
        typeof parsed.metricsIntervalMs === 'number' && Number.isFinite(parsed.metricsIntervalMs)
          ? Math.min(60000, Math.max(1000, Math.round(parsed.metricsIntervalMs)))
          : DEFAULT_SETTINGS.metricsIntervalMs,
    };
  } catch {
    return { ...DEFAULT_SETTINGS, customThemes: [], keybindings: { ...DEFAULT_KEYBINDINGS } };
  }
}

function savePersistedSettings(settings: PersistedSettings): void {
  const storage = getSafeLocalStorage();
  if (!storage) {
    return;
  }
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Ignore storage quota or serialization errors.
  }
}

function syncSideEffects(settings: PersistedSettings): void {
  if (typeof document !== 'undefined') {
    applyTheme(settings.theme, settings.customThemes);
  }
  if (i18n.language !== settings.language) {
    void i18n.changeLanguage(settings.language);
  }
}

const initialSettings = loadPersistedSettings();
syncSideEffects(initialSettings);

function pickPersisted(state: SettingsState): PersistedSettings {
  return {
    theme: state.theme,
    customThemes: state.customThemes,
    language: state.language,
    fontFamily: state.fontFamily,
    fontSize: state.fontSize,
    autoLockMinutes: state.autoLockMinutes,
    autoCloseOnExit: state.autoCloseOnExit,
    keybindings: state.keybindings,
    metricsEnabled: state.metricsEnabled,
    metricsCollapsed: state.metricsCollapsed,
    metricsIntervalMs: state.metricsIntervalMs,
  };
}

export const useSettingsStore = create<SettingsState>((set, get) => ({
  ...initialSettings,

  setTheme: (theme) => {
    const customThemes = get().customThemes;
    const resolved = resolveThemeById(theme, customThemes);
    set({ theme: resolved.id });
    const next = pickPersisted(get());
    savePersistedSettings(next);
    if (typeof document !== 'undefined') {
      applyTheme(resolved.id, customThemes);
    }
  },

  addCustomTheme: (theme) => {
    const result = validateCustomTheme({ ...theme, isCustom: true });
    if (!result.ok) {
      return false;
    }
    const validated: SolariusTheme = { ...result.theme, isCustom: true };
    const existing = get().customThemes.filter((t) => t.id !== validated.id);
    const customThemes = [...existing, validated];
    set({ customThemes, theme: validated.id });
    savePersistedSettings(pickPersisted(get()));
    if (typeof document !== 'undefined') {
      applyTheme(validated.id, customThemes);
    }
    return true;
  },

  updateCustomTheme: (theme) => {
    const result = validateCustomTheme({ ...theme, isCustom: true });
    if (!result.ok) {
      return false;
    }
    const validated: SolariusTheme = { ...result.theme, isCustom: true };
    const customThemes = get().customThemes.map((t) => (t.id === validated.id ? validated : t));
    set({ customThemes });
    savePersistedSettings(pickPersisted(get()));
    if (typeof document !== 'undefined' && get().theme === validated.id) {
      applyTheme(validated.id, customThemes);
    }
    return true;
  },

  deleteCustomTheme: (themeId) => {
    const state = get();
    const customThemes = state.customThemes.filter((t) => t.id !== themeId);
    const nextTheme = state.theme === themeId ? DEFAULT_SETTINGS.theme : state.theme;
    set({ customThemes, theme: nextTheme });
    savePersistedSettings(pickPersisted(get()));
    if (typeof document !== 'undefined') {
      applyTheme(nextTheme, customThemes);
    }
  },

  setLanguage: (language) => {
    set({ language });
    const next = pickPersisted(get());
    savePersistedSettings(next);
    void i18n.changeLanguage(language);
  },

  setFontFamily: (fontFamily) => {
    const trimmed = fontFamily.trim() || DEFAULT_SETTINGS.fontFamily;
    set({ fontFamily: trimmed });
    savePersistedSettings(pickPersisted(get()));
  },

  setFontSize: (fontSize) => {
    const clamped = Math.min(28, Math.max(10, Math.round(fontSize)));
    set({ fontSize: clamped });
    savePersistedSettings(pickPersisted(get()));
  },

  setAutoLockMinutes: (minutes) => {
    const clamped = Math.max(0, Math.floor(minutes));
    set({ autoLockMinutes: clamped });
    savePersistedSettings(pickPersisted(get()));
  },

  setMetricsEnabled: (metricsEnabled) => {
    set({ metricsEnabled });
    savePersistedSettings(pickPersisted(get()));
  },

  setMetricsCollapsed: (metricsCollapsed) => {
    set({ metricsCollapsed });
    savePersistedSettings(pickPersisted(get()));
  },

  setMetricsIntervalMs: (ms) => {
    set({ metricsIntervalMs: Math.min(60000, Math.max(1000, Math.round(ms))) });
    savePersistedSettings(pickPersisted(get()));
  },

  setAutoCloseOnExit: (autoCloseOnExit) => {
    set({ autoCloseOnExit });
    savePersistedSettings(pickPersisted(get()));
  },

  setKeybinding: (action, combo) => {
    const trimmed = combo.trim();
    if (!trimmed) {
      return;
    }
    set((state) => ({
      keybindings: {
        ...state.keybindings,
        [action]: trimmed,
      },
    }));
    savePersistedSettings(pickPersisted(get()));
  },

  resetKeybindings: () => {
    set({ keybindings: { ...DEFAULT_KEYBINDINGS } });
    savePersistedSettings(pickPersisted(get()));
  },
}));

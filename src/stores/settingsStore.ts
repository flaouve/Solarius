import { create } from 'zustand';
import i18n, { SupportedLanguage } from '../i18n';
import { applyTheme, ThemeMode } from '../lib/theme';

export interface PersistedSettings {
  theme: ThemeMode;
  language: SupportedLanguage;
  fontFamily: string;
  fontSize: number;
  autoLockMinutes: number;
}

export interface SettingsState extends PersistedSettings {
  setTheme: (theme: ThemeMode) => void;
  setLanguage: (language: SupportedLanguage) => void;
  setFontFamily: (fontFamily: string) => void;
  setFontSize: (fontSize: number) => void;
  setAutoLockMinutes: (minutes: number) => void;
}

const STORAGE_KEY = 'solarius.settings';

const DEFAULT_SETTINGS: PersistedSettings = {
  theme: 'dark',
  language: 'en',
  fontFamily: "'JetBrains Mono', 'Fira Code', monospace",
  fontSize: 14,
  autoLockMinutes: 15,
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

function loadPersistedSettings(): PersistedSettings {
  const storage = getSafeLocalStorage();
  if (!storage) {
    return { ...DEFAULT_SETTINGS };
  }

  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) {
      return { ...DEFAULT_SETTINGS };
    }
    const parsed = JSON.parse(raw) as Partial<PersistedSettings>;
    return {
      theme: parsed.theme === 'light' || parsed.theme === 'dark' ? parsed.theme : DEFAULT_SETTINGS.theme,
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
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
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
    applyTheme(settings.theme);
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
    language: state.language,
    fontFamily: state.fontFamily,
    fontSize: state.fontSize,
    autoLockMinutes: state.autoLockMinutes,
  };
}

export const useSettingsStore = create<SettingsState>((set, get) => ({
  ...initialSettings,

  setTheme: (theme) => {
    set({ theme });
    const next = pickPersisted(get());
    savePersistedSettings(next);
    if (typeof document !== 'undefined') {
      applyTheme(theme);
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
}));

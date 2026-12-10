import { describe, it, expect, vi } from 'vitest';
import { BUILT_IN_THEMES } from './presets';
import { applySolariusTheme, validateCustomTheme } from './apply';

describe('theme engine', () => {
  it('provides all 11 required presets including catppuccin, adwaita, ayu, rust, and navy', () => {
    const ids = BUILT_IN_THEMES.map((t) => t.id);
    expect(ids).toEqual([
      'catppuccin-mocha', 'catppuccin-macchiato', 'catppuccin-frappe', 'catppuccin-latte',
      'adwaita-dark', 'adwaita-light',
      'ayu-dark', 'ayu-mirage', 'ayu-light',
      'rust', 'navy',
    ]);
  });

  it('applies CSS variables and updates live terminal instances without disconnecting', () => {
    const rustTheme = BUILT_IN_THEMES.find((t) => t.id === 'rust')!;
    const updateTerminals = vi.fn();
    applySolariusTheme(rustTheme, updateTerminals);
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(document.documentElement.style.getPropertyValue('--bg-primary')).toBe(rustTheme.ui.bgPrimary);
    expect(updateTerminals).toHaveBeenCalledWith(rustTheme.terminal);
  });

  it('rejects malformed hex colors, empty names, or unsafe CSS values in custom themes', () => {
    expect(validateCustomTheme({ name: '', ui: {}, terminal: {} }).ok).toBe(false);
    const badHex = structuredClone(BUILT_IN_THEMES[0]);
    badHex.ui.bgPrimary = 'red; background: url(evil)';
    expect(validateCustomTheme(badHex).ok).toBe(false);
  });
});

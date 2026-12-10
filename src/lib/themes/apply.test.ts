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

  it('enforces isCustom: true, validates ID format, and rejects built-in ID collisions', () => {
    const base = structuredClone(BUILT_IN_THEMES[0]);

    // Collides with built-in preset ID
    expect(validateCustomTheme({ ...base, id: 'catppuccin-mocha' }).ok).toBe(false);
    // Collides with legacy dark/light aliases
    expect(validateCustomTheme({ ...base, id: 'dark' }).ok).toBe(false);
    expect(validateCustomTheme({ ...base, id: 'light' }).ok).toBe(false);

    // Invalid ID characters or length > 64
    expect(validateCustomTheme({ ...base, id: 'bad id!' }).ok).toBe(false);
    expect(validateCustomTheme({ ...base, id: 'a'.repeat(65) }).ok).toBe(false);

    // Valid custom ID enforces isCustom: true even if input has isCustom: false
    const valid = validateCustomTheme({ ...base, id: 'my-custom_1', isCustom: false });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.theme.id).toBe('my-custom_1');
      expect(valid.theme.isCustom).toBe(true);
    }

    // Missing ID generates a valid custom-prefixed slug
    const { id: _omitted, ...withoutId } = base;
    const generated = validateCustomTheme(withoutId);
    expect(generated.ok).toBe(true);
    if (generated.ok) {
      expect(generated.theme.id.startsWith('custom-')).toBe(true);
      expect(generated.theme.isCustom).toBe(true);
    }
  });
});

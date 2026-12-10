import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '../../i18n';
import { BUILT_IN_THEMES } from '../../lib/themes/presets';
import { useSettingsStore } from '../../stores/settingsStore';
import { SettingsView } from './SettingsView';

vi.mock('../../lib/terminalRegistry', () => ({}));

describe('SettingsView custom theme management', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    localStorage.clear();
    await i18n.changeLanguage('en');
    useSettingsStore.setState({
      theme: 'catppuccin-mocha',
      customThemes: [],
      language: 'en',
      fontFamily: "'JetBrains Mono', 'Fira Code', monospace",
      fontSize: 14,
      autoLockMinutes: 15,
    });
  });

  it('creates a new custom theme without overwriting the currently active custom theme', () => {
    const existingCustom = {
      ...structuredClone(BUILT_IN_THEMES[0]),
      id: 'custom-existing-1',
      name: 'Existing Custom',
      isCustom: true,
    };
    useSettingsStore.setState({
      theme: existingCustom.id,
      customThemes: [existingCustom],
    });

    render(<SettingsView />);

    fireEvent.click(screen.getByRole('button', { name: /create custom theme/i }));
    const nameInput = screen.getByLabelText(/theme name/i);
    fireEvent.change(nameInput, { target: { value: 'Second Custom' } });
    fireEvent.click(screen.getByRole('button', { name: /save & apply theme/i }));

    const state = useSettingsStore.getState();
    expect(state.customThemes).toHaveLength(2);
    expect(state.customThemes.find((t) => t.id === 'custom-existing-1')?.name).toBe('Existing Custom');
    const created = state.customThemes.find((t) => t.name === 'Second Custom');
    expect(created).toBeDefined();
    expect(created?.id).not.toBe('custom-existing-1');
    expect(state.theme).toBe(created?.id);
  });

  it('imports a valid custom theme JSON file and activates it', async () => {
    render(<SettingsView />);

    const validTheme = {
      ...structuredClone(BUILT_IN_THEMES[0]),
      id: 'custom-imported-ocean',
      name: 'Imported Ocean',
      isCustom: true,
    };
    const file = new File([JSON.stringify(validTheme)], 'ocean.json', {
      type: 'application/json',
    });

    const input = screen.getByLabelText(/import json/i) as HTMLInputElement;
    fireEvent.change(input, { target: { files: [file] } });

    await waitFor(() => {
      const state = useSettingsStore.getState();
      expect(state.customThemes.some((t) => t.id === 'custom-imported-ocean')).toBe(true);
      expect(state.theme).toBe('custom-imported-ocean');
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('rejects malformed JSON, invalid hex, and unsafe CSS without changing the active theme', async () => {
    render(<SettingsView />);
    const input = screen.getByLabelText(/import json/i) as HTMLInputElement;

    // 1. Malformed JSON
    const malformedFile = new File(['{ not valid json'], 'bad.json', { type: 'application/json' });
    fireEvent.change(input, { target: { files: [malformedFile] } });

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/invalid theme json/i);
    });
    expect(useSettingsStore.getState().theme).toBe('catppuccin-mocha');
    expect(useSettingsStore.getState().customThemes).toHaveLength(0);

    // 2. Unsafe CSS / invalid hex
    const unsafeTheme = structuredClone(BUILT_IN_THEMES[0]);
    unsafeTheme.id = 'custom-unsafe';
    unsafeTheme.ui.bgPrimary = 'red; background: url(evil)';
    const unsafeFile = new File([JSON.stringify(unsafeTheme)], 'unsafe.json', {
      type: 'application/json',
    });
    fireEvent.change(input, { target: { files: [unsafeFile] } });

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/invalid hex color/i);
    });
    expect(useSettingsStore.getState().theme).toBe('catppuccin-mocha');
    expect(useSettingsStore.getState().customThemes).toHaveLength(0);
  });

  it('exports a custom theme as JSON download', () => {
    const customTheme = {
      ...structuredClone(BUILT_IN_THEMES[0]),
      id: 'custom-export-test',
      name: 'Export Test',
      isCustom: true,
    };
    useSettingsStore.setState({
      theme: customTheme.id,
      customThemes: [customTheme],
    });

    const createObjectUrlSpy = vi
      .spyOn(URL, 'createObjectURL')
      .mockReturnValue('blob:mock-theme-url');
    const revokeObjectUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const anchorClickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {});

    try {
      render(<SettingsView />);
      fireEvent.click(screen.getByRole('button', { name: /export custom theme/i }));

      expect(createObjectUrlSpy).toHaveBeenCalledTimes(1);
      const blobArg = createObjectUrlSpy.mock.calls[0]?.[0];
      expect(blobArg).toBeInstanceOf(Blob);
      expect(anchorClickSpy).toHaveBeenCalledTimes(1);
      expect(revokeObjectUrlSpy).toHaveBeenCalledWith('blob:mock-theme-url');
    } finally {
      createObjectUrlSpy.mockRestore();
      revokeObjectUrlSpy.mockRestore();
      anchorClickSpy.mockRestore();
    }
  });
});

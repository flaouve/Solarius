import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import i18n from '../../i18n';
import { DEFAULT_KEYBINDINGS } from '../../lib/keybindings';
import { useSettingsStore } from '../../stores/settingsStore';
import { ShortcutsSection } from './ShortcutsSection';

describe('ShortcutsSection', () => {
  beforeEach(async () => {
    localStorage.clear();
    await i18n.changeLanguage('en');
    useSettingsStore.getState().resetKeybindings();
  });

  it('enters recording mode on click, updates shortcut on Ctrl+T, and resets to defaults', () => {
    render(<ShortcutsSection />);

    const newTabBtn = screen.getByRole('button', { name: /new local terminal tab/i });
    expect(newTabBtn).toHaveTextContent(DEFAULT_KEYBINDINGS.newLocalTab);

    fireEvent.click(newTabBtn);
    expect(newTabBtn).toHaveTextContent(/press keys/i);

    fireEvent.keyDown(newTabBtn, { key: 't', ctrlKey: true });

    expect(useSettingsStore.getState().keybindings.newLocalTab).toBe('Ctrl+T');
    expect(newTabBtn).toHaveTextContent('Ctrl+T');

    const resetBtn = screen.getByRole('button', { name: /reset/i });
    fireEvent.click(resetBtn);

    expect(useSettingsStore.getState().keybindings).toEqual(DEFAULT_KEYBINDINGS);
    expect(newTabBtn).toHaveTextContent(DEFAULT_KEYBINDINGS.newLocalTab);
  });
});

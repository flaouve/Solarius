import { render, screen, fireEvent } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import App from './App';
import i18n from './i18n';
import { applyTheme } from './lib/theme';

describe('App scaffold', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en');
    applyTheme('dark');
  });

  it('renders Solarius in English by default and switches to Turkish', async () => {
    render(<App />);
    expect(screen.getByText('Solarius')).toBeInTheDocument();
    expect(screen.getByText(/Local SSH Workspace/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /TR/i }));
    expect(await screen.findByText(/Yerel SSH Çalışma Alanı/i)).toBeInTheDocument();
  });

  it('toggles data-theme between dark and light', () => {
    render(<App />);
    expect(document.documentElement.dataset.theme).toBe('dark');
    fireEvent.click(screen.getByRole('button', { name: /theme/i }));
    expect(document.documentElement.dataset.theme).toBe('light');
  });
});

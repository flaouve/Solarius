import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import App from './App';
import i18n from './i18n';
import { applyTheme } from './lib/theme';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}));

const mockedInvoke = vi.mocked(invoke);

describe('App scaffold', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    await i18n.changeLanguage('en');
    applyTheme('dark');
  });

  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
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

  it('skips invoking app_info when not running under Tauri runtime', () => {
    render(<App />);
    expect(mockedInvoke).not.toHaveBeenCalled();
  });

  it('invokes app_info and renders metadata when running under Tauri runtime', async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    mockedInvoke.mockResolvedValueOnce({
      name: 'solarius',
      version: '0.1.0',
      vault_path: '/tmp/test.solarius',
    });

    render(<App />);

    await waitFor(() => {
      expect(mockedInvoke).toHaveBeenCalledWith('app_info');
    });
    expect(await screen.findByText('v0.1.0')).toBeInTheDocument();
    expect(screen.getByText('/tmp/test.solarius')).toBeInTheDocument();
  });

  it('handles app_info IPC errors gracefully under Tauri runtime', async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    mockedInvoke.mockRejectedValueOnce(new Error('IPC unavailable'));

    render(<App />);

    await waitFor(() => {
      expect(mockedInvoke).toHaveBeenCalledWith('app_info');
    });
    expect(screen.getByText('Solarius')).toBeInTheDocument();
  });
});

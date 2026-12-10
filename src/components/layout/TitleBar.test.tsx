import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '../../i18n';
import { TitleBar } from './TitleBar';

const mockWindow = {
  minimize: vi.fn().mockResolvedValue(undefined),
  toggleMaximize: vi.fn().mockResolvedValue(undefined),
  isMaximized: vi.fn().mockResolvedValue(false),
  close: vi.fn().mockResolvedValue(undefined),
  onResized: vi.fn().mockResolvedValue(() => {}),
};

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: vi.fn(() => mockWindow),
}));

describe('TitleBar', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await i18n.changeLanguage('en');
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  });

  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  });

  it('renders centered title, quick actions, and safely no-ops window controls outside Tauri', () => {
    render(
      <TitleBar
        title="Solarius — prod@10.0.0.5"
        sidebarOpen={true}
        onToggleSidebar={vi.fn()}
        onNewLocalTerminal={vi.fn()}
        onNavigate={vi.fn()}
        onLockVault={vi.fn()}
      />,
    );

    expect(screen.getByText('Solarius — prod@10.0.0.5')).toBeInTheDocument();
    expect(() => {
      fireEvent.click(screen.getByRole('button', { name: /minimize/i }));
      fireEvent.click(screen.getByRole('button', { name: /maximize/i }));
      fireEvent.click(screen.getByRole('button', { name: /close/i }));
      fireEvent.doubleClick(screen.getByTestId('titlebar-drag-region'));
    }).not.toThrow();

    expect(mockWindow.minimize).not.toHaveBeenCalled();
    expect(mockWindow.toggleMaximize).not.toHaveBeenCalled();
    expect(mockWindow.close).not.toHaveBeenCalled();
  });

  it('invokes sidebar, local terminal, quick navigation, and lock callbacks', () => {
    const onToggleSidebar = vi.fn();
    const onNewLocalTerminal = vi.fn();
    const onNavigate = vi.fn();
    const onLockVault = vi.fn();

    render(
      <TitleBar
        title="Solarius"
        activeSection="settings"
        sidebarOpen={true}
        onToggleSidebar={onToggleSidebar}
        onNewLocalTerminal={onNewLocalTerminal}
        onNavigate={onNavigate}
        onLockVault={onLockVault}
      />,
    );

    expect(screen.getByRole('button', { name: 'Settings' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('button', { name: 'Terminal' })).not.toHaveAttribute('aria-current');

    fireEvent.click(screen.getByRole('button', { name: /collapse sidebar/i }));
    expect(onToggleSidebar).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: /new local terminal/i }));
    expect(onNewLocalTerminal).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Terminal' }));
    fireEvent.click(screen.getByRole('button', { name: /hosts/i }));
    fireEvent.click(screen.getByRole('button', { name: /keychain/i }));
    fireEvent.click(screen.getByRole('button', { name: /sftp/i }));
    fireEvent.click(screen.getByRole('button', { name: /settings/i }));
    expect(onNavigate).toHaveBeenNthCalledWith(1, 'terminal');
    expect(onNavigate).toHaveBeenNthCalledWith(2, 'hosts');
    expect(onNavigate).toHaveBeenNthCalledWith(3, 'keychain');
    expect(onNavigate).toHaveBeenNthCalledWith(4, 'sftp');
    expect(onNavigate).toHaveBeenNthCalledWith(5, 'settings');

    fireEvent.click(screen.getByRole('button', { name: /lock vault/i }));
    expect(onLockVault).toHaveBeenCalledTimes(1);
  });

  it('hides workspace quick actions when locked while keeping drag region and window controls', () => {
    render(<TitleBar title="Solarius" locked />);

    expect(screen.getByText('Solarius')).toBeInTheDocument();
    expect(screen.getByTestId('titlebar-drag-region')).toHaveAttribute('data-tauri-drag-region');
    expect(screen.getByRole('button', { name: /minimize/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /maximize/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /close/i })).toBeInTheDocument();

    expect(screen.queryByRole('button', { name: /sidebar/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /new local terminal/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /lock vault/i })).not.toBeInTheDocument();
  });

  it('calls Tauri window APIs when __TAURI_INTERNALS__ is present', async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    mockWindow.isMaximized.mockResolvedValueOnce(false).mockResolvedValueOnce(true);

    render(
      <TitleBar
        title="Solarius"
        sidebarOpen={false}
        onToggleSidebar={vi.fn()}
        onNewLocalTerminal={vi.fn()}
        onNavigate={vi.fn()}
        onLockVault={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /minimize/i }));
    await waitFor(() => {
      expect(mockWindow.minimize).toHaveBeenCalledTimes(1);
    });

    fireEvent.click(screen.getByRole('button', { name: /maximize/i }));
    await waitFor(() => {
      expect(mockWindow.toggleMaximize).toHaveBeenCalledTimes(1);
    });

    // Double-clicking data-tauri-drag-region is handled natively by Tauri v2, not JS onDoubleClick.
    fireEvent.doubleClick(screen.getByTestId('titlebar-drag-region'));
    expect(mockWindow.toggleMaximize).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: /close/i }));
    await waitFor(() => {
      expect(mockWindow.close).toHaveBeenCalledTimes(1);
    });
  });
});

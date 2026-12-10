import { open, save } from '@tauri-apps/plugin-dialog';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ChevronRight,
  CornerLeftUp,
  Download,
  File as FileIcon,
  Folder,
  FolderPlus,
  FolderSync,
  Link2,
  Pencil,
  Plug,
  RefreshCw,
  Shield,
  Trash2,
  Unplug,
  Upload,
  X,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { generateId } from '../../lib/id';
import {
  formatIpcError,
  ipc,
  isSolariusError,
  type HostSummary,
  type RemoteFileEntry,
  type TransferProgress,
} from '../../lib/ipc';
import { useVaultStore } from '../../stores/vaultStore';
import { HostKeyModal, type HostKeyModalState } from '../terminal/HostKeyModal';
import { FileActionModals, type FileActionModalState } from './FileActionModals';
import {
  buildBreadcrumbs,
  extractFileName,
  formatBytes,
  formatModifiedTimestamp,
  formatOctalMode,
  formatSymbolicPermissions,
  isHostKeyMismatchMessage,
  isValidRemoteEntryName,
  joinRemotePath,
  normalizeRemotePath,
  parentRemoteDir,
} from './sftpUtils';
import { TransferBar, type TransferItem } from './TransferBar';

type SortField = 'name' | 'size' | 'permissions' | 'modified_unix';
type SortDirection = 'asc' | 'desc';

export interface SftpBrowserProps {
  initialHostId?: string;
}

/** Interactive SFTP remote file browser with breadcrumbs, sorting, file CRUD, TOFU modal, and transfer queue. */
export function SftpBrowser({ initialHostId }: SftpBrowserProps = {}) {
  const { t } = useTranslation();
  const hosts = useVaultStore((state) => state.hosts);
  const hostSelectId = useId();

  const [selectedHostId, setSelectedHostId] = useState<string>(
    () => initialHostId ?? hosts[0]?.id ?? '',
  );
  const [sftpId, setSftpId] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [loadingDir, setLoadingDir] = useState(false);
  const [currentPath, setCurrentPath] = useState('/');
  const [entries, setEntries] = useState<RemoteFileEntry[]>([]);
  const [toastError, setToastError] = useState<string | null>(null);
  const [hostKeyModal, setHostKeyModal] = useState<HostKeyModalState | null>(null);
  const [actionModal, setActionModal] = useState<FileActionModalState | null>(null);
  const [transfers, setTransfers] = useState<TransferItem[]>([]);
  const [sortField, setSortField] = useState<SortField>('name');
  const [sortDirection, setSortDirection] = useState<SortDirection>('asc');
  const [dirsFirst, setDirsFirst] = useState(true);

  const mountedRef = useRef(true);
  const activeSftpIdRef = useRef<string | null>(null);
  const connectingRef = useRef(false);
  const pendingPromptIdRef = useRef<string | null>(null);
  const currentPathRef = useRef(currentPath);
  const connectEpochRef = useRef(0);
  const navEpochRef = useRef(0);

  useEffect(() => {
    currentPathRef.current = currentPath;
  }, [currentPath]);

  useEffect(() => {
    if (initialHostId && !sftpId) {
      setSelectedHostId(initialHostId);
    }
  }, [initialHostId, sftpId]);

  const effectiveHostId = useMemo(() => {
    if (selectedHostId && hosts.some((h) => h.id === selectedHostId)) {
      return selectedHostId;
    }
    return hosts[0]?.id ?? '';
  }, [hosts, selectedHostId]);

  const activeHost: HostSummary | undefined = useMemo(
    () => hosts.find((h) => h.id === effectiveHostId),
    [hosts, effectiveHostId],
  );

  const rejectPendingPrompt = useCallback(() => {
    const pendingId = pendingPromptIdRef.current;
    if (pendingId) {
      pendingPromptIdRef.current = null;
      void ipc.sshAcceptHostKey(pendingId, false).catch(() => {});
    }
  }, []);

  const closeActiveSession = useCallback(async () => {
    connectEpochRef.current += 1;
    navEpochRef.current += 1;
    connectingRef.current = false;
    rejectPendingPrompt();
    const existingId = activeSftpIdRef.current;
    activeSftpIdRef.current = null;
    if (mountedRef.current) {
      setSftpId(null);
      setConnecting(false);
      setLoadingDir(false);
      setEntries([]);
      setCurrentPath('/');
      setHostKeyModal(null);
    }
    if (existingId) {
      try {
        await ipc.sftpClose(existingId);
      } catch {
        // Ignore close errors when session is already terminated.
      }
    }
  }, [rejectPendingPrompt]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      connectEpochRef.current += 1;
      navEpochRef.current += 1;
      connectingRef.current = false;
      rejectPendingPrompt();
      const existingId = activeSftpIdRef.current;
      activeSftpIdRef.current = null;
      if (existingId) {
        void ipc.sftpClose(existingId).catch(() => {});
      }
    };
  }, [rejectPendingPrompt]);

  const handleSftpError = useCallback(
    (err: unknown, context: 'connect' | 'operation' = 'operation') => {
      const message = formatIpcError(err);
      if (isSolariusError(err) && err.kind === 'sftp_permission_denied') {
        setToastError(t('sftp.errors.permissionDenied', { message }));
        return;
      }
      if (isSolariusError(err) && err.kind === 'session_not_found') {
        activeSftpIdRef.current = null;
        setSftpId(null);
        setEntries([]);
        setCurrentPath('/');
        setToastError(t('sftp.errors.operationFailed', { message }));
        return;
      }
      if (context === 'connect') {
        setToastError(t('sftp.errors.connectionFailed', { message }));
      } else {
        setToastError(t('sftp.errors.operationFailed', { message }));
      }
    },
    [t],
  );

  const loadDirectory = useCallback(
    async (sessionId: string, targetPath: string) => {
      const normalizedTarget = normalizeRemotePath(targetPath);
      const navEpoch = ++navEpochRef.current;
      setLoadingDir(true);
      setToastError(null);
      try {
        const list = await ipc.sftpListDir(sessionId, normalizedTarget);
        if (
          !mountedRef.current ||
          activeSftpIdRef.current !== sessionId ||
          navEpochRef.current !== navEpoch
        ) {
          return;
        }
        const sanitizedEntries = list
          .filter((entry) => isValidRemoteEntryName(entry.name))
          .map((entry) => ({
            ...entry,
            path: entry.path
              ? normalizeRemotePath(entry.path)
              : joinRemotePath(normalizedTarget, entry.name),
          }));
        setEntries(sanitizedEntries);
        setCurrentPath(normalizedTarget);
      } catch (err) {
        if (
          !mountedRef.current ||
          activeSftpIdRef.current !== sessionId ||
          navEpochRef.current !== navEpoch
        ) {
          return;
        }
        handleSftpError(err, 'operation');
      } finally {
        if (mountedRef.current && navEpochRef.current === navEpoch) {
          setLoadingDir(false);
        }
      }
    },
    [handleSftpError],
  );

  async function handleConnect() {
    if (!effectiveHostId || connectingRef.current) {
      return;
    }

    await closeActiveSession();

    const epoch = connectEpochRef.current + 1;
    connectEpochRef.current = epoch;
    connectingRef.current = true;
    setConnecting(true);
    setToastError(null);

    try {
      const openedId = await ipc.sftpOpen(effectiveHostId, (prompt) => {
        if (!mountedRef.current || connectEpochRef.current !== epoch) {
          void ipc.sshAcceptHostKey(prompt.request_id, false).catch(() => {});
          return;
        }
        if (pendingPromptIdRef.current && pendingPromptIdRef.current !== prompt.request_id) {
          void ipc.sshAcceptHostKey(pendingPromptIdRef.current, false).catch(() => {});
        }
        pendingPromptIdRef.current = prompt.request_id;
        setHostKeyModal({ mode: 'prompt', prompt });
      });

      if (!mountedRef.current || connectEpochRef.current !== epoch) {
        void ipc.sftpClose(openedId).catch(() => {});
        return;
      }

      connectingRef.current = false;
      pendingPromptIdRef.current = null;
      activeSftpIdRef.current = openedId;
      setSftpId(openedId);
      setConnecting(false);
      setHostKeyModal((prev) => (prev?.mode === 'prompt' ? null : prev));
      await loadDirectory(openedId, '/');
    } catch (err) {
      if (!mountedRef.current || connectEpochRef.current !== epoch) {
        return;
      }
      connectingRef.current = false;
      pendingPromptIdRef.current = null;
      setConnecting(false);
      setHostKeyModal((prev) => (prev?.mode === 'prompt' ? null : prev));
      const message = formatIpcError(err);
      if (
        (isSolariusError(err) && err.kind === 'host_key_mismatch') ||
        isHostKeyMismatchMessage(message)
      ) {
        setHostKeyModal({
          mode: 'mismatch',
          host: activeHost?.hostname ?? '',
          port: activeHost?.port ?? 22,
          message,
        });
        return;
      }
      handleSftpError(err, 'connect');
    }
  }

  function handleHostChange(nextHostId: string) {
    setSelectedHostId(nextHostId);
    setToastError(null);
    if (
      activeSftpIdRef.current ||
      connectingRef.current ||
      pendingPromptIdRef.current ||
      hostKeyModal
    ) {
      void closeActiveSession();
    }
  }

  function resolveHostKeyPrompt(accept: boolean) {
    if (hostKeyModal?.mode !== 'prompt') {
      return;
    }
    const requestId = hostKeyModal.prompt.request_id;
    if (pendingPromptIdRef.current === requestId) {
      pendingPromptIdRef.current = null;
    }
    setHostKeyModal(null);
    void ipc.sshAcceptHostKey(requestId, accept).catch(() => {});
  }

  function updateTransferProgress(transferId: string, progress: TransferProgress) {
    if (!mountedRef.current) {
      return;
    }
    setTransfers((prev) =>
      prev.map((item) => {
        if (item.transferId !== transferId && item.transferId !== progress.transfer_id) {
          return item;
        }
        return {
          ...item,
          bytesTransferred: progress.bytes_transferred,
          totalBytes: progress.total_bytes ?? item.totalBytes,
          status:
            item.status === 'cancelled'
              ? 'cancelled'
              : progress.done
                ? 'completed'
                : 'transferring',
        };
      }),
    );
  }

  async function handleUpload() {
    const activeId = activeSftpIdRef.current;
    if (!activeId) {
      return;
    }

    let selected: string | string[] | null;
    try {
      selected = await open({ multiple: false, directory: false });
    } catch (err) {
      if (mountedRef.current) {
        setToastError(formatIpcError(err));
      }
      return;
    }
    if (!selected || !mountedRef.current || activeSftpIdRef.current !== activeId) {
      return;
    }

    const localPath = Array.isArray(selected) ? selected[0] : selected;
    if (!localPath) {
      return;
    }

    const fileName = extractFileName(localPath);
    const targetDir = currentPathRef.current;
    const remotePath = joinRemotePath(targetDir, fileName);
    const transferId = generateId();

    setTransfers((prev) => [
      {
        transferId,
        direction: 'upload',
        fileName,
        remotePath,
        bytesTransferred: 0,
        totalBytes: null,
        status: 'transferring',
      },
      ...prev,
    ]);

    try {
      await ipc.sftpUpload(
        activeId,
        localPath,
        remotePath,
        (progress) => updateTransferProgress(transferId, progress),
        transferId,
      );
      if (!mountedRef.current) {
        return;
      }
      setTransfers((prev) =>
        prev.map((item) =>
          item.transferId === transferId && item.status !== 'cancelled'
            ? { ...item, status: 'completed' }
            : item,
        ),
      );
      if (activeSftpIdRef.current === activeId && currentPathRef.current === targetDir) {
        await loadDirectory(activeId, targetDir);
      }
    } catch (err) {
      if (!mountedRef.current) {
        return;
      }
      if (isSolariusError(err) && err.kind === 'transfer_cancelled') {
        setTransfers((prev) =>
          prev.map((item) =>
            item.transferId === transferId ? { ...item, status: 'cancelled' } : item,
          ),
        );
        return;
      }
      const message = formatIpcError(err);
      setTransfers((prev) =>
        prev.map((item) =>
          item.transferId === transferId
            ? { ...item, status: 'error', errorMessage: message }
            : item,
        ),
      );
      handleSftpError(err, 'operation');
    }
  }

  async function handleDownload(entry: RemoteFileEntry) {
    const activeId = activeSftpIdRef.current;
    if (!activeId || entry.is_dir) {
      return;
    }

    let localPath: string | null;
    try {
      localPath = await save({ defaultPath: entry.name });
    } catch (err) {
      if (mountedRef.current) {
        setToastError(formatIpcError(err));
      }
      return;
    }
    if (!localPath || !mountedRef.current || activeSftpIdRef.current !== activeId) {
      return;
    }

    const transferId = generateId();

    setTransfers((prev) => [
      {
        transferId,
        direction: 'download',
        fileName: entry.name,
        remotePath: entry.path,
        bytesTransferred: 0,
        totalBytes: entry.size,
        status: 'transferring',
      },
      ...prev,
    ]);

    try {
      await ipc.sftpDownload(
        activeId,
        entry.path,
        localPath,
        (progress) => updateTransferProgress(transferId, progress),
        transferId,
      );
      if (!mountedRef.current) {
        return;
      }
      setTransfers((prev) =>
        prev.map((item) =>
          item.transferId === transferId && item.status !== 'cancelled'
            ? { ...item, status: 'completed' }
            : item,
        ),
      );
    } catch (err) {
      if (!mountedRef.current) {
        return;
      }
      if (isSolariusError(err) && err.kind === 'transfer_cancelled') {
        setTransfers((prev) =>
          prev.map((item) =>
            item.transferId === transferId ? { ...item, status: 'cancelled' } : item,
          ),
        );
        return;
      }
      const message = formatIpcError(err);
      setTransfers((prev) =>
        prev.map((item) =>
          item.transferId === transferId
            ? { ...item, status: 'error', errorMessage: message }
            : item,
        ),
      );
      handleSftpError(err, 'operation');
    }
  }

  async function handleCancelTransfer(transferId: string) {
    try {
      const cancelled = await ipc.sftpCancelTransfer(transferId);
      if (!mountedRef.current || !cancelled) {
        return;
      }
      setTransfers((prev) =>
        prev.map((item) =>
          item.transferId === transferId && item.status === 'transferring'
            ? { ...item, status: 'cancelled' }
            : item,
        ),
      );
    } catch (err) {
      if (mountedRef.current) {
        handleSftpError(err, 'operation');
      }
    }
  }

  async function handleCreateFolder(name: string) {
    const activeId = activeSftpIdRef.current;
    if (!activeId) {
      return;
    }
    const targetPath = joinRemotePath(currentPathRef.current, name);
    try {
      await ipc.sftpMkdir(activeId, targetPath);
      setActionModal(null);
      await loadDirectory(activeId, currentPathRef.current);
    } catch (err) {
      setActionModal(null);
      handleSftpError(err, 'operation');
    }
  }

  async function handleRename(entry: RemoteFileEntry, newName: string) {
    const activeId = activeSftpIdRef.current;
    if (!activeId) {
      return;
    }
    const newPath = joinRemotePath(parentRemoteDir(entry.path), newName);
    try {
      await ipc.sftpRename(activeId, entry.path, newPath);
      setActionModal(null);
      await loadDirectory(activeId, currentPathRef.current);
    } catch (err) {
      setActionModal(null);
      handleSftpError(err, 'operation');
    }
  }

  async function handleChmod(entry: RemoteFileEntry, mode: number) {
    const activeId = activeSftpIdRef.current;
    if (!activeId) {
      return;
    }
    try {
      await ipc.sftpChmod(activeId, entry.path, mode);
      setActionModal(null);
      await loadDirectory(activeId, currentPathRef.current);
    } catch (err) {
      setActionModal(null);
      handleSftpError(err, 'operation');
    }
  }

  async function handleDelete(entry: RemoteFileEntry) {
    const activeId = activeSftpIdRef.current;
    if (!activeId) {
      return;
    }
    try {
      await ipc.sftpDelete(activeId, entry.path);
      setActionModal(null);
      await loadDirectory(activeId, currentPathRef.current);
    } catch (err) {
      setActionModal(null);
      handleSftpError(err, 'operation');
    }
  }

  function toggleSort(field: SortField) {
    if (sortField === field) {
      setSortDirection((prev) => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortField(field);
      setSortDirection('asc');
    }
  }

  const sortedEntries = useMemo(() => {
    const copy = entries.filter((entry) => isValidRemoteEntryName(entry.name));
    const factor = sortDirection === 'asc' ? 1 : -1;
    copy.sort((a, b) => {
      if (dirsFirst && a.is_dir !== b.is_dir) {
        return a.is_dir ? -1 : 1;
      }
      let cmp = 0;
      switch (sortField) {
        case 'name':
          cmp = a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
          if (cmp === 0) {
            cmp = a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
          }
          break;
        case 'size':
          cmp = a.size - b.size;
          break;
        case 'permissions':
          cmp =
            (a.permissions !== null ? a.permissions & 0o7777 : -1) -
            (b.permissions !== null ? b.permissions & 0o7777 : -1);
          break;
        case 'modified_unix':
          cmp = (a.modified_unix ?? -1) - (b.modified_unix ?? -1);
          break;
      }
      return cmp * factor;
    });
    return copy;
  }, [entries, dirsFirst, sortField, sortDirection]);

  const breadcrumbs = useMemo(() => buildBreadcrumbs(currentPath), [currentPath]);

  function renderSortIcon(field: SortField) {
    if (sortField !== field) {
      return <ArrowUpDown className="h-3 w-3 opacity-50" aria-hidden="true" />;
    }
    return sortDirection === 'asc' ? (
      <ArrowUp className="h-3 w-3 text-[var(--accent)]" aria-hidden="true" />
    ) : (
      <ArrowDown className="h-3 w-3 text-[var(--accent)]" aria-hidden="true" />
    );
  }

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* Top toolbar */}
      <header className="border-b border-[var(--border-color)] bg-[var(--bg-secondary)] px-6 py-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-xl font-semibold tracking-tight">{t('sftp.title')}</h1>
            <p className="mt-0.5 text-xs text-[var(--text-secondary)]">{t('sftp.subtitle')}</p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor={hostSelectId} className="sr-only">
              {t('sftp.hostLabel')}
            </label>
            <select
              id={hostSelectId}
              aria-label={t('sftp.hostLabel')}
              value={effectiveHostId}
              onChange={(e) => handleHostChange(e.target.value)}
              disabled={hosts.length === 0}
              className="rounded-lg border border-[var(--border-color)] bg-[var(--bg-primary)] px-3 py-1.5 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
            >
              {hosts.length === 0 ? (
                <option value="">{t('sftp.noHosts')}</option>
              ) : (
                hosts.map((host) => (
                  <option key={host.id} value={host.id}>
                    {host.label} ({host.username}@{host.hostname}:{host.port})
                  </option>
                ))
              )}
            </select>

            {sftpId ? (
              <button
                type="button"
                onClick={() => void closeActiveSession()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-1.5 text-xs font-medium text-red-400 hover:bg-red-500/20 cursor-pointer"
              >
                <Unplug className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t('sftp.disconnect')}</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void handleConnect()}
                disabled={!effectiveHostId || connecting}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-[var(--accent-hover)] cursor-pointer disabled:opacity-50"
              >
                <Plug className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{connecting ? t('sftp.connecting') : t('sftp.connect')}</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => sftpId && void loadDirectory(sftpId, currentPath)}
              disabled={!sftpId || loadingDir}
              aria-label={t('sftp.refresh')}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-color)] bg-[var(--bg-tertiary)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer disabled:opacity-50"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${loadingDir ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              <span>{t('sftp.refresh')}</span>
            </button>
          </div>
        </div>

        {sftpId && (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-color)] pt-3">
            {/* Breadcrumb bar */}
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              <button
                type="button"
                onClick={() => void loadDirectory(sftpId, parentRemoteDir(currentPath))}
                disabled={currentPath === '/' || loadingDir}
                aria-label={t('sftp.upDirectory')}
                className="rounded-lg border border-[var(--border-color)] bg-[var(--bg-tertiary)] p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer disabled:opacity-40"
              >
                <CornerLeftUp className="h-3.5 w-3.5" aria-hidden="true" />
              </button>

              <nav
                aria-label={t('sftp.breadcrumbLabel')}
                className="flex min-w-0 flex-1 flex-wrap items-center gap-0.5 rounded-lg border border-[var(--border-color)] bg-[var(--bg-primary)] px-2.5 py-1 text-xs"
              >
                {breadcrumbs.map((crumb, index) => (
                  <span key={crumb.path} className="inline-flex items-center gap-0.5">
                    {index > 0 && (
                      <ChevronRight
                        className="h-3 w-3 shrink-0 text-[var(--text-secondary)]"
                        aria-hidden="true"
                      />
                    )}
                    <button
                      type="button"
                      onClick={() => void loadDirectory(sftpId, crumb.path)}
                      disabled={loadingDir}
                      className={`rounded px-1.5 py-0.5 font-mono transition-colors cursor-pointer ${
                        crumb.path === currentPath
                          ? 'bg-[var(--accent-muted)] font-semibold text-[var(--accent)]'
                          : 'text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
                      }`}
                    >
                      {crumb.label}
                    </button>
                  </span>
                ))}
              </nav>
            </div>

            {/* File action toolbar */}
            <div className="flex items-center gap-2">
              <label className="inline-flex items-center gap-1.5 text-xs text-[var(--text-secondary)] cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={dirsFirst}
                  onChange={(e) => setDirsFirst(e.target.checked)}
                  className="rounded border-[var(--border-color)] accent-[var(--accent)]"
                />
                <span>{t('sftp.table.dirsFirst')}</span>
              </label>

              <button
                type="button"
                onClick={() => setActionModal({ type: 'mkdir' })}
                disabled={loadingDir}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-color)] bg-[var(--bg-tertiary)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer disabled:opacity-50"
              >
                <FolderPlus className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t('sftp.actions.newFolder')}</span>
              </button>

              <button
                type="button"
                onClick={() => void handleUpload()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[var(--accent-hover)] cursor-pointer"
              >
                <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t('sftp.actions.upload')}</span>
              </button>
            </div>
          </div>
        )}
      </header>

      {/* Error / Permission Denied Toast */}
      {toastError && (
        <div
          role="alert"
          className="mx-6 mt-4 flex items-center justify-between gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-400"
        >
          <span>{toastError}</span>
          <button
            type="button"
            onClick={() => setToastError(null)}
            aria-label={t('common.close')}
            className="rounded p-0.5 hover:bg-red-500/20 cursor-pointer"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex-1 overflow-y-auto px-6 py-4">
        {!sftpId ? (
          <div className="flex h-full flex-col items-center justify-center rounded-xl border border-dashed border-[var(--border-color)] p-8 text-center">
            <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-xl bg-[var(--accent-muted)] text-[var(--accent)]">
              <FolderSync className="h-6 w-6" aria-hidden="true" />
            </div>
            <p className="text-sm font-medium text-[var(--text-primary)]">
              {t('sftp.disconnectedState')}
            </p>
            <p className="mt-1 text-xs text-[var(--text-secondary)]">
              {t('sftp.disconnectedHint')}
            </p>
          </div>
        ) : sortedEntries.length === 0 ? (
          <div className="flex h-48 flex-col items-center justify-center rounded-xl border border-dashed border-[var(--border-color)] p-8 text-center">
            <p className="text-sm text-[var(--text-secondary)]">{t('sftp.table.emptyDir')}</p>
          </div>
        ) : (
          <div className="overflow-x-auto rounded-xl border border-[var(--border-color)] bg-[var(--bg-secondary)]">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-[var(--border-color)] bg-[var(--bg-tertiary)] text-[var(--text-secondary)]">
                  <th
                    scope="col"
                    aria-sort={
                      sortField === 'name'
                        ? sortDirection === 'asc'
                          ? 'ascending'
                          : 'descending'
                        : 'none'
                    }
                    className="px-4 py-2.5 font-medium"
                  >
                    <button
                      type="button"
                      onClick={() => toggleSort('name')}
                      className="inline-flex items-center gap-1 hover:text-[var(--text-primary)] cursor-pointer"
                    >
                      <span>{t('sftp.table.name')}</span>
                      {renderSortIcon('name')}
                    </button>
                  </th>
                  <th
                    scope="col"
                    aria-sort={
                      sortField === 'size'
                        ? sortDirection === 'asc'
                          ? 'ascending'
                          : 'descending'
                        : 'none'
                    }
                    className="px-4 py-2.5 font-medium"
                  >
                    <button
                      type="button"
                      onClick={() => toggleSort('size')}
                      className="inline-flex items-center gap-1 hover:text-[var(--text-primary)] cursor-pointer"
                    >
                      <span>{t('sftp.table.size')}</span>
                      {renderSortIcon('size')}
                    </button>
                  </th>
                  <th
                    scope="col"
                    aria-sort={
                      sortField === 'permissions'
                        ? sortDirection === 'asc'
                          ? 'ascending'
                          : 'descending'
                        : 'none'
                    }
                    className="px-4 py-2.5 font-medium"
                  >
                    <button
                      type="button"
                      onClick={() => toggleSort('permissions')}
                      className="inline-flex items-center gap-1 hover:text-[var(--text-primary)] cursor-pointer"
                    >
                      <span>{t('sftp.table.permissions')}</span>
                      {renderSortIcon('permissions')}
                    </button>
                  </th>
                  <th
                    scope="col"
                    aria-sort={
                      sortField === 'modified_unix'
                        ? sortDirection === 'asc'
                          ? 'ascending'
                          : 'descending'
                        : 'none'
                    }
                    className="px-4 py-2.5 font-medium"
                  >
                    <button
                      type="button"
                      onClick={() => toggleSort('modified_unix')}
                      className="inline-flex items-center gap-1 hover:text-[var(--text-primary)] cursor-pointer"
                    >
                      <span>{t('sftp.table.modified')}</span>
                      {renderSortIcon('modified_unix')}
                    </button>
                  </th>
                  <th scope="col" className="px-4 py-2.5 text-right font-medium">
                    {t('sftp.table.actions')}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-color)]">
                {sortedEntries.map((entry) => (
                  <tr
                    key={entry.path}
                    onDoubleClick={(e) => {
                      if (
                        entry.is_dir &&
                        !(e.target as HTMLElement).closest('button')
                      ) {
                        void loadDirectory(sftpId, entry.path);
                      }
                    }}
                    className="hover:bg-[var(--bg-hover)]/60 transition-colors"
                  >
                    <td className="px-4 py-2.5">
                      <div className="flex items-center gap-2 min-w-0">
                        {entry.is_dir ? (
                          <Folder
                            className="h-4 w-4 shrink-0 text-[var(--accent)]"
                            aria-hidden="true"
                          />
                        ) : entry.is_symlink ? (
                          <Link2
                            className="h-4 w-4 shrink-0 text-amber-400"
                            aria-hidden="true"
                          />
                        ) : (
                          <FileIcon
                            className="h-4 w-4 shrink-0 text-[var(--text-secondary)]"
                            aria-hidden="true"
                          />
                        )}

                        {entry.is_dir ? (
                          <button
                            type="button"
                            onClick={() => void loadDirectory(sftpId, entry.path)}
                            className="truncate font-medium text-[var(--text-primary)] hover:text-[var(--accent)] hover:underline cursor-pointer"
                          >
                            {entry.name}
                          </button>
                        ) : (
                          <span className="truncate font-medium text-[var(--text-primary)]">
                            {entry.name}
                          </span>
                        )}

                        {entry.is_symlink && (
                          <span className="shrink-0 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-400">
                            {t('sftp.table.symlinkBadge')}
                          </span>
                        )}
                      </div>
                    </td>

                    <td className="px-4 py-2.5 font-mono text-[var(--text-secondary)]">
                      {entry.is_dir ? '—' : formatBytes(entry.size)}
                    </td>

                    <td className="px-4 py-2.5 font-mono text-[var(--text-secondary)]">
                      {entry.permissions !== null
                        ? `${formatSymbolicPermissions(entry.permissions)} (${formatOctalMode(entry.permissions)})`
                        : '—'}
                    </td>

                    <td className="px-4 py-2.5 text-[var(--text-secondary)]">
                      {formatModifiedTimestamp(entry.modified_unix)}
                    </td>

                    <td className="px-4 py-2.5">
                      <div className="flex items-center justify-end gap-1">
                        {!entry.is_dir && (
                          <button
                            type="button"
                            onClick={() => void handleDownload(entry)}
                            aria-label={`${t('sftp.actions.download')} ${entry.name}`}
                            title={t('sftp.actions.download')}
                            className="rounded-lg p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                          >
                            <Download className="h-3.5 w-3.5" aria-hidden="true" />
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => setActionModal({ type: 'rename', entry })}
                          aria-label={`${t('sftp.actions.rename')} ${entry.name}`}
                          title={t('sftp.actions.rename')}
                          className="rounded-lg p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                        >
                          <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          onClick={() => setActionModal({ type: 'chmod', entry })}
                          aria-label={`${t('sftp.actions.chmod')} ${entry.name}`}
                          title={t('sftp.actions.chmod')}
                          className="rounded-lg p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                        >
                          <Shield className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          onClick={() => setActionModal({ type: 'delete', entry })}
                          aria-label={`${t('sftp.actions.delete')} ${entry.name}`}
                          title={t('sftp.actions.delete')}
                          className="rounded-lg p-1.5 text-[var(--text-secondary)] hover:bg-red-500/15 hover:text-red-400 cursor-pointer"
                        >
                          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <TransferBar
        transfers={transfers}
        onCancel={(id) => void handleCancelTransfer(id)}
        onDismiss={(id) =>
          setTransfers((prev) => prev.filter((item) => item.transferId !== id))
        }
        onClearCompleted={() =>
          setTransfers((prev) => prev.filter((item) => item.status === 'transferring'))
        }
      />

      <FileActionModals
        modal={actionModal}
        onClose={() => setActionModal(null)}
        onCreateFolder={handleCreateFolder}
        onRename={handleRename}
        onChmod={handleChmod}
        onDelete={handleDelete}
      />

      {hostKeyModal && (
        <HostKeyModal
          state={hostKeyModal}
          onAccept={() => resolveHostKeyPrompt(true)}
          onReject={() => resolveHostKeyPrompt(false)}
          onClose={() => {
            if (hostKeyModal.mode === 'prompt') {
              resolveHostKeyPrompt(false);
            } else {
              setHostKeyModal(null);
            }
          }}
        />
      )}
    </div>
  );
}

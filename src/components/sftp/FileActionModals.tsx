import { type FormEvent, useId, useState } from 'react';
import { FolderPlus, Pencil, Shield, Trash2, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { RemoteFileEntry } from '../../lib/ipc';
import {
  formatOctalMode,
  formatSymbolicPermissions,
  parseOctalMode,
} from './sftpUtils';

export type FileActionModalState =
  | { type: 'mkdir' }
  | { type: 'rename'; entry: RemoteFileEntry }
  | { type: 'chmod'; entry: RemoteFileEntry }
  | { type: 'delete'; entry: RemoteFileEntry };

export interface FileActionModalsProps {
  modal: FileActionModalState | null;
  onClose: () => void;
  onCreateFolder: (name: string) => Promise<void>;
  onRename: (entry: RemoteFileEntry, newName: string) => Promise<void>;
  onChmod: (entry: RemoteFileEntry, mode: number) => Promise<void>;
  onDelete: (entry: RemoteFileEntry) => Promise<void>;
}

interface ModalFrameProps {
  titleId: string;
  title: string;
  icon: React.ReactNode;
  onClose: () => void;
  children: React.ReactNode;
}

function ModalFrame({ titleId, title, icon, onClose, children }: ModalFrameProps) {
  const { t } = useTranslation();
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          onClose();
        }
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
    >
      <div className="w-full max-w-md rounded-xl border border-[var(--border-color)] bg-[var(--bg-secondary)] p-6 shadow-2xl">
        <div className="mb-4 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            {icon}
            <h2 id={titleId} className="text-base font-semibold text-[var(--text-primary)]">
              {title}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('common.close')}
            className="rounded-lg p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

type EntryNameValidationErrorKey =
  | 'sftp.modals.errors.nameRequired'
  | 'sftp.modals.errors.nameInvalidSlash'
  | 'sftp.modals.errors.nameInvalidDot';

function validateRemoteEntryName(
  rawName: string,
): { valid: true; trimmed: string } | { valid: false; errorKey: EntryNameValidationErrorKey } {
  const trimmed = rawName.trim();
  if (!trimmed) {
    return { valid: false, errorKey: 'sftp.modals.errors.nameRequired' };
  }
  if (trimmed.includes('/')) {
    return { valid: false, errorKey: 'sftp.modals.errors.nameInvalidSlash' };
  }
  if (trimmed === '.' || trimmed === '..') {
    return { valid: false, errorKey: 'sftp.modals.errors.nameInvalidDot' };
  }
  return { valid: true, trimmed };
}

function NewFolderModal({
  onClose,
  onConfirm,
}: {
  onClose: () => void;
  onConfirm: (name: string) => Promise<void>;
}) {
  const { t } = useTranslation();
  const titleId = useId();
  const inputId = useId();
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    const result = validateRemoteEntryName(name);
    if (!result.valid) {
      setError(t(result.errorKey));
      return;
    }
    setSubmitting(true);
    try {
      await onConfirm(result.trimmed);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <ModalFrame
      titleId={titleId}
      title={t('sftp.modals.newFolderTitle')}
      icon={<FolderPlus className="h-4 w-4 text-[var(--accent)]" aria-hidden="true" />}
      onClose={onClose}
    >
      <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
        <div>
          <label htmlFor={inputId} className="mb-1.5 block text-xs font-medium text-[var(--text-secondary)]">
            {t('sftp.modals.folderNameLabel')}
          </label>
          <input
            id={inputId}
            type="text"
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t('sftp.modals.folderNamePlaceholder')}
            className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-primary)] px-3 py-2 text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
          />
        </div>

        {error && (
          <p className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-400">
            {error}
          </p>
        )}

        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="rounded-lg border border-[var(--border-color)] bg-[var(--bg-tertiary)] px-4 py-2 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer disabled:opacity-50"
          >
            {t('common.cancel')}
          </button>
          <button
            type="submit"
            disabled={submitting}
            className="rounded-lg bg-[var(--accent)] px-4 py-2 text-xs font-semibold text-white hover:bg-[var(--accent-hover)] cursor-pointer disabled:opacity-50"
          >
            {t('sftp.modals.createFolder')}
          </button>
        </div>
      </form>
    </ModalFrame>
  );
}

function RenameModal({
  entry,
  onClose,
  onConfirm,
}: {
  entry: RemoteFileEntry;
  onClose: () => void;
  onConfirm: (entry: RemoteFileEntry, newName: string) => Promise<void>;
}) {
  const { t } = useTranslation();
  const titleId = useId();
  const inputId = useId();
  const [name, setName] = useState(entry.name);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    const result = validateRemoteEntryName(name);
    if (!result.valid) {
      setError(t(result.errorKey));
      return;
    }
    if (result.trimmed === entry.name) {
      onClose();
      return;
    }
    setSubmitting(true);
    try {
      await onConfirm(entry, result.trimmed);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <ModalFrame
      titleId={titleId}
      title={t('sftp.modals.renameTitle')}
      icon={<Pencil className="h-4 w-4 text-[var(--accent)]" aria-hidden="true" />}
      onClose={onClose}
    >
      <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
        <div>
          <label htmlFor={inputId} className="mb-1.5 block text-xs font-medium text-[var(--text-secondary)]">
            {t('sftp.modals.newNameLabel')}
          </label>
          <input
            id={inputId}
            type="text"
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-primary)] px-3 py-2 text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
          />
        </div>

        {error && (
          <p className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-400">
            {error}
          </p>
        )}

        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="rounded-lg border border-[var(--border-color)] bg-[var(--bg-tertiary)] px-4 py-2 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer disabled:opacity-50"
          >
            {t('common.cancel')}
          </button>
          <button
            type="submit"
            disabled={submitting}
            className="rounded-lg bg-[var(--accent)] px-4 py-2 text-xs font-semibold text-white hover:bg-[var(--accent-hover)] cursor-pointer disabled:opacity-50"
          >
            {t('sftp.modals.renameSubmit')}
          </button>
        </div>
      </form>
    </ModalFrame>
  );
}

function ChmodModal({
  entry,
  onClose,
  onConfirm,
}: {
  entry: RemoteFileEntry;
  onClose: () => void;
  onConfirm: (entry: RemoteFileEntry, mode: number) => Promise<void>;
}) {
  const { t } = useTranslation();
  const titleId = useId();
  const inputId = useId();
  const initialMode = entry.permissions !== null ? formatOctalMode(entry.permissions) : '0644';
  const [modeInput, setModeInput] = useState(initialMode);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const parsedPreview = parseOctalMode(modeInput);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    const parsed = parseOctalMode(modeInput);
    if (parsed === null) {
      setError(t('sftp.modals.errors.modeInvalid'));
      return;
    }
    setSubmitting(true);
    try {
      await onConfirm(entry, parsed);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <ModalFrame
      titleId={titleId}
      title={t('sftp.modals.chmodTitle')}
      icon={<Shield className="h-4 w-4 text-[var(--accent)]" aria-hidden="true" />}
      onClose={onClose}
    >
      <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
        <p className="truncate font-mono text-xs text-[var(--text-secondary)]" title={entry.path}>
          {entry.path}
        </p>

        <div>
          <label htmlFor={inputId} className="mb-1.5 block text-xs font-medium text-[var(--text-secondary)]">
            {t('sftp.modals.modeLabel')}
          </label>
          <input
            id={inputId}
            type="text"
            autoFocus
            inputMode="numeric"
            value={modeInput}
            onChange={(e) => setModeInput(e.target.value)}
            placeholder="0755"
            className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-primary)] px-3 py-2 font-mono text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
          />
          <p className="mt-1 text-[11px] text-[var(--text-secondary)]">{t('sftp.modals.modeHint')}</p>
        </div>

        {parsedPreview !== null && (
          <div className="flex items-center justify-between rounded-lg border border-[var(--border-color)] bg-[var(--bg-tertiary)] px-3 py-2 text-xs">
            <span className="text-[var(--text-secondary)]">{t('sftp.modals.modePreview')}</span>
            <span className="font-mono text-[var(--text-primary)]">
              {formatSymbolicPermissions(parsedPreview)} ({formatOctalMode(parsedPreview)})
            </span>
          </div>
        )}

        {error && (
          <p className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-400">
            {error}
          </p>
        )}

        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="rounded-lg border border-[var(--border-color)] bg-[var(--bg-tertiary)] px-4 py-2 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer disabled:opacity-50"
          >
            {t('common.cancel')}
          </button>
          <button
            type="submit"
            disabled={submitting}
            className="rounded-lg bg-[var(--accent)] px-4 py-2 text-xs font-semibold text-white hover:bg-[var(--accent-hover)] cursor-pointer disabled:opacity-50"
          >
            {t('sftp.modals.chmodSubmit')}
          </button>
        </div>
      </form>
    </ModalFrame>
  );
}

function DeleteConfirmModal({
  entry,
  onClose,
  onConfirm,
}: {
  entry: RemoteFileEntry;
  onClose: () => void;
  onConfirm: (entry: RemoteFileEntry) => Promise<void>;
}) {
  const { t } = useTranslation();
  const titleId = useId();
  const [submitting, setSubmitting] = useState(false);

  async function handleConfirm() {
    setSubmitting(true);
    try {
      await onConfirm(entry);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <ModalFrame
      titleId={titleId}
      title={t('sftp.modals.deleteTitle')}
      icon={<Trash2 className="h-4 w-4 text-red-400" aria-hidden="true" />}
      onClose={onClose}
    >
      <div className="space-y-4">
        <p className="text-sm text-[var(--text-primary)]">
          {t('sftp.modals.deleteConfirm', { name: entry.name })}
        </p>
        {entry.is_dir && (
          <p className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-300">
            {t('sftp.modals.deleteDirNote')}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="rounded-lg border border-[var(--border-color)] bg-[var(--bg-tertiary)] px-4 py-2 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer disabled:opacity-50"
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            onClick={() => void handleConfirm()}
            disabled={submitting}
            className="rounded-lg bg-red-600 px-4 py-2 text-xs font-semibold text-white hover:bg-red-500 cursor-pointer disabled:opacity-50"
          >
            {t('sftp.modals.deleteSubmit')}
          </button>
        </div>
      </div>
    </ModalFrame>
  );
}

/** Accessible modal dialogs for SFTP New Folder, Rename, Chmod, and Delete actions. */
export function FileActionModals({
  modal,
  onClose,
  onCreateFolder,
  onRename,
  onChmod,
  onDelete,
}: FileActionModalsProps) {
  if (!modal) {
    return null;
  }

  switch (modal.type) {
    case 'mkdir':
      return <NewFolderModal onClose={onClose} onConfirm={onCreateFolder} />;
    case 'rename':
      return <RenameModal key={modal.entry.path} entry={modal.entry} onClose={onClose} onConfirm={onRename} />;
    case 'chmod':
      return <ChmodModal key={modal.entry.path} entry={modal.entry} onClose={onClose} onConfirm={onChmod} />;
    case 'delete':
      return <DeleteConfirmModal key={modal.entry.path} entry={modal.entry} onClose={onClose} onConfirm={onDelete} />;
  }
}

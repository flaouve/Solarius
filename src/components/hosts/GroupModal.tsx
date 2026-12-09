import { type FormEvent, useId, useState } from 'react';
import { X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { formatIpcError, type HostGroup } from '../../lib/ipc';
import { generateId } from '../../lib/id';
import { useVaultStore } from '../../stores/vaultStore';

export interface GroupModalProps {
  group?: HostGroup | null;
  onClose: () => void;
}

/** Modal for creating or editing a host group with optional parent group. */
export function GroupModal({ group, onClose }: GroupModalProps) {
  const { t } = useTranslation();
  const groups = useVaultStore((state) => state.groups);
  const upsertGroup = useVaultStore((state) => state.upsertGroup);

  const [name, setName] = useState(group?.name ?? '');
  const [parentId, setParentId] = useState<string>(group?.parent_id ?? '');
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const nameId = useId();
  const parentSelectId = useId();
  const isEditing = Boolean(group);

  const excludedIds = new Set<string>();
  if (group) {
    const queue = [group.id];
    while (queue.length > 0) {
      const currentId = queue.shift()!;
      if (excludedIds.has(currentId)) {
        continue;
      }
      excludedIds.add(currentId);
      for (const candidate of groups) {
        if (candidate.parent_id === currentId && !excludedIds.has(candidate.id)) {
          queue.push(candidate.id);
        }
      }
    }
  }

  const availableParents = groups.filter((g) => !excludedIds.has(g.id));

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setErrorMessage(null);

    const trimmedName = name.trim();
    if (trimmedName.length === 0) {
      setErrorMessage(t('hosts.groupFields.nameRequired'));
      return;
    }

    setSubmitting(true);
    try {
      await upsertGroup({
        id: group?.id ?? generateId(),
        name: trimmedName,
        parent_id: parentId.length > 0 ? parentId : null,
      });
      onClose();
    } catch (err) {
      setErrorMessage(formatIpcError(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="group-modal-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
    >
      <div className="w-full max-w-md rounded-xl border border-[var(--border-color)] bg-[var(--bg-secondary)] p-6 shadow-2xl">
        <div className="mb-4 flex items-center justify-between">
          <h2 id="group-modal-title" className="text-lg font-semibold tracking-tight">
            {isEditing ? t('hosts.editGroup') : t('hosts.newGroup')}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('common.close')}
            className="rounded-lg p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4" noValidate>
          <div>
            <label htmlFor={nameId} className="block text-xs font-medium mb-1.5 opacity-90">
              {t('hosts.groupFields.name')}
            </label>
            <input
              id={nameId}
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t('hosts.groupFields.namePlaceholder')}
              disabled={submitting}
              className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-primary)] px-3 py-2 text-sm focus:border-[var(--accent)] focus:outline-none"
            />
          </div>

          <div>
            <label htmlFor={parentSelectId} className="block text-xs font-medium mb-1.5 opacity-90">
              {t('hosts.groupFields.parentGroup')}
            </label>
            <select
              id={parentSelectId}
              value={parentId}
              onChange={(e) => setParentId(e.target.value)}
              disabled={submitting}
              className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-primary)] px-3 py-2 text-sm focus:border-[var(--accent)] focus:outline-none"
            >
              <option value="">{t('hosts.groupFields.noParent')}</option>
              {availableParents.map((candidate) => (
                <option key={candidate.id} value={candidate.id}>
                  {candidate.name}
                </option>
              ))}
            </select>
          </div>

          {errorMessage && (
            <div
              role="alert"
              className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-400"
            >
              {errorMessage}
            </div>
          )}

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              disabled={submitting}
              className="rounded-lg border border-[var(--border-color)] px-4 py-2 text-sm font-medium hover:bg-[var(--bg-hover)] cursor-pointer"
            >
              {t('common.cancel')}
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="rounded-lg bg-[var(--accent)] px-4 py-2 text-sm font-semibold text-white hover:bg-[var(--accent-hover)] disabled:opacity-50 cursor-pointer"
            >
              {submitting ? t('common.saving') : t('common.save')}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

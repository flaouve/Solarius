import { type FormEvent, useId, useState } from 'react';
import { X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { formatIpcError, type HostAuthEntry, type HostSummary } from '../../lib/ipc';
import { generateId } from '../../lib/id';
import { useVaultStore } from '../../stores/vaultStore';

export interface HostModalProps {
  host?: HostSummary | null;
  defaultGroupId?: string | null;
  onClose: () => void;
}

type AuthType = HostAuthEntry['type'];

/** Modal for creating or editing an SSH host configuration. */
export function HostModal({ host, defaultGroupId = null, onClose }: HostModalProps) {
  const { t } = useTranslation();
  const groups = useVaultStore((state) => state.groups);
  const keys = useVaultStore((state) => state.keys);
  const upsertHost = useVaultStore((state) => state.upsertHost);

  const [label, setLabel] = useState(host?.label ?? '');
  const [hostname, setHostname] = useState(host?.hostname ?? '');
  const [port, setPort] = useState(String(host?.port ?? 22));
  const [username, setUsername] = useState(host?.username ?? '');
  const [groupId, setGroupId] = useState(host?.group_id ?? defaultGroupId ?? '');
  const [authType, setAuthType] = useState<AuthType>(host?.auth.type ?? 'none');
  const [password, setPassword] = useState('');
  const [keyId, setKeyId] = useState(host?.auth.type === 'key' ? host.auth.key_id : (keys[0]?.id ?? ''));
  const [tagsText, setTagsText] = useState(host?.tags.join(', ') ?? '');
  const [notes, setNotes] = useState(host?.notes ?? '');
  const [metricsUrl, setMetricsUrl] = useState(host?.metrics_url ?? '');
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const labelId = useId();
  const hostnameId = useId();
  const portId = useId();
  const usernameId = useId();
  const groupSelectId = useId();
  const authTypeId = useId();
  const passwordId = useId();
  const keySelectId = useId();
  const tagsId = useId();
  const notesId = useId();
  const metricsUrlId = useId();

  const isEditing = Boolean(host);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setErrorMessage(null);

    const trimmedLabel = label.trim();
    const trimmedHostname = hostname.trim();
    const trimmedUsername = username.trim();
    const parsedPort = Number.parseInt(port, 10);

    if (!trimmedLabel) {
      setErrorMessage(t('hosts.errors.labelRequired'));
      return;
    }
    if (!trimmedHostname) {
      setErrorMessage(t('hosts.errors.hostnameRequired'));
      return;
    }
    if (!trimmedUsername) {
      setErrorMessage(t('hosts.errors.usernameRequired'));
      return;
    }
    if (!Number.isFinite(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      setErrorMessage(t('hosts.errors.portInvalid'));
      return;
    }
    if (authType === 'password' && password.length === 0) {
      setErrorMessage(t('hosts.errors.passwordRequired'));
      return;
    }
    if (authType === 'key' && !keyId) {
      setErrorMessage(t('hosts.errors.keyRequired'));
      return;
    }

    let auth: HostAuthEntry;
    if (authType === 'password') {
      auth = { type: 'password', password };
    } else if (authType === 'key') {
      auth = { type: 'key', key_id: keyId };
    } else {
      auth = { type: 'none' };
    }

    const tags = tagsText
      .split(',')
      .map((tag) => tag.trim())
      .filter((tag) => tag.length > 0);

    setSubmitting(true);
    try {
      await upsertHost({
        id: host?.id ?? generateId(),
        group_id: groupId.length > 0 ? groupId : null,
        label: trimmedLabel,
        hostname: trimmedHostname,
        port: parsedPort,
        username: trimmedUsername,
        auth,
        notes: notes.trim(),
        tags,
        metrics_url: metricsUrl.trim().length > 0 ? metricsUrl.trim() : null,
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
      aria-labelledby="host-modal-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 overflow-y-auto"
    >
      <div className="w-full max-w-lg rounded-xl border border-[var(--border-color)] bg-[var(--bg-secondary)] p-6 shadow-2xl my-auto">
        <div className="mb-4 flex items-center justify-between">
          <h2 id="host-modal-title" className="text-lg font-semibold tracking-tight">
            {isEditing ? t('hosts.editHost') : t('hosts.newHost')}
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

        <form onSubmit={handleSubmit} className="space-y-3.5" noValidate>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label htmlFor={labelId} className="block text-xs font-medium mb-1 opacity-90">
                {t('hosts.fields.label')}
              </label>
              <input
                id={labelId}
                type="text"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder={t('hosts.fields.labelPlaceholder')}
                disabled={submitting}
                className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-primary)] px-3 py-2 text-sm focus:border-[var(--accent)] focus:outline-none"
              />
            </div>

            <div>
              <label htmlFor={groupSelectId} className="block text-xs font-medium mb-1 opacity-90">
                {t('hosts.fields.group')}
              </label>
              <select
                id={groupSelectId}
                value={groupId}
                onChange={(e) => setGroupId(e.target.value)}
                disabled={submitting}
                className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-primary)] px-3 py-2 text-sm focus:border-[var(--accent)] focus:outline-none"
              >
                <option value="">{t('hosts.ungrouped')}</option>
                {groups.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
            <div className="sm:col-span-3">
              <label htmlFor={hostnameId} className="block text-xs font-medium mb-1 opacity-90">
                {t('hosts.fields.hostname')}
              </label>
              <input
                id={hostnameId}
                type="text"
                value={hostname}
                onChange={(e) => setHostname(e.target.value)}
                placeholder={t('hosts.fields.hostnamePlaceholder')}
                disabled={submitting}
                className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-primary)] px-3 py-2 text-sm font-mono focus:border-[var(--accent)] focus:outline-none"
              />
            </div>

            <div>
              <label htmlFor={portId} className="block text-xs font-medium mb-1 opacity-90">
                {t('hosts.fields.port')}
              </label>
              <input
                id={portId}
                type="number"
                min={1}
                max={65535}
                value={port}
                onChange={(e) => setPort(e.target.value)}
                disabled={submitting}
                className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-primary)] px-3 py-2 text-sm font-mono focus:border-[var(--accent)] focus:outline-none"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label htmlFor={usernameId} className="block text-xs font-medium mb-1 opacity-90">
                {t('hosts.fields.username')}
              </label>
              <input
                id={usernameId}
                type="text"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder={t('hosts.fields.usernamePlaceholder')}
                disabled={submitting}
                className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-primary)] px-3 py-2 text-sm focus:border-[var(--accent)] focus:outline-none"
              />
            </div>

            <div>
              <label htmlFor={authTypeId} className="block text-xs font-medium mb-1 opacity-90">
                {t('hosts.fields.authType')}
              </label>
              <select
                id={authTypeId}
                value={authType}
                onChange={(e) => setAuthType(e.target.value as AuthType)}
                disabled={submitting}
                className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-primary)] px-3 py-2 text-sm focus:border-[var(--accent)] focus:outline-none"
              >
                <option value="password">{t('hosts.authTypes.password')}</option>
                <option value="key">{t('hosts.authTypes.key')}</option>
                <option value="none">{t('hosts.authTypes.none')}</option>
              </select>
            </div>
          </div>

          {authType === 'password' && (
            <div>
              <label htmlFor={passwordId} className="block text-xs font-medium mb-1 opacity-90">
                {t('hosts.fields.password')}
              </label>
              <input
                id={passwordId}
                type="password"
                autoComplete="new-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={
                  isEditing
                    ? t('hosts.fields.passwordUpdatePlaceholder')
                    : t('hosts.fields.passwordPlaceholder')
                }
                disabled={submitting}
                className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-primary)] px-3 py-2 text-sm focus:border-[var(--accent)] focus:outline-none"
              />
            </div>
          )}

          {authType === 'key' && (
            <div>
              <label htmlFor={keySelectId} className="block text-xs font-medium mb-1 opacity-90">
                {t('hosts.fields.key')}
              </label>
              <select
                id={keySelectId}
                value={keyId}
                onChange={(e) => setKeyId(e.target.value)}
                disabled={submitting}
                className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-primary)] px-3 py-2 text-sm focus:border-[var(--accent)] focus:outline-none"
              >
                {keys.length === 0 ? (
                  <option value="">{t('hosts.fields.noKeysAvailable')}</option>
                ) : (
                  <>
                    <option value="">{t('hosts.fields.selectKey')}</option>
                    {keys.map((k) => (
                      <option key={k.id} value={k.id}>
                        {k.label}
                      </option>
                    ))}
                  </>
                )}
              </select>
            </div>
          )}

          <div>
            <label htmlFor={tagsId} className="block text-xs font-medium mb-1 opacity-90">
              {t('hosts.fields.tags')}
            </label>
            <input
              id={tagsId}
              type="text"
              value={tagsText}
              onChange={(e) => setTagsText(e.target.value)}
              placeholder={t('hosts.fields.tagsPlaceholder')}
              disabled={submitting}
              className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-primary)] px-3 py-2 text-sm focus:border-[var(--accent)] focus:outline-none"
            />
          </div>

          <div>
            <label htmlFor={metricsUrlId} className="block text-xs font-medium mb-1 opacity-90">
              {t('hosts.fields.metricsUrl')}
            </label>
            <input
              id={metricsUrlId}
              type="text"
              value={metricsUrl}
              onChange={(e) => setMetricsUrl(e.target.value)}
              placeholder={t('hosts.fields.metricsUrlPlaceholder')}
              disabled={submitting}
              className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-primary)] px-3 py-2 text-sm focus:border-[var(--accent)] focus:outline-none"
            />
          </div>

          <div>
            <label htmlFor={notesId} className="block text-xs font-medium mb-1 opacity-90">
              {t('hosts.fields.notes')}
            </label>
            <textarea
              id={notesId}
              rows={2}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder={t('hosts.fields.notesPlaceholder')}
              disabled={submitting}
              className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-primary)] px-3 py-2 text-sm focus:border-[var(--accent)] focus:outline-none"
            />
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

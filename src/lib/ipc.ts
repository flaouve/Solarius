import { Channel, invoke } from '@tauri-apps/api/core';

export type SolariusErrorKind =
  | 'invalid_config'
  | 'io'
  | 'internal'
  | 'vault_locked'
  | 'vault_already_exists'
  | 'vault_not_found'
  | 'vault_format'
  | 'crypto'
  | 'invalid_credentials'
  | 'security_key_required'
  | 'security_key_failed'
  | 'host_key_mismatch'
  | 'ssh_auth_failed'
  | 'ssh_protocol'
  | 'session_not_found'
  | 'invalid_input'
  | 'sftp_permission_denied'
  | 'sftp_error'
  | 'transfer_cancelled';

export interface SolariusError {
  kind: SolariusErrorKind;
  message: string;
}

export function isSolariusError(err: unknown): err is SolariusError {
  return (
    typeof err === 'object' &&
    err !== null &&
    'kind' in err &&
    'message' in err &&
    typeof (err as SolariusError).kind === 'string' &&
    typeof (err as SolariusError).message === 'string'
  );
}

export function formatIpcError(err: unknown): string {
  if (isSolariusError(err)) {
    return err.message;
  }
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}

export interface AppInfo {
  name: string;
  version: string;
  vault_path: string;
}

export interface Fido2KeyInfo {
  id: string;
  label: string;
}

export interface VaultStatus {
  exists: boolean;
  unlocked: boolean;
  fido2_enabled: boolean;
  fido2_keys: Fido2KeyInfo[];
}

export type HostAuthSummary =
  | { type: 'password'; has_password: boolean }
  | { type: 'key'; key_id: string }
  | { type: 'none' };

export interface HostSummary {
  id: string;
  group_id: string | null;
  label: string;
  hostname: string;
  port: number;
  username: string;
  auth: HostAuthSummary;
  notes: string;
  tags: string[];
  metrics_url?: string | null;
}

export type HostAuthEntry =
  | { type: 'password'; password: string }
  | { type: 'key'; key_id: string }
  | { type: 'none' };

export interface HostEntry {
  id: string;
  group_id: string | null;
  label: string;
  hostname: string;
  port: number;
  username: string;
  auth: HostAuthEntry;
  notes: string;
  tags: string[];
  metrics_url?: string | null;
}

export type MetricsSource = 'local' | 'ssh_proc' | 'node_exporter' | 'windows_exporter';

export interface SystemMetrics {
  available: boolean;
  source: MetricsSource;
  cpu_percent: number;
  cpu_cores: number;
  ram_used_bytes: number;
  ram_total_bytes: number;
  swap_used_bytes: number;
  swap_total_bytes: number;
  disk_used_bytes: number;
  disk_total_bytes: number;
  reason: string | null;
}

export interface HostGroup {
  id: string;
  name: string;
  parent_id: string | null;
}

export type SshKeyKindSummary =
  | { type: 'private_key'; has_passphrase: boolean }
  | {
      type: 'fido2_sk';
      key_handle_b64: string;
      public_key_openssh: string;
      rp_id: string;
      application: string;
    }
  | { type: 'agent' };

export interface SshKeySummary {
  id: string;
  label: string;
  kind: SshKeyKindSummary;
  created_at_utc: string;
}

export type SshKeyKindEntry =
  | { type: 'private_key'; pem_or_openssh: string; passphrase: string | null }
  | {
      type: 'fido2_sk';
      key_handle_b64: string;
      public_key_openssh: string;
      rp_id: string;
      application: string;
    }
  | { type: 'agent' };

export interface SshKeyEntry {
  id: string;
  label: string;
  kind: SshKeyKindEntry;
  created_at_utc: string;
}

export type ImportMode = 'replace' | 'merge';

export interface ImportReport {
  added_hosts: number;
  renamed_hosts: number;
  added_keys: number;
  added_groups: number;
}

export interface HostKeyPromptData {
  request_id: string;
  host: string;
  port: number;
  key_type: string;
  fingerprint_sha256: string;
}

export type TerminalConnectionState =
  | { state: 'connecting' }
  | { state: 'connected' }
  | { state: 'disconnected'; reason: string };

export type TerminalEvent =
  | { event: 'data'; data: number[] }
  | { event: 'host_key_prompt'; data: HostKeyPromptData }
  | { event: 'state_changed'; data: TerminalConnectionState };

export interface RemoteFileEntry {
  name: string;
  path: string;
  is_dir: boolean;
  is_symlink: boolean;
  size: number;
  permissions: number | null;
  modified_unix: number | null;
}

export type TransferDirection = 'upload' | 'download';

export interface TransferProgress {
  transfer_id: string;
  direction: TransferDirection;
  bytes_transferred: number;
  total_bytes: number | null;
  done: boolean;
}

export interface SolariusIpc {
  appInfo(): Promise<AppInfo>;
  vaultStatus(): Promise<VaultStatus>;
  vaultCreate(password: string): Promise<void>;
  vaultUnlock(password: string): Promise<void>;
  vaultUnlockRecovery(recoveryKey: string): Promise<void>;
  vaultLock(): Promise<void>;
  vaultEnrollFido2(label: string): Promise<string>;
  vaultListHosts(): Promise<HostSummary[]>;
  vaultUpsertHost(host: HostEntry): Promise<HostSummary>;
  vaultDeleteHost(id: string): Promise<void>;
  vaultListGroups(): Promise<HostGroup[]>;
  vaultUpsertGroup(group: HostGroup): Promise<HostGroup>;
  vaultDeleteGroup(id: string): Promise<void>;
  vaultListKeys(): Promise<SshKeySummary[]>;
  vaultUpsertKey(key: SshKeyEntry): Promise<SshKeySummary>;
  vaultDeleteKey(id: string): Promise<void>;
  vaultExport(destPath: string): Promise<void>;
  vaultImport(sourcePath: string, sourcePassword: string, mode: ImportMode): Promise<ImportReport>;
  vaultImportInitial(
    sourcePath: string,
    password: string,
    recoveryKey?: string,
  ): Promise<VaultStatus>;
  sshConnect(
    hostId: string,
    cols: number,
    rows: number,
    onEvent: (event: TerminalEvent) => void,
  ): Promise<string>;
  sshSendInput(sessionId: string, data: number[]): Promise<void>;
  sshResize(sessionId: string, cols: number, rows: number): Promise<void>;
  sshDisconnect(sessionId: string): Promise<void>;
  metricsPollLocal(): Promise<SystemMetrics>;
  metricsPollSsh(sessionId: string, metricsUrl?: string | null): Promise<SystemMetrics>;
  sshAcceptHostKey(requestId: string, accept: boolean): Promise<void>;
  sftpOpen(hostId: string, onHostKeyPrompt?: (prompt: HostKeyPromptData) => void): Promise<string>;
  sftpListDir(sftpId: string, path: string): Promise<RemoteFileEntry[]>;
  sftpMkdir(sftpId: string, path: string): Promise<void>;
  sftpRename(sftpId: string, oldPath: string, newPath: string): Promise<void>;
  sftpDelete(sftpId: string, path: string): Promise<void>;
  sftpChmod(sftpId: string, path: string, mode: number): Promise<void>;
  sftpUpload(
    sftpId: string,
    localPath: string,
    remotePath: string,
    onProgress: (progress: TransferProgress) => void,
    transferId?: string,
  ): Promise<string>;
  sftpDownload(
    sftpId: string,
    remotePath: string,
    localPath: string,
    onProgress: (progress: TransferProgress) => void,
    transferId?: string,
  ): Promise<string>;
  sftpCancelTransfer(transferId: string): Promise<boolean>;
  sftpClose(sftpId: string): Promise<void>;
  localPtySpawn(
    cols: number,
    rows: number,
    onEvent: (event: TerminalEvent) => void,
  ): Promise<string>;
  localPtySendInput(sessionId: string, data: number[]): Promise<void>;
  localPtyResize(sessionId: string, cols: number, rows: number): Promise<void>;
  localPtyClose(sessionId: string): Promise<void>;
}

const tauriIpc: SolariusIpc = {
  appInfo: () => invoke<AppInfo>('app_info'),
  vaultStatus: () => invoke<VaultStatus>('vault_status'),
  vaultCreate: (password) => invoke<void>('vault_create', { password }),
  vaultUnlock: (password) => invoke<void>('vault_unlock', { password }),
  vaultUnlockRecovery: (recoveryKey) => invoke<void>('vault_unlock_recovery', { recoveryKey }),
  vaultLock: () => invoke<void>('vault_lock'),
  vaultEnrollFido2: (label) => invoke<string>('vault_enroll_fido2', { label }),
  vaultListHosts: () => invoke<HostSummary[]>('vault_list_hosts'),
  vaultUpsertHost: (host) => invoke<HostSummary>('vault_upsert_host', { host }),
  vaultDeleteHost: (id) => invoke<void>('vault_delete_host', { id }),
  vaultListGroups: () => invoke<HostGroup[]>('vault_list_groups'),
  vaultUpsertGroup: (group) => invoke<HostGroup>('vault_upsert_group', { group }),
  vaultDeleteGroup: (id) => invoke<void>('vault_delete_group', { id }),
  vaultListKeys: () => invoke<SshKeySummary[]>('vault_list_keys'),
  vaultUpsertKey: (key) => invoke<SshKeySummary>('vault_upsert_key', { key }),
  vaultDeleteKey: (id) => invoke<void>('vault_delete_key', { id }),
  vaultExport: (destPath) => invoke<void>('vault_export', { destPath }),
  vaultImport: (sourcePath, sourcePassword, mode) =>
    invoke<ImportReport>('vault_import', { sourcePath, sourcePassword, mode }),
  vaultImportInitial: (sourcePath, password, recoveryKey) =>
    invoke<VaultStatus>('vault_import_initial', {
      sourcePath,
      password,
      recoveryKey: recoveryKey ?? null,
    }),
  sshConnect: (hostId, cols, rows, onEvent) => {
    const channel = new Channel<TerminalEvent>();
    channel.onmessage = onEvent;
    return invoke<string>('ssh_connect', { hostId, cols, rows, onEvent: channel });
  },
  sshSendInput: (sessionId, data) => invoke<void>('ssh_send_input', { sessionId, data }),
  sshResize: (sessionId, cols, rows) => invoke<void>('ssh_resize', { sessionId, cols, rows }),
  sshDisconnect: (sessionId) => invoke<void>('ssh_disconnect', { sessionId }),
  metricsPollLocal: () => invoke<SystemMetrics>('metrics_poll_local'),
  metricsPollSsh: (sessionId, metricsUrl) =>
    invoke<SystemMetrics>('metrics_poll_ssh', { sessionId, metricsUrl: metricsUrl ?? null }),
  sshAcceptHostKey: (requestId, accept) =>
    invoke<void>('ssh_accept_host_key', { requestId, accept }),
  sftpOpen: (hostId, onHostKeyPrompt) => {
    const channel = new Channel<HostKeyPromptData>();
    channel.onmessage = (prompt) => onHostKeyPrompt?.(prompt);
    return invoke<string>('sftp_open', { hostId, onHostKeyPrompt: channel });
  },
  sftpListDir: (sftpId, path) => invoke<RemoteFileEntry[]>('sftp_list_dir', { sftpId, path }),
  sftpMkdir: (sftpId, path) => invoke<void>('sftp_mkdir', { sftpId, path }),
  sftpRename: (sftpId, oldPath, newPath) =>
    invoke<void>('sftp_rename', { sftpId, oldPath, newPath }),
  sftpDelete: (sftpId, path) => invoke<void>('sftp_delete', { sftpId, path }),
  sftpChmod: (sftpId, path, mode) => invoke<void>('sftp_chmod', { sftpId, path, mode }),
  sftpUpload: (sftpId, localPath, remotePath, onProgress, transferId) => {
    const channel = new Channel<TransferProgress>();
    channel.onmessage = onProgress;
    return invoke<string>('sftp_upload', {
      sftpId,
      localPath,
      remotePath,
      transferId: transferId ?? null,
      onProgress: channel,
    });
  },
  sftpDownload: (sftpId, remotePath, localPath, onProgress, transferId) => {
    const channel = new Channel<TransferProgress>();
    channel.onmessage = onProgress;
    return invoke<string>('sftp_download', {
      sftpId,
      remotePath,
      localPath,
      transferId: transferId ?? null,
      onProgress: channel,
    });
  },
  sftpCancelTransfer: (transferId) => invoke<boolean>('sftp_cancel_transfer', { transferId }),
  sftpClose: (sftpId) => invoke<void>('sftp_close', { sftpId }),
  localPtySpawn: (cols, rows, onEvent) => {
    const channel = new Channel<TerminalEvent>();
    channel.onmessage = onEvent;
    return invoke<string>('local_pty_spawn', { cols, rows, onEvent: channel });
  },
  localPtySendInput: (sessionId, data) =>
    invoke<void>('local_pty_send_input', { sessionId, data }),
  localPtyResize: (sessionId, cols, rows) =>
    invoke<void>('local_pty_resize', { sessionId, cols, rows }),
  localPtyClose: (sessionId) => invoke<void>('local_pty_close', { sessionId }),
};

export let ipc: SolariusIpc = tauriIpc;

export function setIpcClient(client: SolariusIpc): void {
  ipc = client;
}

export function resetIpcClient(): void {
  ipc = tauriIpc;
}

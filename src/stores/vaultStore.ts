import { create } from 'zustand';
import {
  formatIpcError,
  HostEntry,
  HostGroup,
  HostSummary,
  ImportMode,
  ImportReport,
  ipc,
  SshKeyEntry,
  SshKeySummary,
  VaultStatus,
} from '../lib/ipc';

export interface VaultState {
  status: VaultStatus | null;
  hosts: HostSummary[];
  groups: HostGroup[];
  keys: SshKeySummary[];
  loading: boolean;
  error: string | null;
  clearError: () => void;
  refreshStatus: () => Promise<VaultStatus>;
  loadVaultData: () => Promise<void>;
  createVault: (password: string) => Promise<void>;
  importInitialVault: (
    sourcePath: string,
    password: string,
    recoveryKey?: string,
  ) => Promise<VaultStatus>;
  unlockVault: (password: string) => Promise<void>;
  unlockWithRecovery: (recoveryKey: string) => Promise<void>;
  lockVault: () => Promise<void>;
  enrollFido2: (label: string) => Promise<string>;
  upsertHost: (host: HostEntry) => Promise<HostSummary>;
  deleteHost: (id: string) => Promise<void>;
  upsertGroup: (group: HostGroup) => Promise<HostGroup>;
  deleteGroup: (id: string) => Promise<void>;
  upsertKey: (key: SshKeyEntry) => Promise<SshKeySummary>;
  deleteKey: (id: string) => Promise<void>;
  exportVault: (destPath: string) => Promise<void>;
  importVault: (sourcePath: string, sourcePassword: string, mode: ImportMode) => Promise<ImportReport>;
}

function upsertById<T extends { id: string }>(items: T[], item: T): T[] {
  const index = items.findIndex((existing) => existing.id === item.id);
  if (index === -1) {
    return [...items, item];
  }
  const next = items.slice();
  next[index] = item;
  return next;
}

export const useVaultStore = create<VaultState>((set, get) => ({
  status: null,
  hosts: [],
  groups: [],
  keys: [],
  loading: false,
  error: null,

  clearError: () => set({ error: null }),

  refreshStatus: async () => {
    set({ loading: true, error: null });
    try {
      const status = await ipc.vaultStatus();
      set({ status });
      return status;
    } catch (err) {
      set({ error: formatIpcError(err) });
      throw err;
    } finally {
      set({ loading: false });
    }
  },

  loadVaultData: async () => {
    set({ loading: true, error: null });
    try {
      const [hosts, groups, keys] = await Promise.all([
        ipc.vaultListHosts(),
        ipc.vaultListGroups(),
        ipc.vaultListKeys(),
      ]);
      set({ hosts, groups, keys });
    } catch (err) {
      set({ error: formatIpcError(err) });
      throw err;
    } finally {
      set({ loading: false });
    }
  },

  createVault: async (password) => {
    set({ loading: true, error: null });
    try {
      await ipc.vaultCreate(password);
      const status = await ipc.vaultStatus();
      set({ status });
      await get().loadVaultData();
    } catch (err) {
      set({ error: formatIpcError(err) });
      throw err;
    } finally {
      set({ loading: false });
    }
  },

  importInitialVault: async (sourcePath, password, recoveryKey) => {
    set({ loading: true, error: null });
    try {
      const status = await ipc.vaultImportInitial(sourcePath, password, recoveryKey);
      set({ status });
      await get().loadVaultData();
      return status;
    } catch (err) {
      set({ error: formatIpcError(err) });
      throw err;
    } finally {
      set({ loading: false });
    }
  },

  unlockVault: async (password) => {
    set({ loading: true, error: null });
    try {
      await ipc.vaultUnlock(password);
      const status = await ipc.vaultStatus();
      set({ status });
      await get().loadVaultData();
    } catch (err) {
      set({ error: formatIpcError(err) });
      throw err;
    } finally {
      set({ loading: false });
    }
  },

  unlockWithRecovery: async (recoveryKey) => {
    set({ loading: true, error: null });
    try {
      await ipc.vaultUnlockRecovery(recoveryKey);
      const status = await ipc.vaultStatus();
      set({ status });
      await get().loadVaultData();
    } catch (err) {
      set({ error: formatIpcError(err) });
      throw err;
    } finally {
      set({ loading: false });
    }
  },

  lockVault: async () => {
    set({ loading: true, error: null });
    try {
      await ipc.vaultLock();
      const status = await ipc.vaultStatus();
      set({ status, hosts: [], groups: [], keys: [] });
    } catch (err) {
      set({ error: formatIpcError(err) });
      throw err;
    } finally {
      set({ loading: false });
    }
  },

  enrollFido2: async (label) => {
    set({ loading: true, error: null });
    try {
      const recoveryKey = await ipc.vaultEnrollFido2(label);
      const status = await ipc.vaultStatus();
      set({ status });
      return recoveryKey;
    } catch (err) {
      set({ error: formatIpcError(err) });
      throw err;
    } finally {
      set({ loading: false });
    }
  },

  upsertHost: async (host) => {
    set({ error: null });
    try {
      const saved = await ipc.vaultUpsertHost(host);
      set((state) => ({ hosts: upsertById(state.hosts, saved) }));
      return saved;
    } catch (err) {
      set({ error: formatIpcError(err) });
      throw err;
    }
  },

  deleteHost: async (id) => {
    set({ error: null });
    try {
      await ipc.vaultDeleteHost(id);
      set((state) => ({ hosts: state.hosts.filter((h) => h.id !== id) }));
    } catch (err) {
      set({ error: formatIpcError(err) });
      throw err;
    }
  },

  upsertGroup: async (group) => {
    set({ error: null });
    try {
      const saved = await ipc.vaultUpsertGroup(group);
      set((state) => ({ groups: upsertById(state.groups, saved) }));
      return saved;
    } catch (err) {
      set({ error: formatIpcError(err) });
      throw err;
    }
  },

  deleteGroup: async (id) => {
    set({ error: null });
    try {
      await ipc.vaultDeleteGroup(id);
      set((state) => ({
        groups: state.groups.filter((g) => g.id !== id),
        hosts: state.hosts.map((h) => (h.group_id === id ? { ...h, group_id: null } : h)),
      }));
    } catch (err) {
      set({ error: formatIpcError(err) });
      throw err;
    }
  },

  upsertKey: async (key) => {
    set({ error: null });
    try {
      const saved = await ipc.vaultUpsertKey(key);
      set((state) => ({ keys: upsertById(state.keys, saved) }));
      return saved;
    } catch (err) {
      set({ error: formatIpcError(err) });
      throw err;
    }
  },

  deleteKey: async (id) => {
    set({ error: null });
    try {
      await ipc.vaultDeleteKey(id);
      set((state) => ({ keys: state.keys.filter((k) => k.id !== id) }));
    } catch (err) {
      set({ error: formatIpcError(err) });
      throw err;
    }
  },

  exportVault: async (destPath) => {
    set({ error: null });
    try {
      await ipc.vaultExport(destPath);
    } catch (err) {
      set({ error: formatIpcError(err) });
      throw err;
    }
  },

  importVault: async (sourcePath, sourcePassword, mode) => {
    set({ loading: true, error: null });
    try {
      const report = await ipc.vaultImport(sourcePath, sourcePassword, mode);
      await get().loadVaultData();
      return report;
    } catch (err) {
      set({ error: formatIpcError(err) });
      throw err;
    } finally {
      set({ loading: false });
    }
  },
}));

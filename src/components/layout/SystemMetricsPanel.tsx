import { useEffect, useRef, useState } from 'react';
import { Activity, ChevronDown, ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { ipc, type SystemMetrics } from '../../lib/ipc';
import { useSettingsStore } from '../../stores/settingsStore';
import { useVaultStore } from '../../stores/vaultStore';
import { useWorkspaceStore, type SplitLeaf, type SplitNode } from '../../stores/workspaceStore';

type Level = 'red' | 'amber' | 'accent';

const LEVEL_CLASS: Record<Level, string> = {
  red: 'bg-red-500',
  amber: 'bg-amber-500',
  accent: 'bg-[var(--accent)]',
};

/** >=90% red, 70-89% amber, otherwise accent. */
export function metricLevel(percent: number): Level {
  if (percent >= 90) {
    return 'red';
  }
  if (percent >= 70) {
    return 'amber';
  }
  return 'accent';
}

function pct(used: number, total: number): number {
  if (!(total > 0)) {
    return 0;
  }
  return Math.min(100, Math.max(0, Math.round((used / total) * 100)));
}

function formatBytes(bytes: number): string {
  const gib = bytes / 1024 ** 3;
  if (gib >= 1) {
    return `${gib.toFixed(1)}G`;
  }
  return `${Math.round(bytes / 1024 ** 2)}M`;
}

type PollTarget =
  | { kind: 'local'; key: string }
  | { kind: 'ssh'; key: string; sessionId: string; metricsUrl: string | null };

function findLeaf(node: SplitNode, paneId: string): SplitLeaf | null {
  if (node.type === 'leaf') {
    return node.paneId === paneId ? node : null;
  }
  return findLeaf(node.first, paneId) ?? findLeaf(node.second, paneId);
}

/** Resolves a stable string describing what to poll (empty when nothing should be polled). */
function useTargetKey(): string {
  const leaf = useWorkspaceStore((state) => {
    const tab = state.tabs.find((candidate) => candidate.tabId === state.activeTabId);
    return tab ? findLeaf(tab.root, tab.activePaneId) : null;
  });
  const metricsUrl = useVaultStore((state) =>
    leaf?.hostId ? (state.hosts.find((h) => h.id === leaf.hostId)?.metrics_url ?? '') : '',
  );
  const unlocked = useVaultStore((state) => state.status?.unlocked !== false);

  if (!leaf || leaf.status !== 'connected' || !unlocked) {
    return '';
  }
  if (leaf.paneKind === 'local') {
    return 'local';
  }
  if (!leaf.sessionId) {
    return '';
  }
  return JSON.stringify(['ssh', leaf.sessionId, metricsUrl ?? '']);
}

function parseTarget(key: string): PollTarget | null {
  if (!key) {
    return null;
  }
  if (key === 'local') {
    return { kind: 'local', key };
  }
  const [, sessionId, url] = JSON.parse(key) as [string, string, string];
  return { kind: 'ssh', key, sessionId, metricsUrl: url.length > 0 ? url : null };
}

function Bar({ id, label, percent, detail }: { id: string; label: string; percent: number; detail?: string }) {
  const level = metricLevel(percent);
  return (
    <div className="flex items-center gap-1.5 text-[10px] leading-4" data-testid={`metric-${id}`}>
      <span className="w-7 shrink-0 text-[var(--text-secondary)]">{label}</span>
      <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-[var(--bg-primary)]">
        <div
          data-testid={`metric-${id}-bar`}
          data-level={level}
          className={`h-full rounded-full ${LEVEL_CLASS[level]}`}
          style={{ width: `${percent}%` }}
        />
      </div>
      <span className="shrink-0 text-right text-[var(--text-primary)]">
        {percent}%{detail ? <span className="ml-1 text-[var(--text-secondary)]">{detail}</span> : null}
      </span>
    </div>
  );
}

/** Compact live CPU/RAM/swap/disk panel for the active connected pane. */
export function SystemMetricsPanel() {
  const { t } = useTranslation();
  const enabled = useSettingsStore((state) => state.metricsEnabled);
  const collapsed = useSettingsStore((state) => state.metricsCollapsed);
  const intervalMs = useSettingsStore((state) => state.metricsIntervalMs);
  const setCollapsed = useSettingsStore((state) => state.setMetricsCollapsed);
  const targetKey = useTargetKey();

  const [result, setResult] = useState<{ key: string; metrics: SystemMetrics | null } | null>(null);
  const inFlight = useRef(false);

  const pollKey = enabled && !collapsed ? targetKey : '';

  useEffect(() => {
    const target = parseTarget(pollKey);
    if (!target) {
      return undefined;
    }
    let cancelled = false;
    inFlight.current = false;

    const poll = async () => {
      if (cancelled || inFlight.current) {
        return;
      }
      inFlight.current = true;
      let next: SystemMetrics | null = null;
      try {
        next =
          target.kind === 'local'
            ? await ipc.metricsPollLocal()
            : await ipc.metricsPollSsh(target.sessionId, target.metricsUrl);
      } catch {
        next = null;
      }
      inFlight.current = false;
      if (!cancelled) {
        setResult({ key: target.key, metrics: next });
      }
    };

    void poll();
    const timer = setInterval(() => void poll(), intervalMs);
    return () => {
      cancelled = true;
      inFlight.current = false;
      clearInterval(timer);
    };
  }, [pollKey, intervalMs]);

  if (!enabled || !targetKey) {
    return null;
  }

  const current = result && result.key === targetKey ? result.metrics : undefined;
  const ok = current && current.available ? current : null;
  const showUnavailable = !collapsed && current !== undefined && !ok;

  return (
    <div
      className="shrink-0 border-t border-[var(--border-color)] px-2 py-1.5"
      data-testid="system-metrics-panel"
    >
      <button
        type="button"
        onClick={() => setCollapsed(!collapsed)}
        aria-expanded={!collapsed}
        className="flex w-full cursor-pointer items-center gap-1 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
      >
        {collapsed ? (
          <ChevronRight className="h-3 w-3" aria-hidden="true" />
        ) : (
          <ChevronDown className="h-3 w-3" aria-hidden="true" />
        )}
        <Activity className="h-3 w-3" aria-hidden="true" />
        <span>{t('metrics.title')}</span>
        {ok && (
          <span className="ml-auto" data-testid="metrics-cores">
            {t('metrics.cores', { count: ok.cpu_cores })}
          </span>
        )}
      </button>
      {!collapsed && (
        <div className="mt-1 space-y-0.5">
          {ok ? (
            <>
              <Bar id="cpu" label={t('metrics.cpu')} percent={Math.min(100, Math.max(0, Math.round(ok.cpu_percent)))} />
              <Bar
                id="ram"
                label={t('metrics.ram')}
                percent={pct(ok.ram_used_bytes, ok.ram_total_bytes)}
                detail={formatBytes(ok.ram_used_bytes)}
              />
              <Bar
                id="swap"
                label={t('metrics.swap')}
                percent={pct(ok.swap_used_bytes, ok.swap_total_bytes)}
                detail={formatBytes(ok.swap_used_bytes)}
              />
              <Bar
                id="disk"
                label={t('metrics.disk')}
                percent={pct(ok.disk_used_bytes, ok.disk_total_bytes)}
                detail={formatBytes(ok.disk_used_bytes)}
              />
            </>
          ) : showUnavailable ? (
            <p className="text-[10px] text-[var(--text-secondary)]" data-testid="metrics-unavailable">
              {t('metrics.unavailable')}
            </p>
          ) : (
            <p className="text-[10px] text-[var(--text-secondary)]">{t('metrics.loading')}</p>
          )}
        </div>
      )}
    </div>
  );
}

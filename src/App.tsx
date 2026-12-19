import { useCallback, useEffect, useState } from 'react';
import { Clock, GitCommitHorizontal, RefreshCw } from 'lucide-react';
import { APP_BUILD_INFO } from './buildInfo';
import { AuthGate } from './components/AuthGate';
import { LeaderHistoryView } from './components/LeaderHistoryView';
import { LeadersConfigModal } from './components/LeadersConfigModal';
import { LeadersDetailView } from './components/LeadersDetailView';
import { LogsView } from './components/LogsView';
import { OverviewView } from './components/OverviewView';
import { PerformanceCurvesView } from './components/PerformanceCurvesView';
import { WalletConfigModal } from './components/WalletConfigModal';
import type { AuthStatus, ConsoleStatus } from './types/console';

type ActiveTab = 'overview' | 'leaders' | 'curves' | 'history' | 'logs';

export default function App() {
  const [authStatus, setAuthStatus] = useState<AuthStatus | null>(null);
  const [token, setToken] = useState<string>('');
  const [status, setStatus] = useState<ConsoleStatus | null>(null);
  const [activeTab, setActiveTab] = useState<ActiveTab>('overview');
  const [walletModalOpen, setWalletModalOpen] = useState(false);
  const [leadersModalOpen, setLeadersModalOpen] = useState(false);
  const [confirmCloseOpen, setConfirmCloseOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [actionError, setActionError] = useState('');

  useEffect(() => {
    let active = true;
    fetch('/api/auth/status')
      .then((r) => r.json())
      .then((data: AuthStatus) => {
        if (active) setAuthStatus(data);
      })
      .catch(() => {
        if (active) setAuthStatus({ authConfigured: false, hasEnvPassword: false });
      });
    return () => {
      active = false;
    };
  }, []);

  const fetchStatus = useCallback(async () => {
    if (!token) return;
    try {
      const res = await fetch('/api/status', {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.status === 401) {
        setToken('');
        setStatus(null);
        return;
      }
      if (!res.ok) return;
      const data = (await res.json()) as ConsoleStatus;
      setStatus(data);
    } catch {
      // keep previous status on transient network blip
    }
  }, [token]);

  useEffect(() => {
    if (!token) return;
    void fetchStatus();
    const id = setInterval(() => {
      void fetchStatus();
    }, 3000);
    return () => clearInterval(id);
  }, [token, fetchStatus]);

  async function handleManualRefresh() {
    if (!token || refreshing) return;
    setRefreshing(true);
    setActionError('');
    try {
      const res = await fetch('/api/refresh', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = (await res.json()) as { status?: ConsoleStatus; error?: string };
      if (!res.ok) {
        setActionError(data.error ?? '刷新失败');
      } else if (data.status) {
        setStatus(data.status);
      }
    } catch {
      setActionError('刷新链上数据失败，请检查网络连接');
    } finally {
      setRefreshing(false);
    }
  }

  async function handleToggleLeader(address: string) {
    if (!token) return;
    setActionError('');
    const res = await fetch('/api/toggle_leader', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ address }),
    });
    const data = (await res.json()) as { status?: ConsoleStatus; error?: string };
    if (res.ok && data.status) setStatus(data.status);
    else if (data.error) setActionError(data.error);
  }

  async function handleToggleGlobalPause() {
    if (!token) return;
    setActionError('');
    const res = await fetch('/api/toggle_global_pause', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    const data = (await res.json()) as { status?: ConsoleStatus; error?: string };
    if (res.ok && data.status) setStatus(data.status);
    else if (data.error) setActionError(data.error);
  }

  async function handleConfirmEmergencyClose() {
    if (!token) return;
    setActionError('');
    setConfirmCloseOpen(false);
    const res = await fetch('/api/emergency_close_all', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    const data = (await res.json()) as { status?: ConsoleStatus; error?: string };
    if (res.ok && data.status) setStatus(data.status);
    else if (data.error) setActionError(data.error);
  }

  if (!authStatus) {
    return (
      <div className="min-h-screen bg-[#090d14] text-slate-300 flex items-center justify-center text-sm">
        正在连接服务端...
      </div>
    );
  }

  if (!token) {
    return (
      <AuthGate
        authStatus={authStatus}
        onAuthenticated={(newToken) => {
          setToken(newToken);
        }}
      />
    );
  }

  const navItems: { id: ActiveTab; label: string }[] = [
    { id: 'overview', label: '总览控制台' },
    { id: 'leaders', label: '大神实时仓位' },
    { id: 'curves', label: '大神全历史收益与合成曲线' },
    { id: 'history', label: '大神全历史操作日志' },
    { id: 'logs', label: '运行日志' },
  ];

  const leadersKey = status
    ? status.leaders
        .map((l) => `${l.address}:${l.name}:${(l.triWeight ?? l.weight).toFixed(4)}`)
        .join('|')
    : '';

  return (
    <div className="min-h-screen bg-[#090d14] text-slate-100 flex flex-col">
      {/* 3-Zone Top Bar */}
      <header className="border-b border-white/10 bg-[#0c111b]">
        <div className="max-w-[1320px] mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-3 md:gap-8">
          <a
            href="#overview"
            onClick={(e) => {
              e.preventDefault();
              setActiveTab('overview');
            }}
            className="text-sm sm:text-lg font-bold tracking-tight text-white whitespace-nowrap shrink-0"
          >
            Hyperliquid 自适应跟单台
          </a>

          <nav aria-label="主导航" className="hidden md:flex items-center gap-6 text-sm font-medium">
            {navItems.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveTab(item.id)}
                className={`py-1 transition-colors whitespace-nowrap shrink-0 border-b-2 ${
                  activeTab === item.id
                    ? 'text-white border-blue-500'
                    : 'text-slate-400 border-transparent hover:text-slate-100'
                }`}
              >
                {item.label}
              </button>
            ))}
          </nav>

          <div className="flex items-center gap-3 shrink-0">
            <button
              type="button"
              onClick={() => void handleManualRefresh()}
              disabled={refreshing}
              className="px-3 sm:px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-xs font-semibold text-white inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
              {refreshing ? '同步中...' : '刷新链上数据'}
            </button>
          </div>
        </div>

        {/* Mobile navigation row */}
        <nav
          aria-label="移动端导航"
          className="md:hidden border-t border-white/8 px-3 py-2 flex items-center gap-1.5 overflow-x-auto"
        >
          {navItems.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setActiveTab(item.id)}
              className={`px-2.5 py-2 rounded-md text-[11px] font-medium text-center whitespace-nowrap shrink-0 ${
                activeTab === item.id
                  ? 'bg-blue-600 text-white'
                  : 'text-slate-400 hover:text-slate-100 bg-white/5'
              }`}
            >
              {item.label}
            </button>
          ))}
        </nav>
      </header>

      {/* Prominent build identity: generated from Git at build time. */}
      <div
        className="border-b border-blue-400/25 bg-gradient-to-r from-blue-500/[0.12] via-sky-500/[0.07] to-transparent"
        data-testid="app-build-banner"
      >
        <div className="max-w-[1320px] w-full mx-auto px-4 sm:px-6 py-2.5 flex flex-wrap items-center justify-between gap-x-6 gap-y-2 text-xs">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <span
              className="inline-flex items-center gap-1.5 rounded-md border border-blue-400/35 bg-blue-500/15 px-2.5 py-1 font-mono font-bold text-blue-100"
              title={`完整提交：${APP_BUILD_INFO.commitFull}`}
              data-testid="app-version"
            >
              <GitCommitHorizontal className="w-3.5 h-3.5 text-blue-300" />
              版本 v{APP_BUILD_INFO.version} · {APP_BUILD_INFO.commitShort}
            </span>
            <span
              className="inline-flex items-center gap-1.5 font-mono text-slate-100"
              data-testid="app-last-modified"
            >
              <Clock className="w-3.5 h-3.5 text-sky-300" />
              最后修改：{APP_BUILD_INFO.lastModified}（北京时间）
            </span>
            <span
              className="inline-flex items-center gap-1.5 rounded-md border border-emerald-400/25 bg-emerald-500/10 px-2.5 py-1 font-mono font-semibold text-emerald-100"
              data-testid="app-last-restart"
            >
              <Clock className="w-3.5 h-3.5 text-emerald-300" />
              最后重启：{status ? `${status.lastRestartAt}（北京时间）` : '读取中...'}
            </span>
          </div>
          <span className="text-[11px] text-slate-400">
            版本信息由 Git 提交自动写入 · 发布时间均为北京时间
          </span>
        </div>
      </div>

      <main className="flex-1 max-w-[1320px] w-full min-w-0 mx-auto px-4 sm:px-6 py-6">
        {actionError && (
          <div
            role="alert"
            className="mb-4 px-4 py-3 rounded-lg bg-red-500/10 border border-red-500/30 text-xs text-red-300 flex items-center justify-between"
          >
            <span>{actionError}</span>
            <button
              type="button"
              onClick={() => setActionError('')}
              className="text-red-200 hover:underline ml-4 whitespace-nowrap"
            >
              关闭
            </button>
          </div>
        )}

        {!status ? (
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
            {[0, 1, 2, 3].map((i) => (
              <div
                key={i}
                className="h-28 bg-[#101622] border border-white/10 rounded-xl animate-pulse"
              />
            ))}
          </div>
        ) : activeTab === 'overview' ? (
          <OverviewView
            status={status}
            token={token}
            onOpenWalletModal={() => setWalletModalOpen(true)}
            onOpenLeadersModal={() => setLeadersModalOpen(true)}
            onToggleLeader={(addr) => void handleToggleLeader(addr)}
            onToggleGlobalPause={() => void handleToggleGlobalPause()}
            onEmergencyCloseAll={() => setConfirmCloseOpen(true)}
            onStatusUpdated={(next) => setStatus(next)}
            onOpenCurvesTab={() => setActiveTab('curves')}
          />
        ) : activeTab === 'leaders' ? (
          <LeadersDetailView
            leaders={status.leaders}
            onOpenLeadersModal={() => setLeadersModalOpen(true)}
          />
        ) : activeTab === 'curves' ? (
          <PerformanceCurvesView
            token={token}
            status={status}
            leadersKey={leadersKey}
            onOpenLeadersModal={() => setLeadersModalOpen(true)}
          />
        ) : activeTab === 'history' ? (
          <LeaderHistoryView
            token={token}
            leaders={status.leaders}
            leadersKey={leadersKey}
            onOpenLeadersModal={() => setLeadersModalOpen(true)}
          />
        ) : (
          <LogsView token={token} logs={status.logs} status={status} />
        )}
      </main>

      {status && (
        <>
          <WalletConfigModal
            open={walletModalOpen}
            status={status}
            token={token}
            onClose={() => setWalletModalOpen(false)}
            onUpdated={(next) => setStatus(next)}
          />
          <LeadersConfigModal
            open={leadersModalOpen}
            status={status}
            token={token}
            onClose={() => setLeadersModalOpen(false)}
            onUpdated={(next) => setStatus(next)}
          />
        </>
      )}

      {/* Custom In-App Emergency Close Confirmation Dialog (no window.confirm) */}
      {confirmCloseOpen && (
        <div
          className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="confirm-close-title"
        >
          <div className="w-full max-w-md bg-[#101622] border border-red-500/30 rounded-xl p-6 space-y-4">
            <h2 id="confirm-close-title" className="text-base font-semibold text-white">
              确认一键全平所有仓位？
            </h2>
            <p className="text-xs text-slate-300 leading-relaxed">
              {status?.dryRun
                ? '当前为 DRY_RUN 模拟演习模式，确认后仅清空本地模拟账本，不会发送真实链上订单。'
                : '当前为实盘交易模式！确认后将立即以市价滑点平掉当前主钱包在 Hyperliquid 上的所有持仓并清空本地账本。'}
            </p>
            <div className="flex items-center justify-end gap-3 pt-2">
              <button
                type="button"
                onClick={() => setConfirmCloseOpen(false)}
                className="px-4 py-2 rounded-lg bg-white/5 hover:bg-white/10 text-xs font-medium text-slate-200 whitespace-nowrap"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => void handleConfirmEmergencyClose()}
                className="px-4 py-2 rounded-lg bg-red-600 hover:bg-red-500 text-xs font-semibold text-white whitespace-nowrap"
              >
                确认执行全平
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

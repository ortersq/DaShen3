import { useCallback, useEffect, useState } from 'react';
import {
  Bell,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Download,
  ExternalLink,
  RefreshCw,
  Search,
  Send,
} from 'lucide-react';
import type { CopyAuditOutcome, CopyAuditRecord } from '../engine/auditLogger';
import { formatDailyReportText } from '../engine/dailyReport';
import type {
  ConsoleStatus,
  CopyAuditLogsResponse,
  DailyReportData,
  DailyReportsResponse,
  RawRuntimeLogsResponse,
} from '../types/console';
import { fmtSignedUsd, fmtUsd } from '../utils/format';
import { newestFirst } from '../utils/logs';

interface LogsViewProps {
  token: string;
  logs: string[];
  status: ConsoleStatus;
}

type LogsSubTab = 'audit' | 'raw' | 'daily';

const OUTCOME_LABEL: Record<CopyAuditOutcome, string> = {
  FILLED: '实盘成交',
  DRY_FILLED: '模拟成交',
  QUEUED_DUST: '蓄水池攒单',
  SKIPPED_PAUSED: '暂停/比例0跳过',
  SKIPPED_RISK: '风控拦截',
  SKIPPED_UNSUPPORTED: '币种/精度跳过',
  SKIPPED_FLAT: '已平核销',
  REJECTED: '下单被拒',
  ERROR: '执行异常',
};

const OUTCOME_TEXT_CLASS: Record<CopyAuditOutcome, string> = {
  FILLED: 'text-emerald-400',
  DRY_FILLED: 'text-sky-400',
  QUEUED_DUST: 'text-amber-300',
  SKIPPED_PAUSED: 'text-slate-400',
  SKIPPED_RISK: 'text-orange-400',
  SKIPPED_UNSUPPORTED: 'text-slate-400',
  SKIPPED_FLAT: 'text-slate-300',
  REJECTED: 'text-rose-400',
  ERROR: 'text-rose-400',
};

function fmtNum(v: number, maxDec = 6): string {
  if (!Number.isFinite(v)) return '0';
  return Number(v.toFixed(maxDec)).toString();
}

function fmtHoursDays(hours: number | null, days: number | null): string {
  if (hours === null || days === null) return '--';
  return `${hours.toFixed(1)} 小时 (${days.toFixed(2)} 天)`;
}

export function LogsView({ token, logs, status }: LogsViewProps) {
  const [subTab, setSubTab] = useState<LogsSubTab>('audit');

  // Structured Audit Ledger state
  const [auditData, setAuditData] = useState<CopyAuditLogsResponse | null>(null);
  const [auditLoading, setAuditLoading] = useState(true);
  const [auditError, setAuditError] = useState<string | null>(null);
  const [modeFilter, setModeFilter] = useState<'all' | 'LIVE' | 'DRY_RUN'>('all');
  const [leaderFilter, setLeaderFilter] = useState<string>('all');
  const [outcomeFilter, setOutcomeFilter] = useState<string>('all');
  const [daysFilter, setDaysFilter] = useState<number>(0);
  const [auditSearch, setAuditSearch] = useState<string>('');
  const [page, setPage] = useState<number>(1);
  const [pageSize] = useState<number>(50);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // Raw persistent text log state
  const [rawQuery, setRawQuery] = useState('');
  const [rawLimit, setRawLimit] = useState<number>(1000);
  const [rawData, setRawData] = useState<RawRuntimeLogsResponse | null>(null);
  const [rawLoading, setRawLoading] = useState(false);
  const [autoScrollTop, setAutoScrollTop] = useState(true);
  const [copiedReport, setCopiedReport] = useState(false);

  // Daily 09:00 AM Report & Open-Cycle Diagnostics state
  const [dailyData, setDailyData] = useState<DailyReportsResponse | null>(null);
  const [dailyLoading, setDailyLoading] = useState(false);
  const [dailyTriggering, setDailyTriggering] = useState(false);
  const [dailyError, setDailyError] = useState<string | null>(null);
  const [dailyNotice, setDailyNotice] = useState<string | null>(null);

  const fetchAuditLogs = useCallback(async () => {
    if (!token) return;
    setAuditLoading(true);
    setAuditError(null);
    try {
      const params = new URLSearchParams({
        days: String(daysFilter),
        mode: modeFilter,
        leader: leaderFilter,
        outcome: outcomeFilter,
        q: auditSearch.trim(),
        page: String(page),
        pageSize: String(pageSize),
      });
      const res = await fetch(`/api/audit_logs?${params.toString()}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) {
        const errJson = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(errJson.error ?? `请求失败 (${res.status})`);
      }
      const json = (await res.json()) as CopyAuditLogsResponse;
      setAuditData(json);
    } catch (e) {
      setAuditError(e instanceof Error ? e.message : '加载逐笔跟单对账日志失败');
    } finally {
      setAuditLoading(false);
    }
  }, [token, daysFilter, modeFilter, leaderFilter, outcomeFilter, auditSearch, page, pageSize]);

  const fetchRawLogs = useCallback(async () => {
    if (!token) return;
    setRawLoading(true);
    try {
      const params = new URLSearchParams({
        q: rawQuery.trim(),
        limit: String(rawLimit),
      });
      const res = await fetch(`/api/logs/raw?${params.toString()}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.ok) {
        const json = (await res.json()) as RawRuntimeLogsResponse;
        setRawData(json);
      }
    } catch {
      // keep fallback to status.logs
    } finally {
      setRawLoading(false);
    }
  }, [token, rawQuery, rawLimit]);

  const fetchDailyReports = useCallback(
    async (sync = true) => {
      if (!token) return;
      setDailyLoading(true);
      setDailyError(null);
      try {
        const res = await fetch(`/api/daily_reports?sync=${sync ? '1' : '0'}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!res.ok) {
          const errJson = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(errJson.error ?? `加载早报失败 (${res.status})`);
        }
        const json = (await res.json()) as DailyReportsResponse;
        setDailyData(json);
      } catch (e) {
        setDailyError(e instanceof Error ? e.message : '读取每日早报与开仓周期数据失败');
      } finally {
        setDailyLoading(false);
      }
    },
    [token]
  );

  async function handleTriggerDailyReport() {
    if (!token || dailyTriggering) return;
    setDailyTriggering(true);
    setDailyError(null);
    setDailyNotice(null);
    try {
      const res = await fetch('/api/daily_reports/trigger', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      const json = (await res.json().catch(() => ({}))) as DailyReportsResponse & {
        report?: DailyReportData;
      };
      if (!res.ok) {
        throw new Error(json.error ?? `生成早报失败 (${res.status})`);
      }
      setDailyData(json);
      setDailyNotice(
        json.report?.notifiedChannels?.message ??
          '已立即生成最新诊断早报并存档（若已配置 Telegram/Webhook 将同步推送）'
      );
    } catch (e) {
      setDailyError(e instanceof Error ? e.message : '生成每日早报失败');
    } finally {
      setDailyTriggering(false);
    }
  }

  useEffect(() => {
    if (subTab !== 'audit') return;
    const t = setTimeout(() => {
      void fetchAuditLogs();
    }, auditSearch.trim() ? 180 : 0);
    return () => clearTimeout(t);
  }, [subTab, fetchAuditLogs, auditSearch]);

  useEffect(() => {
    if (subTab !== 'audit' || !token) return;
    const timer = setInterval(() => {
      void fetchAuditLogs();
    }, 6000);
    return () => clearInterval(timer);
  }, [subTab, token, fetchAuditLogs]);

  useEffect(() => {
    if (subTab !== 'raw') return;
    const t = setTimeout(() => {
      void fetchRawLogs();
    }, rawQuery.trim() ? 180 : 0);
    return () => clearTimeout(t);
  }, [subTab, fetchRawLogs, rawQuery, logs.length]);

  useEffect(() => {
    if (subTab !== 'daily') return;
    void fetchDailyReports(true);
  }, [subTab, fetchDailyReports]);

  async function copyText(text: string, id: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      setTimeout(() => setCopiedId(null), 1800);
    } catch {
      // ignore clipboard errors
    }
  }

  async function handleExportAudit(format: 'csv' | 'jsonl') {
    if (!token) return;
    try {
      const params = new URLSearchParams({
        days: String(daysFilter),
        mode: modeFilter,
        leader: leaderFilter,
        outcome: outcomeFilter,
        q: auditSearch.trim(),
        format,
      });
      const res = await fetch(`/api/audit_logs/export?${params.toString()}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) throw new Error('导出失败');
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const ts = new Date().toISOString().slice(0, 10);
      a.href = url;
      a.download = `hl_copy_audit_${ts}.${format}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch {
      setAuditError('导出对账文件失败，请重试');
    }
  }

  async function handleDownloadRawLogs() {
    if (!token) return;
    try {
      const res = await fetch('/api/logs/raw/export', {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) throw new Error('导出失败');
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const ts = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '_');
      a.href = url;
      a.download = `hl_runtime_logs_${ts}.log`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch {
      const content = (rawData?.lines ?? logs).join('\n');
      const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'hl_runtime_logs.log';
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    }
  }

  function generateDiagnosticReport(): string {
    const now = new Date().toLocaleString('zh-CN', {
      timeZone: 'Asia/Shanghai',
      hour12: false,
    });
    const { account } = status;
    const recentAudit = (auditData?.records ?? []).slice(0, 25);
    const lines: string[] = [
      '================== HL 自适应跟单台 · 对账与诊断报告 ==================',
      `生成时间: ${now} (UTC+8)`,
      `运行时长: ${status.uptime}`,
      `最后重启: ${status.lastRestartAt} (UTC+8)`,
      `运行模式: ${status.dryRun ? '模拟演习 DRY_RUN' : '实盘交易 LIVE'} | XYZ美股: ${status.followXyz ? '已开启' : '关闭'}`,
      `密钥状态: ${status.keyMode === 'full' ? '完整签名就绪' : status.keyMode === 'readonly' ? '只读地址' : '未配置'} (主地址: ${status.masterAddressMasked || '未绑定'})`,
      `引擎心跳: ${status.engineHeartbeat} | 上次REST补漏: ${status.lastRestPollTime}`,
      `WebSocket连接: ${status.wsConnected ? '已连接 (活跃)' : '断开 (REST兜底中)'}`,
      `账户净值: ${account.configured ? fmtUsd(account.equity) : '未配置'} | 浮盈: ${account.configured ? fmtSignedUsd(account.upnl) : '--'} | 有效杠杆: ${account.configured ? `${account.leverage}x` : '--'}`,
      '',
      '------------------ 大神实时配额与比例 ------------------',
      ...status.leaders.map(
        (l) =>
          `[${l.name}] 净值: ${fmtUsd(l.liveEquity)} | 配额: ${(Number(l.weight || 0) * 100).toFixed(0)}% | 跟随比例: ${l.ratio.toFixed(6)} | 24h净充: ${fmtSignedUsd(l.inflow24h, 0)} | 状态: ${l.onlyReduce ? '仅平不开收尾' : l.paused ? `暂停(${l.pauseReason})` : l.weight <= 0 ? '休眠' : '正常'}`
      ),
      '',
      `------------------ 最近逐笔对账审计 (最新 ${recentAudit.length} 条) ------------------`,
      ...recentAudit.map(
        (r) =>
          `#${r.seq} [${r.createdAtStr}][${r.mode}][${OUTCOME_LABEL[r.outcome]}] ${r.leaderName} ${r.coin} (${r.myActionLabel}) | 大神${r.leaderFillCount}笔 净=${r.leaderNetSz} VWAP=$${r.leaderVwapPx} TID=[${r.leaderTidsSummary}] | 比例=${r.ratio.toFixed(6)} 成交=${r.myFilledSz}@$${r.myAvgPx || r.myMidPx} 滑点=${r.slippageVsLeaderBps ?? '--'}bps 延迟=${r.latencyMs ?? '--'}ms | V:${r.curVirtualPos}->${r.afterVirtualPos} P:${r.pendBefore}->${r.pendAfter} | ${r.reason}`
      ),
      '',
      '------------------ 最近运行文本日志 (最新 60 条) ------------------',
      ...newestFirst(rawData?.lines ?? logs).slice(0, 60),
      '========================================================================',
    ];
    return lines.join('\n');
  }

  async function handleCopyReport() {
    try {
      await navigator.clipboard.writeText(generateDiagnosticReport());
      setCopiedReport(true);
      setTimeout(() => setCopiedReport(false), 2000);
    } catch {
      // ignore
    }
  }

  const rawSourceLines = rawData
    ? rawData.lines
    : rawQuery.trim()
      ? logs.filter((l) => l.toLowerCase().includes(rawQuery.trim().toLowerCase()))
      : logs;
  // API keeps chronological order for export; the console shows newest first.
  const rawDisplayLines = newestFirst(rawSourceLines);

  const summary = auditData?.summary;
  const records = auditData?.records ?? [];
  const totalPages = auditData?.totalPages ?? 1;
  const currentPageSafe = Math.min(auditData?.page ?? page, totalPages);

  return (
    <div className="space-y-5">
      {/* Header + Sub-tab Switcher */}
      <section className="bg-[#101622] border border-white/10 rounded-xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="text-base font-semibold text-white">跟单对账审计与持久化运行日志</h2>
            <p className="text-xs text-slate-400 mt-0.5">
              毫秒级持久化记录每笔链上大神触发成交（tid/oid/VWAP）、比例计算、蓄水池攒单、风控拦截与每日早 09:00 定时诊断早报
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void handleCopyReport()}
              className="px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-xs font-semibold text-white inline-flex items-center gap-1.5 whitespace-nowrap transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
            >
              {copiedReport ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
              {copiedReport ? '已复制比对报告' : '一键复制排查比对报告'}
            </button>
          </div>
        </div>

        {/* Sub-tab segmented switcher */}
        <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-white/8">
          <div
            role="tablist"
            aria-label="日志视图切换"
            className="inline-flex flex-wrap items-center gap-1 p-1 rounded-lg bg-[#090d14] border border-white/10"
          >
            <button
              type="button"
              role="tab"
              aria-selected={subTab === 'audit'}
              onClick={() => setSubTab('audit')}
              className={`px-3 py-1.5 rounded-md text-xs font-medium whitespace-nowrap transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${
                subTab === 'audit'
                  ? 'bg-blue-600 text-white'
                  : 'text-slate-400 hover:text-slate-100'
              }`}
            >
              逐笔跟单对账审计 ({auditData?.totalAvailableRecords ?? 0})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={subTab === 'raw'}
              onClick={() => setSubTab('raw')}
              className={`px-3 py-1.5 rounded-md text-xs font-medium whitespace-nowrap transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${
                subTab === 'raw'
                  ? 'bg-blue-600 text-white'
                  : 'text-slate-400 hover:text-slate-100'
              }`}
            >
              服务端完整运行文本日志 ({rawData?.totalLines ?? logs.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={subTab === 'daily'}
              onClick={() => setSubTab('daily')}
              className={`px-3 py-1.5 rounded-md text-xs font-medium whitespace-nowrap transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${
                subTab === 'daily'
                  ? 'bg-blue-600 text-white'
                  : 'text-slate-400 hover:text-slate-100'
              }`}
            >
              每日早报 (09:00){dailyData ? ` (${dailyData.reports.length})` : ''}
            </button>
          </div>

          {subTab === 'audit' ? (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void fetchAuditLogs()}
                className="px-3 py-1.5 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-xs font-medium text-slate-200 inline-flex items-center gap-1.5 whitespace-nowrap transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${auditLoading ? 'animate-spin' : ''}`} />
                刷新
              </button>
              <button
                type="button"
                onClick={() => void handleExportAudit('csv')}
                disabled={!auditData || auditData.filteredTotalRecords === 0}
                className="px-3 py-1.5 rounded-lg bg-emerald-600/90 hover:bg-emerald-500 disabled:opacity-40 text-xs font-semibold text-white inline-flex items-center gap-1.5 whitespace-nowrap transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400"
              >
                <Download className="w-3.5 h-3.5" />
                导出对账 CSV
              </button>
              <button
                type="button"
                onClick={() => void handleExportAudit('jsonl')}
                disabled={!auditData || auditData.filteredTotalRecords === 0}
                className="px-3 py-1.5 rounded-lg bg-white/5 hover:bg-white/10 disabled:opacity-40 border border-white/10 text-xs font-medium text-slate-200 inline-flex items-center gap-1.5 whitespace-nowrap transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
              >
                <Download className="w-3.5 h-3.5" />
                导出原始 JSONL
              </button>
            </div>
          ) : subTab === 'raw' ? (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void fetchRawLogs()}
                className="px-3 py-1.5 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-xs font-medium text-slate-200 inline-flex items-center gap-1.5 whitespace-nowrap transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${rawLoading ? 'animate-spin' : ''}`} />
                刷新日志
              </button>
              <button
                type="button"
                onClick={() => void handleDownloadRawLogs()}
                className="px-3 py-1.5 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-xs font-medium text-slate-200 inline-flex items-center gap-1.5 whitespace-nowrap transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
              >
                <Download className="w-3.5 h-3.5" />
                下载全部持久化日志 (.log)
              </button>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void fetchDailyReports(true)}
                className="px-3 py-1.5 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-xs font-medium text-slate-200 inline-flex items-center gap-1.5 whitespace-nowrap transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${dailyLoading ? 'animate-spin' : ''}`} />
                同步链上周期
              </button>
              <button
                type="button"
                onClick={() => void handleTriggerDailyReport()}
                disabled={dailyTriggering}
                className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-xs font-semibold text-white inline-flex items-center gap-1.5 whitespace-nowrap transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400"
              >
                <Send className="w-3.5 h-3.5" />
                {dailyTriggering ? '生成并推送中...' : '立即生成并发送早报'}
              </button>
            </div>
          )}
        </div>
      </section>

      {subTab === 'audit' ? (
        <>
          {/* 4-column Reconciliation KPI Strip */}
          <section className="bg-[#101622] border border-white/10 rounded-xl grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 divide-y sm:divide-y-0 sm:divide-x divide-white/8">
            <div className="p-4 space-y-1">
              <div className="text-xs text-slate-400">审计批次 / 大神源成交</div>
              <div className="text-lg font-semibold text-white font-mono tabular-nums">
                {(summary?.totalRecords ?? 0).toLocaleString()} 批 ·{' '}
                {(summary?.totalLeaderSourceFills ?? 0).toLocaleString()} 笔
              </div>
              <div className="text-xs text-slate-500 font-mono tabular-nums">
                大神触发额 {fmtUsd(summary?.totalLeaderMatchedVolumeUsd ?? 0)}
              </div>
            </div>

            <div className="p-4 space-y-1">
              <div className="text-xs text-slate-400">已执行跟单 (实盘 / 模拟)</div>
              <div className="text-lg font-semibold text-emerald-400 font-mono tabular-nums">
                {(summary?.executedCount ?? 0).toLocaleString()} 次
              </div>
              <div className="text-xs text-slate-400 font-mono tabular-nums">
                实盘 {summary?.liveExecutedCount ?? 0} · 模拟 {summary?.dryExecutedCount ?? 0} · 跟单额{' '}
                {fmtUsd(summary?.totalMyCopyVolumeUsd ?? 0)}
              </div>
            </div>

            <div className="p-4 space-y-1">
              <div className="text-xs text-slate-400">蓄水池 / 风控跳过 / 失败</div>
              <div className="text-lg font-semibold text-amber-300 font-mono tabular-nums">
                {(summary?.queuedDustCount ?? 0) +
                  (summary?.skippedCount ?? 0) +
                  (summary?.failedCount ?? 0)}{' '}
                次
              </div>
              <div className="text-xs text-slate-400 font-mono tabular-nums">
                攒单 {summary?.queuedDustCount ?? 0} · 跳过 {summary?.skippedCount ?? 0} · 拒单/异常{' '}
                {summary?.failedCount ?? 0}
              </div>
            </div>

            <div className="p-4 space-y-1">
              <div className="text-xs text-slate-400">平均跟单延迟 & 相对大神滑点</div>
              <div className="text-lg font-semibold text-white font-mono tabular-nums">
                {summary?.avgLatencyMs !== null && summary?.avgLatencyMs !== undefined
                  ? `${summary.avgLatencyMs} ms`
                  : '--'}
                <span className="text-xs font-normal text-slate-400 ml-2">
                  滑点{' '}
                  {summary?.avgSlippageVsLeaderBps !== null &&
                  summary?.avgSlippageVsLeaderBps !== undefined
                    ? `${summary.avgSlippageVsLeaderBps >= 0 ? '+' : ''}${summary.avgSlippageVsLeaderBps} bps`
                    : '--'}
                </span>
              </div>
              <div className="text-xs text-slate-400 font-mono tabular-nums">
                滑点损益 {fmtSignedUsd(summary?.totalSlippageVsLeaderUsd ?? 0)} · 预估费{' '}
                {fmtUsd(summary?.totalEstFeeUsd ?? 0)}
              </div>
            </div>
          </section>

          {/* Filters + Table */}
          <section className="bg-[#101622] border border-white/10 rounded-xl p-5 space-y-4">
            <div className="flex flex-wrap items-center gap-2.5">
              <select
                aria-label="筛选运行模式"
                value={modeFilter}
                onChange={(e) => {
                  setModeFilter(e.target.value as 'all' | 'LIVE' | 'DRY_RUN');
                  setPage(1);
                }}
                className="px-3 py-1.5 rounded-lg bg-[#090d14] border border-white/15 text-xs text-slate-100 focus:outline-none focus:border-blue-500"
              >
                <option value="all">全部模式</option>
                <option value="LIVE">仅实盘 LIVE</option>
                <option value="DRY_RUN">仅模拟 DRY_RUN</option>
              </select>

              <select
                aria-label="筛选跟单大神"
                value={leaderFilter}
                onChange={(e) => {
                  setLeaderFilter(e.target.value);
                  setPage(1);
                }}
                className="px-3 py-1.5 rounded-lg bg-[#090d14] border border-white/15 text-xs text-slate-100 focus:outline-none focus:border-blue-500"
              >
                <option value="all">全部大神</option>
                {status.leaders.map((l) => (
                  <option key={l.address} value={l.address}>
                    {l.name}
                  </option>
                ))}
              </select>

              <select
                aria-label="筛选决策结果"
                value={outcomeFilter}
                onChange={(e) => {
                  setOutcomeFilter(e.target.value);
                  setPage(1);
                }}
                className="px-3 py-1.5 rounded-lg bg-[#090d14] border border-white/15 text-xs text-slate-100 focus:outline-none focus:border-blue-500"
              >
                <option value="all">全部决策结果</option>
                <option value="executed">仅已成交 (实盘+模拟)</option>
                <option value="queued">仅蓄水池攒单 (&lt;$10.5)</option>
                <option value="skipped">仅跳过/风控拦截</option>
                <option value="failed">仅下单被拒/执行异常</option>
              </select>

              <select
                aria-label="筛选时间范围"
                value={daysFilter}
                onChange={(e) => {
                  setDaysFilter(Number(e.target.value));
                  setPage(1);
                }}
                className="px-3 py-1.5 rounded-lg bg-[#090d14] border border-white/15 text-xs text-slate-100 focus:outline-none focus:border-blue-500"
              >
                <option value={0}>全部留存审计</option>
                <option value={1}>近 24 小时</option>
                <option value={7}>近 7 天</option>
                <option value={30}>近 30 天</option>
              </select>

              <div className="relative flex-1 min-w-[220px]">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="search"
                  aria-label="搜索审计记录"
                  value={auditSearch}
                  onChange={(e) => {
                    setAuditSearch(e.target.value);
                    setPage(1);
                  }}
                  placeholder="搜索币种、大神、tid、oid、hash 或原因..."
                  className="w-full pl-8 pr-3 py-1.5 rounded-lg bg-[#090d14] border border-white/15 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-blue-500"
                />
              </div>
            </div>

            {auditError && (
              <div
                role="alert"
                className="px-3 py-2 rounded-lg bg-red-500/10 border border-red-500/30 text-xs text-red-300"
              >
                {auditError}
              </div>
            )}

            <div className="overflow-x-auto border border-white/10 rounded-lg">
              <table className="w-full text-left border-collapse text-xs">
                <thead className="bg-[#090d14] text-slate-400 border-b border-white/10">
                  <tr>
                    <th className="py-2.5 px-2 font-medium whitespace-nowrap">序号/时间(UTC+8)</th>
                    <th className="py-2.5 px-2 font-medium whitespace-nowrap">大神 · 币种 · 模式</th>
                    <th className="py-2.5 px-2 font-medium whitespace-nowrap">大神链上触发</th>
                    <th className="py-2.5 px-2 font-medium whitespace-nowrap">比例 & 仓位演变</th>
                    <th className="py-2.5 px-2 font-medium text-right whitespace-nowrap">
                      我方执行 / 滑点对比
                    </th>
                    <th className="py-2.5 px-2 font-medium whitespace-nowrap">结果与明细原因</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/8">
                  {auditLoading && records.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="py-10 text-center text-slate-400">
                        正在加载逐笔跟单审计记录...
                      </td>
                    </tr>
                  ) : records.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="py-12 px-4 text-center space-y-2">
                        <div className="text-sm font-medium text-slate-200">
                          暂无跟单对账审计记录
                        </div>
                        <p className="text-xs text-slate-400 max-w-xl mx-auto leading-relaxed">
                          当主钱包连接且监听到大神发生实时链上成交时，系统会自动持久化记录每一笔触发填单的 tid / oid / VWAP 均价、跟随比例计算、蓄水池攒单、风控拦截以及我方实际成交滑点与毫秒延迟。
                        </p>
                      </td>
                    </tr>
                  ) : (
                    records.map((r: CopyAuditRecord) => {
                      const isExpanded = expandedId === r.id;
                      return (
                        <AuditRowGroup
                          key={r.id}
                          record={r}
                          isExpanded={isExpanded}
                          onToggle={() => setExpandedId(isExpanded ? null : r.id)}
                          copiedId={copiedId}
                          onCopy={(text, id) => void copyText(text, id)}
                        />
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>

            {records.length > 0 && (
              <div className="flex flex-wrap items-center justify-between gap-3 pt-1 text-xs text-slate-400">
                <div className="font-mono tabular-nums">
                  共 {auditData?.filteredTotalRecords ?? records.length} 条记录（总留存{' '}
                  {auditData?.totalAvailableRecords ?? records.length} 条）
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={currentPageSafe <= 1}
                    onClick={() => setPage(1)}
                    className="px-2.5 py-1 rounded bg-white/5 hover:bg-white/10 disabled:opacity-40 text-slate-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
                  >
                    首页
                  </button>
                  <button
                    type="button"
                    disabled={currentPageSafe <= 1}
                    onClick={() => setPage((p) => Math.max(1, p - 1))}
                    className="px-2.5 py-1 rounded bg-white/5 hover:bg-white/10 disabled:opacity-40 text-slate-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
                  >
                    上一页
                  </button>
                  <span className="px-2 font-mono tabular-nums text-slate-300">
                    {currentPageSafe} / {totalPages}
                  </span>
                  <button
                    type="button"
                    disabled={currentPageSafe >= totalPages}
                    onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                    className="px-2.5 py-1 rounded bg-white/5 hover:bg-white/10 disabled:opacity-40 text-slate-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
                  >
                    下一页
                  </button>
                  <button
                    type="button"
                    disabled={currentPageSafe >= totalPages}
                    onClick={() => setPage(totalPages)}
                    className="px-2.5 py-1 rounded bg-white/5 hover:bg-white/10 disabled:opacity-40 text-slate-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
                  >
                    末页
                  </button>
                </div>
              </div>
            )}
          </section>
        </>
      ) : subTab === 'raw' ? (
        /* Persistent Runtime Raw Logs Sub-Tab */
        <section className="bg-[#101622] border border-white/10 rounded-xl p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2.5 flex-1">
              <div className="relative w-full sm:w-80">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="search"
                  aria-label="筛选文本日志"
                  value={rawQuery}
                  onChange={(e) => setRawQuery(e.target.value)}
                  placeholder="筛选币种、TID、OID、滑点或关键词..."
                  className="w-full pl-8 pr-3 py-1.5 rounded-lg bg-[#090d14] border border-white/15 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-blue-500"
                />
              </div>

              <select
                aria-label="日志显示行数"
                value={rawLimit}
                onChange={(e) => setRawLimit(Number(e.target.value))}
                className="px-3 py-1.5 rounded-lg bg-[#090d14] border border-white/15 text-xs text-slate-100 focus:outline-none focus:border-blue-500"
              >
                <option value={500}>最近 500 行</option>
                <option value={1000}>最近 1,000 行</option>
                <option value={3000}>最近 3,000 行</option>
                <option value={5000}>最近 5,000 行</option>
              </select>
            </div>

            <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={autoScrollTop}
                onChange={(e) => setAutoScrollTop(e.target.checked)}
                className="accent-blue-500"
              />
              自动回到顶部 (最新在上)
            </label>
            <span className="text-[11px] text-sky-300" data-testid="raw-log-order">
              倒序显示：最新日志在最上方
            </span>
          </div>

          <RawLogBox lines={rawDisplayLines} autoScrollTop={autoScrollTop} />
        </section>
      ) : (
        <DailyReportsSubView
          data={dailyData}
          loading={dailyLoading}
          error={dailyError}
          notice={dailyNotice}
          copiedId={copiedId}
          onCopy={(text, id) => void copyText(text, id)}
        />
      )}
    </div>
  );
}

interface DailyReportsSubViewProps {
  data: DailyReportsResponse | null;
  loading: boolean;
  error: string | null;
  notice: string | null;
  copiedId: string | null;
  onCopy: (text: string, id: string) => void;
}

function DailyReportsSubView({
  data,
  loading,
  error,
  notice,
  copiedId,
  onCopy,
}: DailyReportsSubViewProps) {
  const reports = data?.reports ?? [];
  const latestReport = reports[0] ?? null;
  const port = data?.portfolioCycle;
  const leaderCycles = data?.leaderCycles ?? [];
  const hasChannel = Boolean(data?.notifyChannels?.telegram || data?.notifyChannels?.webhook);

  return (
    <div className="space-y-5">
      {error && (
        <div
          role="alert"
          className="px-4 py-3 rounded-lg bg-red-500/10 border border-red-500/30 text-xs text-red-300"
        >
          {error}
        </div>
      )}

      {notice && (
        <div
          role="status"
          className="px-4 py-3 rounded-lg bg-emerald-500/10 border border-emerald-500/30 text-xs text-emerald-300"
        >
          {notice}
        </div>
      )}

      {/* Schedule + Push Channel Summary Banner */}
      <section className="bg-[#101622] border border-white/10 rounded-xl p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2 text-sm font-semibold text-white">
            <Clock className="w-4 h-4 text-blue-400 shrink-0" />
            <span>每日早 09:00 (UTC+8) 自动汇报与开仓周期诊断</span>
          </div>
          <div className="flex flex-wrap items-center gap-3 text-xs">
            <span className="inline-flex items-center gap-1.5 text-slate-300">
              <Bell className="w-3.5 h-3.5 text-amber-300" />
              Telegram:{' '}
              <strong className={data?.notifyChannels?.telegram ? 'text-emerald-400' : 'text-slate-400'}>
                {data?.notifyChannels?.telegram ? '已绑定' : '未配置'}
              </strong>
            </span>
            <span className="text-slate-600">·</span>
            <span className="text-slate-300">
              Webhook / Bark / 钉钉:{' '}
              <strong className={data?.notifyChannels?.webhook ? 'text-emerald-400' : 'text-slate-400'}>
                {data?.notifyChannels?.webhook ? '已绑定' : '未配置'}
              </strong>
            </span>
          </div>
        </div>
        <p className="text-xs text-slate-400 leading-relaxed">
          系统每天北京时间 09:00 自动汇总账户净值、4 位大神过去 24h 链上开/平仓动态、距离上次开仓天数与系统对账状态，生成早报存档到本页；
          {hasChannel
            ? '同时自动推送到您已绑定的手机通知通道。'
            : '如需推送到手机（Telegram / Bark / 钉钉 / 企业微信 / 飞书），请在总览页「钱包与参数设置」中填入 Bot Token 或 Webhook。'}
        </p>
      </section>

      {/* Real-time On-Chain Open Cycle Statistics */}
      <section className="bg-[#101622] border border-white/10 rounded-xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-white">
              大神链上开仓周期实测（全组合 vs 每位巨鲸）
            </h3>
            <p className="text-xs text-slate-400 mt-0.5">
              直接基于 Hyperliquid 链上全量成交记录按 5 分钟开仓波次聚类统计，用于判断“近期未开仓”是否属于大神正常观望周期
            </p>
          </div>
          {port && (
            <div className="text-xs font-mono tabular-nums text-blue-300">
              组合总开仓波次 {port.openClustersCount} 次 · 最近组合开仓{' '}
              {port.daysSinceLastOpen !== null ? `${port.daysSinceLastOpen.toFixed(1)} 天前` : '--'}
            </div>
          )}
        </div>

        {/* Portfolio Summary Row */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          <div className="bg-[#090d14] border border-white/8 rounded-lg p-3.5 space-y-1">
            <div className="text-[11px] text-slate-400">组合平均开仓周期</div>
            <div className="text-base font-semibold text-white font-mono tabular-nums">
              {port ? fmtHoursDays(port.avgIntervalHours, port.avgIntervalDays) : loading ? '计算中...' : '--'}
            </div>
            <div className="text-[11px] text-slate-500">4 位大神任意 1 位发新仓即计入</div>
          </div>

          <div className="bg-[#090d14] border border-white/8 rounded-lg p-3.5 space-y-1">
            <div className="text-[11px] text-slate-400">组合中位开仓周期</div>
            <div className="text-base font-semibold text-emerald-400 font-mono tabular-nums">
              {port ? fmtHoursDays(port.medIntervalHours, port.medIntervalDays) : '--'}
            </div>
            <div className="text-[11px] text-slate-500">活跃波段时的典型间隔</div>
          </div>

          <div className="bg-[#090d14] border border-white/8 rounded-lg p-3.5 space-y-1">
            <div className="text-[11px] text-slate-400">组合历史最大空窗期</div>
            <div className="text-base font-semibold text-amber-300 font-mono tabular-nums">
              {port ? fmtHoursDays(port.maxIntervalHours, port.maxIntervalDays) : '--'}
            </div>
            <div className="text-[11px] text-slate-500">4 人同时最长不开仓极值</div>
          </div>

          <div className="bg-[#090d14] border border-white/8 rounded-lg p-3.5 space-y-1">
            <div className="text-[11px] text-slate-400">距离最近一次链上开仓</div>
            <div className="text-base font-semibold text-sky-400 font-mono tabular-nums">
              {port ? fmtHoursDays(port.hoursSinceLastOpen, port.daysSinceLastOpen) : '--'}
            </div>
            <div className="text-[11px] text-slate-500 font-mono">
              {port?.lastOpenTimeStr ?? '--'}
            </div>
          </div>
        </div>

        {/* Per-Leader Cycle Table */}
        <div className="overflow-x-auto border border-white/10 rounded-lg">
          <table className="w-full text-left border-collapse text-xs">
            <thead className="bg-[#090d14] text-slate-400 border-b border-white/10">
              <tr>
                <th className="py-2.5 px-3 font-medium whitespace-nowrap">大神名称</th>
                <th className="py-2.5 px-3 font-medium text-right whitespace-nowrap">样本填单/开仓波次</th>
                <th className="py-2.5 px-3 font-medium text-right whitespace-nowrap">平均开仓周期</th>
                <th className="py-2.5 px-3 font-medium text-right whitespace-nowrap">中位开仓周期</th>
                <th className="py-2.5 px-3 font-medium text-right whitespace-nowrap">历史最长空窗</th>
                <th className="py-2.5 px-3 font-medium text-right whitespace-nowrap">最近开仓距今</th>
                <th className="py-2.5 px-3 font-medium whitespace-nowrap">最近链上成交(含平仓)</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/8 font-mono tabular-nums">
              {leaderCycles.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-8 text-center text-slate-400 font-sans">
                    {loading ? '正在从 Hyperliquid 同步大神历史成交计算开仓周期...' : '暂无开仓周期数据'}
                  </td>
                </tr>
              ) : (
                leaderCycles.map((lc) => (
                  <tr key={lc.address} className="hover:bg-white/[0.02]">
                    <td className="py-2.5 px-3 font-sans font-medium text-white whitespace-nowrap">
                      {lc.name}
                    </td>
                    <td className="py-2.5 px-3 text-right text-slate-300 whitespace-nowrap">
                      {lc.totalFills} 笔 · {lc.openClustersCount} 波
                    </td>
                    <td className="py-2.5 px-3 text-right text-slate-200 whitespace-nowrap">
                      {fmtHoursDays(lc.avgIntervalHours, lc.avgIntervalDays)}
                    </td>
                    <td className="py-2.5 px-3 text-right text-emerald-400 whitespace-nowrap">
                      {fmtHoursDays(lc.medIntervalHours, lc.medIntervalDays)}
                    </td>
                    <td className="py-2.5 px-3 text-right text-amber-300 whitespace-nowrap">
                      {fmtHoursDays(lc.maxIntervalHours, lc.maxIntervalDays)}
                    </td>
                    <td className="py-2.5 px-3 text-right whitespace-nowrap">
                      <span
                        className={
                          (lc.daysSinceLastOpen ?? 0) >= 5 ? 'text-amber-300 font-semibold' : 'text-sky-400'
                        }
                      >
                        {lc.daysSinceLastOpen !== null ? `${lc.daysSinceLastOpen.toFixed(1)} 天前` : '--'}
                      </span>
                      <div className="text-[11px] text-slate-500">
                        {lc.lastOpenTimeStr ?? '--'}
                      </div>
                    </td>
                    <td className="py-2.5 px-3 text-slate-300 whitespace-nowrap">
                      {lc.daysSinceLastFill !== null ? `${lc.daysSinceLastFill.toFixed(1)} 天前` : '--'}
                      <div className="text-[11px] text-slate-500">{lc.lastFillTimeStr ?? '--'}</div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Latest Report Card */}
      <section className="bg-[#101622] border border-white/10 rounded-xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-white">最新早报详情与诊断结论</h3>
            <p className="text-xs text-slate-400 mt-0.5">
              {latestReport
                ? `报告编号 ${latestReport.id} · 生成于 ${latestReport.createdAtStr} (UTC+8)`
                : '尚未产生早报记录，可点击上方「立即生成并发送早报」测试'}
            </p>
          </div>
          {latestReport && (
            <button
              type="button"
              onClick={() => onCopy(formatDailyReportText(latestReport), `daily-${latestReport.id}`)}
              className="px-3 py-1.5 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-xs font-medium text-slate-200 inline-flex items-center gap-1.5 whitespace-nowrap focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
            >
              {copiedId === `daily-${latestReport.id}` ? (
                <Check className="w-3.5 h-3.5 text-emerald-400" />
              ) : (
                <Copy className="w-3.5 h-3.5" />
              )}
              {copiedId === `daily-${latestReport.id}` ? '已复制文本早报' : '复制发送格式文本'}
            </button>
          )}
        </div>

        {latestReport ? (
          <div className="space-y-4">
            <div className="rounded-lg bg-[#090d14] border border-blue-500/25 p-4 text-xs text-slate-200 leading-relaxed">
              <div className="font-semibold text-blue-300 mb-1">诊断结论</div>
              <div>{latestReport.diagnosticConclusion}</div>
            </div>

            <pre className="bg-[#070a10] border border-white/10 rounded-lg p-4 text-xs font-mono text-slate-300 whitespace-pre-wrap leading-relaxed select-text">
              {formatDailyReportText(latestReport)}
            </pre>

            {reports.length > 1 && (
              <div className="space-y-2 pt-2 border-t border-white/8">
                <div className="text-xs font-medium text-slate-400">
                  历史早报归档（最近 {reports.length - 1} 期）
                </div>
                <div className="divide-y divide-white/8 border border-white/10 rounded-lg">
                  {reports.slice(1, 15).map((rep) => (
                    <div
                      key={rep.id}
                      className="p-3 flex flex-wrap items-center justify-between gap-2 text-xs hover:bg-white/[0.02]"
                    >
                      <div className="space-y-0.5">
                        <div className="font-mono text-slate-200">
                          {rep.createdAtStr} · [{rep.mode}] · 24h巨鲸开仓 {rep.stats24h.totalLeaderOpens24h}次 · 跟单 {rep.stats24h.executedCopiesCount}次
                        </div>
                        <div className="text-[11px] text-slate-400">{rep.diagnosticConclusion}</div>
                      </div>
                      <button
                        type="button"
                        onClick={() => onCopy(formatDailyReportText(rep), `daily-${rep.id}`)}
                        className="px-2.5 py-1 rounded bg-white/5 hover:bg-white/10 border border-white/10 text-[11px] text-slate-300 shrink-0"
                      >
                        {copiedId === `daily-${rep.id}` ? '已复制' : '复制全文'}
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        ) : (
          <div className="py-10 text-center text-xs text-slate-400">
            系统将在每日 09:00 (UTC+8) 自动生成第一份晨报，也可立即点击右上角按钮测试生成。
          </div>
        )}
      </section>
    </div>
  );
}

interface AuditRowGroupProps {
  record: CopyAuditRecord;
  isExpanded: boolean;
  onToggle: () => void;
  copiedId: string | null;
  onCopy: (text: string, id: string) => void;
}

function AuditRowGroup({
  record: r,
  isExpanded,
  onToggle,
  copiedId,
  onCopy,
}: AuditRowGroupProps) {
  const slipClass =
    r.slippageVsLeaderBps === null
      ? 'text-slate-400'
      : r.slippageVsLeaderBps <= 0
        ? 'text-emerald-400'
        : r.slippageVsLeaderBps <= 10
          ? 'text-amber-300'
          : 'text-rose-400';

  return (
    <>
      <tr className="hover:bg-white/[0.03] transition-colors align-top">
        <td className="py-2.5 px-2 font-mono tabular-nums whitespace-nowrap">
          <button
            type="button"
            onClick={onToggle}
            aria-expanded={isExpanded}
            aria-label={`展开审计 #${r.seq} 详情`}
            className="inline-flex items-start gap-1.5 text-left text-slate-200 hover:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 rounded"
          >
            {isExpanded ? (
              <ChevronDown className="w-3.5 h-3.5 mt-0.5 text-blue-400 shrink-0" />
            ) : (
              <ChevronRight className="w-3.5 h-3.5 mt-0.5 text-slate-500 shrink-0" />
            )}
            <div>
              <div className="text-slate-100">
                #{r.seq} · {r.createdAtStr.slice(5, 19)}
              </div>
              <div className="text-[11px] text-slate-400 mt-0.5">
                延迟 {r.latencyMs !== null ? `${r.latencyMs}ms` : '--'}
                {r.orderRttMs ? ` · 下单${r.orderRttMs}ms` : ''}
              </div>
            </div>
          </button>
        </td>

        <td className="py-2.5 px-2 whitespace-nowrap max-w-[190px]">
          <div className="font-medium text-white flex items-center gap-1">
            <span className="truncate" title={r.leaderName}>
              {r.leaderName}
            </span>
            <span className="text-slate-500 shrink-0">·</span>
            <span className="font-mono text-blue-300 shrink-0">{r.coin}</span>
          </div>
          <div className="text-[11px] text-slate-400 mt-0.5 font-mono truncate">
            {r.mode} · {r.category} · {r.myActionLabel}
          </div>
        </td>

        <td className="py-2.5 px-2 font-mono tabular-nums whitespace-nowrap max-w-[205px]">
          {r.leaderFillCount > 0 ? (
            <>
              <div className="text-slate-200 truncate">
                {r.leaderFillCount}笔 · 净 {r.leaderNetSz >= 0 ? '+' : ''}
                {fmtNum(r.leaderNetSz)} @ ${fmtNum(r.leaderVwapPx, 4)}
              </div>
              <div className="text-[11px] text-slate-400 mt-0.5 truncate" title={r.leaderTidsSummary}>
                额 {fmtUsd(r.leaderTotalNotionalUsd)}
                {Math.abs(r.leaderClosedPnlUsd) > 0.001
                  ? ` · 盈亏 ${fmtSignedUsd(r.leaderClosedPnlUsd)}`
                  : ''}
                {r.leaderTidsSummary ? ` · tid:${r.leaderTidsSummary}` : ''}
              </div>
            </>
          ) : (
            <span className="text-slate-500">系统巡检/手动触发</span>
          )}
        </td>

        <td className="py-2.5 px-2 font-mono tabular-nums whitespace-nowrap">
          <div className="text-slate-200">
            比例 {r.ratio.toFixed(6)} ({r.leaderWeightPct}%)
          </div>
          <div className="text-[11px] text-slate-400 mt-0.5">
            V: {fmtNum(r.curVirtualPos)} → {fmtNum(r.afterVirtualPos)} · P: {fmtNum(r.pendBefore)} →{' '}
            {fmtNum(r.pendAfter)}
          </div>
        </td>

        <td className="py-2.5 px-2 font-mono tabular-nums text-right whitespace-nowrap">
          {r.myFilledSz > 0 ? (
            <>
              <div className="text-slate-100">
                {fmtNum(r.myFilledSz)} @ ${fmtNum(r.myAvgPx || r.myMidPx, 4)} (
                {fmtUsd(r.myFilledNotionalUsd)})
              </div>
              <div className={`text-[11px] mt-0.5 ${slipClass}`}>
                滑点{' '}
                {r.slippageVsLeaderBps !== null
                  ? `${r.slippageVsLeaderBps >= 0 ? '+' : ''}${r.slippageVsLeaderBps}bps (${
                      (r.slippageVsLeaderUsd ?? 0) >= 0 ? '+' : ''
                    }$${(r.slippageVsLeaderUsd ?? 0).toFixed(3)})`
                  : '--'}
                {r.myOid ? ` · OID ${r.myOid}` : ''}
              </div>
            </>
          ) : (
            <div className="text-slate-400">
              目标 {fmtNum(r.flooredExecSz || r.targetScaledSz)} (未成交)
            </div>
          )}
        </td>

        <td className="py-2.5 px-2 min-w-[145px] max-w-[215px]">
          <div className={`font-medium ${OUTCOME_TEXT_CLASS[r.outcome]}`}>
            {OUTCOME_LABEL[r.outcome]}
          </div>
          <div className="text-[11px] text-slate-400 mt-0.5 break-words line-clamp-2" title={r.reason}>
            {r.reason}
          </div>
        </td>
      </tr>

      {isExpanded && (
        <tr className="bg-[#090d14]">
          <td colSpan={6} className="p-4 border-t border-white/10 space-y-4">
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-xs font-mono tabular-nums">
              <div className="space-y-1">
                <div className="text-slate-400 font-sans font-medium">1. 比例与仓位演算明细</div>
                <div className="text-slate-200">
                  我方净值 {fmtUsd(r.myEquityUsd)} / 大神实时净值 {fmtUsd(r.leaderLiveEquityUsd)} ×{' '}
                  {r.leaderWeightPct}% = {r.ratio.toFixed(6)}
                </div>
                <div className="text-slate-400">
                  开仓增量 {fmtNum(r.batchOpenDelta)} · 平仓增量 {fmtNum(r.batchCloseDelta)} · 清理旧Pend{' '}
                  {fmtNum(r.cleanedPend)}
                </div>
                <div className="text-slate-400">
                  本地总V(前) {fmtNum(r.totalVirtualPosBefore)} · reduceOnly={String(r.canReduce)} · 实际比例{' '}
                  {r.actualSizeRatio !== null ? r.actualSizeRatio.toFixed(6) : '--'}
                  {r.ratioDriftPct !== null
                    ? ` (偏差 ${r.ratioDriftPct >= 0 ? '+' : ''}${r.ratioDriftPct}%)`
                    : ''}
                </div>
              </div>

              <div className="space-y-1">
                <div className="text-slate-400 font-sans font-medium">2. 价格与滑点对账</div>
                <div className="text-slate-200">
                  大神VWAP ${fmtNum(r.leaderVwapPx, 4)} · 盘口Mid ${fmtNum(r.myMidPx, 4)} · 我方限价 $
                  {fmtNum(r.myLimitPx, 4)} · 均价 ${fmtNum(r.myAvgPx, 4)}
                </div>
                <div className="text-slate-400">
                  相对大神滑点:{' '}
                  {r.slippageVsLeaderBps !== null
                    ? `${r.slippageVsLeaderBps >= 0 ? '+' : ''}${r.slippageVsLeaderBps} bps ($${
                        r.slippageVsLeaderUsd ?? 0
                      })`
                    : '--'}{' '}
                  · 相对Mid滑点:{' '}
                  {r.slippageVsMidBps !== null
                    ? `${r.slippageVsMidBps >= 0 ? '+' : ''}${r.slippageVsMidBps} bps`
                    : '--'}
                </div>
                <div className="text-slate-400">
                  预估手续费 ({r.estFeeBps} bps): ${r.estFeeUsd.toFixed(4)} · 我方订单OID:{' '}
                  {r.myOid ?? '--'}
                </div>
              </div>

              <div className="space-y-1">
                <div className="text-slate-400 font-sans font-medium">3. 时序与链上对齐</div>
                <div className="text-slate-200">
                  大神首笔 {r.leaderFirstFillStr} · 末笔 {r.leaderLastFillStr}
                </div>
                <div className="text-slate-400">
                  我方触发 {r.createdAtStr} · 端到端延迟 {r.latencyMs ?? '--'} ms
                </div>
                <div className="pt-1">
                  <button
                    type="button"
                    onClick={() => onCopy(JSON.stringify(r, null, 2), `json-${r.id}`)}
                    className="px-2.5 py-1 rounded bg-white/5 hover:bg-white/10 border border-white/10 text-[11px] font-sans text-slate-200 inline-flex items-center gap-1 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
                  >
                    {copiedId === `json-${r.id}` ? (
                      <Check className="w-3 h-3 text-emerald-400" />
                    ) : (
                      <Copy className="w-3 h-3" />
                    )}
                    {copiedId === `json-${r.id}` ? '已复制完整 JSON' : '复制本条完整审计 JSON'}
                  </button>
                </div>
              </div>
            </div>

            {r.leaderFills.length > 0 && (
              <div className="space-y-1.5">
                <div className="text-xs font-medium text-slate-300">
                  触发本次跟单的大神链上逐笔成交明细 ({r.leaderFills.length} 笔)
                </div>
                <div className="overflow-x-auto border border-white/10 rounded-lg">
                  <table className="w-full text-left border-collapse text-[11px] font-mono tabular-nums">
                    <thead className="bg-[#101622] text-slate-400 border-b border-white/10">
                      <tr>
                        <th className="py-1.5 px-2 whitespace-nowrap">来源 · 时间</th>
                        <th className="py-1.5 px-2 whitespace-nowrap">动作/方向</th>
                        <th className="py-1.5 px-2 text-right whitespace-nowrap">价格</th>
                        <th className="py-1.5 px-2 text-right whitespace-nowrap">数量</th>
                        <th className="py-1.5 px-2 text-right whitespace-nowrap">名义额</th>
                        <th className="py-1.5 px-2 text-right whitespace-nowrap">前仓位 → PnL</th>
                        <th className="py-1.5 px-2 whitespace-nowrap">TID / OID / 哈希</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-white/8 text-slate-300">
                      {r.leaderFills.map((lf, idx) => (
                        <tr key={`${lf.tid}-${idx}`}>
                          <td className="py-1.5 px-2 whitespace-nowrap">
                            {lf.source.toUpperCase()} · {lf.timeStr.slice(5)}
                          </td>
                          <td className="py-1.5 px-2 whitespace-nowrap">
                            {lf.dir || (lf.side === 'B' ? '买入' : '卖出')} (
                            {lf.crossed ? 'Taker' : 'Maker'})
                          </td>
                          <td className="py-1.5 px-2 text-right whitespace-nowrap">${lf.px}</td>
                          <td className="py-1.5 px-2 text-right whitespace-nowrap">{lf.sz}</td>
                          <td className="py-1.5 px-2 text-right whitespace-nowrap">
                            ${lf.notional.toFixed(2)}
                          </td>
                          <td className="py-1.5 px-2 text-right whitespace-nowrap">
                            {lf.startPosition} · {fmtSignedUsd(lf.closedPnl)}
                          </td>
                          <td className="py-1.5 px-2 whitespace-nowrap">
                            <span className="text-slate-400">
                              tid:{lf.tid} · oid:{lf.oid || '-'}
                            </span>
                            {lf.explorerUrl && (
                              <a
                                href={lf.explorerUrl}
                                target="_blank"
                                rel="noreferrer"
                                className="ml-2 text-blue-400 hover:underline inline-flex items-center gap-0.5 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 rounded"
                              >
                                链上哈希
                                <ExternalLink className="w-3 h-3" />
                              </a>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </td>
        </tr>
      )}
    </>
  );
}

function RawLogBox({ lines, autoScrollTop }: { lines: string[]; autoScrollTop: boolean }) {
  const [boxEl, setBoxEl] = useState<HTMLDivElement | null>(null);

  useEffect(() => {
    if (autoScrollTop && boxEl) {
      boxEl.scrollTop = 0;
    }
  }, [lines.length, autoScrollTop, boxEl]);

  return (
    <div
      ref={setBoxEl}
      className="bg-[#070a10] border border-white/10 rounded-lg p-4 h-[520px] overflow-y-auto font-mono text-xs leading-6 text-slate-300 whitespace-pre-wrap select-text"
    >
      {lines.length > 0 ? lines.join('\n') : '暂无匹配日志'}
    </div>
  );
}

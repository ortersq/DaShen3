import type { RawFillInput } from './tradeReplay';

export interface LeaderCycleStat {
  address: string;
  name: string;
  totalFills: number;
  openClustersCount: number;
  avgIntervalHours: number | null;
  avgIntervalDays: number | null;
  medIntervalHours: number | null;
  medIntervalDays: number | null;
  maxIntervalHours: number | null;
  maxIntervalDays: number | null;
  lastOpenTimeMs: number | null;
  lastOpenTimeStr: string | null;
  hoursSinceLastOpen: number | null;
  daysSinceLastOpen: number | null;
  lastFillTimeMs: number | null;
  lastFillTimeStr: string | null;
  hoursSinceLastFill: number | null;
  daysSinceLastFill: number | null;
}

export interface PortfolioCycleStat {
  totalFills: number;
  openClustersCount: number;
  avgIntervalHours: number | null;
  avgIntervalDays: number | null;
  medIntervalHours: number | null;
  medIntervalDays: number | null;
  maxIntervalHours: number | null;
  maxIntervalDays: number | null;
  lastOpenTimeMs: number | null;
  lastOpenTimeStr: string | null;
  hoursSinceLastOpen: number | null;
  daysSinceLastOpen: number | null;
}

export interface DailyReportLeaderItem {
  address: string;
  name: string;
  weightPct: number;
  liveEquity: number | null;
  inflow24h: number | null;
  tradesPast24h: number;
  opensPast24h: number;
  closesPast24h: number;
  daysSinceLastOpen: number | null;
  lastOpenTimeStr: string | null;
  positionsDesc: string;
}

export interface DailyReportData {
  id: string; // e.g. "daily-2026-12-18"
  dateStr: string; // "2026-12-18"
  createdAtMs: number;
  createdAtStr: string; // "2026-12-18 09:00:00"
  mode: 'LIVE' | 'DRY_RUN' | 'UNCONFIGURED';
  uptime: string;
  account: {
    configured: boolean;
    equity: number | null;
    upnl: number | null;
    leverage: number | null;
    positionCount: number;
    notional: number | null;
    positionsSummary: string;
  };
  leaders: DailyReportLeaderItem[];
  stats24h: {
    totalLeaderFills24h: number;
    totalLeaderOpens24h: number;
    executedCopiesCount: number;
    queuedDustCount: number;
    skippedCount: number;
    failedCount: number;
    totalCopyVolumeUsd: number;
    avgSlippageVsLeaderBps: number | null;
  };
  diagnosticConclusion: string;
  notifiedChannels?: {
    /** True only when the Telegram channel was actually delivered. */
    telegram?: boolean;
    /** True only when at least one configured webhook was actually delivered. */
    webhook?: boolean;
    attempted?: boolean;
    delivered?: boolean;
    results?: NotificationDeliveryResult[];
    message?: string;
  };
}

export interface NotificationDeliveryResult {
  channel: 'telegram' | 'webhook';
  configured: boolean;
  delivered: boolean;
  httpStatus?: number;
  error?: string;
}

const DEFAULT_CLUSTER_GAP_MS = 5 * 60 * 1000;

export function isMorning9Am(
  date: Date,
  timeZone = 'Asia/Shanghai'
): { is9Am: boolean; datePart: string; hour: number } {
  const dateStr = date.toLocaleString('en-CA', { timeZone, hour12: false });
  const [datePart, timePart] = dateStr.split(',').map((s) => s.trim());
  const hour = Number((timePart ?? '0').split(':')[0]);
  return {
    is9Am: hour === 9,
    datePart: datePart || date.toISOString().slice(0, 10),
    hour,
  };
}

export function formatTz8Second(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '--';
  const d = new Date(ms + 8 * 3600 * 1000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  const ss = String(d.getUTCSeconds()).padStart(2, '0');
  return `${y}-${m}-${day} ${hh}:${mm}:${ss}`;
}

export function isOpenFill(fill: Pick<RawFillInput, 'dir' | 'side' | 'startPosition'>): boolean {
  const dir = String(fill.dir ?? '');
  if (dir.includes('Open') || dir.includes('>')) return true;
  if (dir.includes('Close') || dir.toLowerCase().includes('settlement')) return false;
  const startPos = Number(fill.startPosition ?? 0) || 0;
  if (fill.side === 'B') return startPos >= 0;
  if (fill.side === 'A') return startPos <= 0;
  return false;
}

export function clusterTimestamps(timesMs: number[], gapMs = DEFAULT_CLUSTER_GAP_MS): number[] {
  if (timesMs.length === 0) return [];
  const sorted = [...timesMs].filter((t) => Number.isFinite(t) && t > 0).sort((a, b) => a - b);
  if (sorted.length === 0) return [];
  const clusters: number[] = [sorted[0]];
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i] - sorted[i - 1] > gapMs) {
      clusters.push(sorted[i]);
    }
  }
  return clusters;
}

function summarizeClusterIntervals(clusters: number[]): {
  avgHours: number | null;
  medHours: number | null;
  maxHours: number | null;
} {
  if (clusters.length < 2) {
    return { avgHours: null, medHours: null, maxHours: null };
  }
  const gapsHours: number[] = [];
  for (let i = 1; i < clusters.length; i++) {
    gapsHours.push((clusters[i] - clusters[i - 1]) / 3600_000);
  }
  const avg = gapsHours.reduce((s, x) => s + x, 0) / gapsHours.length;
  const sorted = [...gapsHours].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const med = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  const max = sorted[sorted.length - 1];
  return {
    avgHours: Number(avg.toFixed(1)),
    medHours: Number(med.toFixed(1)),
    maxHours: Number(max.toFixed(1)),
  };
}

export function computeLeaderCycleStat(
  address: string,
  name: string,
  fills: Pick<RawFillInput, 'time' | 'dir' | 'side' | 'startPosition'>[],
  nowMs = Date.now(),
  clusterGapMs = DEFAULT_CLUSTER_GAP_MS
): LeaderCycleStat {
  const validFills = fills.filter((f) => Number.isFinite(f.time) && f.time > 0);
  const openTimes = validFills.filter((f) => isOpenFill(f)).map((f) => f.time);
  const openClusters = clusterTimestamps(openTimes, clusterGapMs);
  const intervals = summarizeClusterIntervals(openClusters);

  const lastOpenTimeMs = openClusters.length > 0 ? openClusters[openClusters.length - 1] : null;
  const hoursSinceLastOpen =
    lastOpenTimeMs !== null ? Number((Math.max(0, nowMs - lastOpenTimeMs) / 3600_000).toFixed(1)) : null;
  const daysSinceLastOpen =
    hoursSinceLastOpen !== null ? Number((hoursSinceLastOpen / 24).toFixed(1)) : null;

  let lastFillTimeMs: number | null = null;
  for (const f of validFills) {
    if (lastFillTimeMs === null || f.time > lastFillTimeMs) {
      lastFillTimeMs = f.time;
    }
  }
  const hoursSinceLastFill =
    lastFillTimeMs !== null ? Number((Math.max(0, nowMs - lastFillTimeMs) / 3600_000).toFixed(1)) : null;
  const daysSinceLastFill =
    hoursSinceLastFill !== null ? Number((hoursSinceLastFill / 24).toFixed(1)) : null;

  return {
    address,
    name,
    totalFills: validFills.length,
    openClustersCount: openClusters.length,
    avgIntervalHours: intervals.avgHours,
    avgIntervalDays: intervals.avgHours !== null ? Number((intervals.avgHours / 24).toFixed(2)) : null,
    medIntervalHours: intervals.medHours,
    medIntervalDays: intervals.medHours !== null ? Number((intervals.medHours / 24).toFixed(2)) : null,
    maxIntervalHours: intervals.maxHours,
    maxIntervalDays: intervals.maxHours !== null ? Number((intervals.maxHours / 24).toFixed(2)) : null,
    lastOpenTimeMs,
    lastOpenTimeStr: lastOpenTimeMs !== null ? formatTz8Second(lastOpenTimeMs) : null,
    hoursSinceLastOpen,
    daysSinceLastOpen,
    lastFillTimeMs,
    lastFillTimeStr: lastFillTimeMs !== null ? formatTz8Second(lastFillTimeMs) : null,
    hoursSinceLastFill,
    daysSinceLastFill,
  };
}

export function computePortfolioCycleStat(
  leaderFillsList: Pick<RawFillInput, 'time' | 'dir' | 'side' | 'startPosition'>[][],
  nowMs = Date.now(),
  clusterGapMs = DEFAULT_CLUSTER_GAP_MS
): PortfolioCycleStat {
  let totalFills = 0;
  const allOpenTimes: number[] = [];
  for (const fills of leaderFillsList) {
    const valid = fills.filter((f) => Number.isFinite(f.time) && f.time > 0);
    totalFills += valid.length;
    for (const f of valid) {
      if (isOpenFill(f)) {
        allOpenTimes.push(f.time);
      }
    }
  }
  const openClusters = clusterTimestamps(allOpenTimes, clusterGapMs);
  const intervals = summarizeClusterIntervals(openClusters);
  const lastOpenTimeMs = openClusters.length > 0 ? openClusters[openClusters.length - 1] : null;
  const hoursSinceLastOpen =
    lastOpenTimeMs !== null ? Number((Math.max(0, nowMs - lastOpenTimeMs) / 3600_000).toFixed(1)) : null;
  const daysSinceLastOpen =
    hoursSinceLastOpen !== null ? Number((hoursSinceLastOpen / 24).toFixed(1)) : null;

  return {
    totalFills,
    openClustersCount: openClusters.length,
    avgIntervalHours: intervals.avgHours,
    avgIntervalDays: intervals.avgHours !== null ? Number((intervals.avgHours / 24).toFixed(2)) : null,
    medIntervalHours: intervals.medHours,
    medIntervalDays: intervals.medHours !== null ? Number((intervals.medHours / 24).toFixed(2)) : null,
    maxIntervalHours: intervals.maxHours,
    maxIntervalDays: intervals.maxHours !== null ? Number((intervals.maxHours / 24).toFixed(2)) : null,
    lastOpenTimeMs,
    lastOpenTimeStr: lastOpenTimeMs !== null ? formatTz8Second(lastOpenTimeMs) : null,
    hoursSinceLastOpen,
    daysSinceLastOpen,
  };
}

export function buildDailyDiagnosticConclusion(params: {
  mode: 'LIVE' | 'DRY_RUN' | 'UNCONFIGURED';
  wsConnected: boolean;
  leaders: DailyReportLeaderItem[];
  stats24h: DailyReportData['stats24h'];
}): string {
  const { mode, wsConnected, leaders, stats24h } = params;
  const wsDesc =
    mode === 'UNCONFIGURED'
      ? '尚未绑定主钱包，仅监控公开链上数据'
      : wsConnected
        ? 'WebSocket 实时推送与 12s REST 巡检双通道运行正常'
        : '12s REST 兜底轮询正常运转中（WebSocket 重连保护）';

  if (stats24h.totalLeaderOpens24h === 0 && stats24h.totalLeaderFills24h === 0) {
    const validDays = leaders
      .map((l) => l.daysSinceLastOpen)
      .filter((d): d is number => d !== null && Number.isFinite(d));
    const minDays = validDays.length > 0 ? Math.min(...validDays) : null;
    const quietHint =
      minDays !== null
        ? `（全组合最近一次链上开仓在 ${minDays.toFixed(1)} 天前）`
        : '';
    return `过去 24 小时全部 ${leaders.length} 位大神链上均无新开仓成交${quietHint}，未开仓属于巨鲸自身空仓/观望节奏，非系统漏单；${wsDesc}。`;
  }

  if (stats24h.totalLeaderOpens24h === 0 && stats24h.totalLeaderFills24h > 0) {
    return `过去 24 小时大神链上共有 ${stats24h.totalLeaderFills24h} 笔成交，但全部为减仓/平仓单，无新开仓；我方跟单执行 ${stats24h.executedCopiesCount} 次，拦截/跳过 ${stats24h.skippedCount} 次；${wsDesc}。`;
  }

  if (mode === 'UNCONFIGURED') {
    return `过去 24 小时大神链上发生 ${stats24h.totalLeaderOpens24h} 次开仓（共 ${stats24h.totalLeaderFills24h} 笔成交），但本控制台尚未绑定主钱包地址，仅记录观察未跟单。`;
  }

  return `过去 24 小时大神链上开仓 ${stats24h.totalLeaderOpens24h} 次（总成交 ${stats24h.totalLeaderFills24h} 笔）：我方成交 ${stats24h.executedCopiesCount} 次，蓄水池攒单(<$10.5) ${stats24h.queuedDustCount} 次，跳过/风控拦截 ${stats24h.skippedCount} 次，异常/拒单 ${stats24h.failedCount} 次；${wsDesc}。`;
}

export function formatDailyReportText(report: DailyReportData): string {
  const modeLabel =
    report.mode === 'LIVE'
      ? '实盘跟单 (LIVE)'
      : report.mode === 'DRY_RUN'
        ? '模拟演习 (DRY_RUN)'
        : '只读监控 (未配置钱包)';

  const lines: string[] = [
    `📊【HL跟单控制台 · 每日晨报】`,
    `⏰ 时间: ${report.createdAtStr} (UTC+8)`,
    `⚙️ 模式: ${modeLabel} | 运行: ${report.uptime}`,
  ];

  if (report.account.configured && report.account.equity !== null) {
    const pnlSign = (report.account.upnl ?? 0) >= 0 ? '+' : '';
    lines.push(
      `💰 账户净值: $${report.account.equity.toFixed(2)} | 浮动盈亏: ${pnlSign}$${(
        report.account.upnl ?? 0
      ).toFixed(2)}`,
      `📈 有效杠杆: ${(report.account.leverage ?? 0).toFixed(2)}x | 持仓: ${
        report.account.positionCount
      }个 ($${(report.account.notional ?? 0).toFixed(2)})`
    );
    if (report.account.positionsSummary) {
      lines.push(`🔍 当前仓位: ${report.account.positionsSummary}`);
    }
  } else {
    lines.push(`💰 账户状态: 未连接主钱包或只读观察`);
  }

  lines.push('', `【${report.leaders.length}位跟单巨鲸 · 24h动态与开仓间隔】`);
  for (const l of report.leaders) {
    const daysStr =
      l.daysSinceLastOpen !== null ? `${l.daysSinceLastOpen.toFixed(1)}天前开仓` : '暂无开仓记录';
    const trade24h =
      l.tradesPast24h === 0
        ? '24h无新成交'
        : `24h成交${l.tradesPast24h}笔(开${l.opensPast24h}/平${l.closesPast24h})`;
    const eqStr = l.liveEquity !== null ? `净值$${Math.round(l.liveEquity).toLocaleString()}` : '';
    lines.push(`• [${l.name}] (${(l.weightPct * 100).toFixed(0)}%配额 ${eqStr})`);
    lines.push(`  └ 动态: ${trade24h} | 距离上次: ${daysStr} | 持仓: ${l.positionsDesc || '空仓'}`);
  }

  lines.push('', '【跟单系统执行与对账 (过去24h)】');
  lines.push(
    `• 大神链上总开仓: ${report.stats24h.totalLeaderOpens24h}次 | 巨鲸总填单: ${report.stats24h.totalLeaderFills24h}笔`,
    `• 我方执行成交: ${report.stats24h.executedCopiesCount}次 | 蓄水池攒单(<$10.5): ${report.stats24h.queuedDustCount}次 | 拦截/跳过: ${report.stats24h.skippedCount}次`,
    `• 综合滑点: ${
      report.stats24h.avgSlippageVsLeaderBps !== null
        ? `${report.stats24h.avgSlippageVsLeaderBps >= 0 ? '+' : ''}${
            report.stats24h.avgSlippageVsLeaderBps
          } bps`
        : '--'
    } | 跟单总额: $${report.stats24h.totalCopyVolumeUsd.toFixed(2)}`
  );

  lines.push('', '【诊断结论】', `📌 ${report.diagnosticConclusion}`);

  return lines.join('\n');
}

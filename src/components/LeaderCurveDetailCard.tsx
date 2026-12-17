import { useCallback, useId, useMemo, useState } from 'react';
import {
  ArrowDownRight,
  ArrowUpRight,
  ChevronDown,
  ChevronUp,
  Eye,
  EyeOff,
  X,
} from 'lucide-react';
import {
  clusterLedgerEventsForChart,
  formatUtc8Date,
  interpolateValueAt,
  type ClusteredChartCashflow,
  type Leader1yStats,
  type LeaderCashflowEvent,
} from '../engine/performanceCurve';
import type { LeaderTradeReplayStats } from '../engine/tradeReplay';
import { fmtSignedUsd, fmtUsd } from '../utils/format';

export type LeaderViewMode = 'replay' | 'bot' | 'pnl' | 'raw';

interface UnifiedChartPoint {
  t: number;
  date: string;
  val: number;
  dd: number;
  av: number;
  pnl: number;
  dpnl: number;
  flow: number;
  fillsCount?: number;
  ordersCount?: number;
  copyVolumeUsd?: number;
  cumFeeAndSlipUsd?: number;
  grossReturnPct?: number;
}

interface LeaderCurveDetailCardProps {
  leader: Leader1yStats;
  replay?: LeaderTradeReplayStats;
  color: string;
  role: string;
  weightPct: number;
  viewMode: LeaderViewMode;
  globalMinT: number;
  globalMaxT: number;
  useOwnTimeDomain?: boolean;
  rangeTag?: 'all' | '1y' | '90d' | '30d';
}

function formatCompactPct(val: number): string {
  const sign = val > 0 ? '+' : '';
  if (Math.abs(val) >= 1000) {
    return `${sign}${val.toLocaleString('en-US', { maximumFractionDigits: 0 })}%`;
  }
  return `${sign}${val.toFixed(1)}%`;
}

function formatAxisValue(val: number, unit: 'pct' | 'usd'): string {
  if (unit === 'usd') {
    const sign = val < 0 ? '-' : '';
    const abs = Math.abs(val);
    if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(2)}M`;
    if (abs >= 10_000) return `${sign}$${(abs / 1_000).toFixed(1)}k`;
    return `${sign}$${Math.round(abs).toLocaleString('en-US')}`;
  }
  return formatCompactPct(val);
}

function formatCompactUsdSigned(val: number): string {
  if (Math.abs(val) < 0.5) return '$0';
  const sign = val >= 0 ? '+' : '-';
  const abs = Math.abs(val);
  if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 10_000) return `${sign}$${(abs / 1_000).toFixed(1)}k`;
  if (abs >= 1_000) return `${sign}$${(abs / 1_000).toFixed(2)}k`;
  return `${sign}$${Math.round(abs).toLocaleString('en-US')}`;
}

function formatShortFlowTag(c: ClusteredChartCashflow): string {
  const abs = Math.abs(c.netSignedUsd);
  const mag =
    abs >= 1_000_000
      ? `$${(abs / 1_000_000).toFixed(2)}M`
      : abs >= 10_000
        ? `$${(abs / 1_000).toFixed(0)}k`
        : abs >= 1_000
          ? `$${(abs / 1_000).toFixed(1)}k`
          : `$${Math.round(abs)}`;
  const prefix = c.direction === 'in' ? '充+' : '提-';
  return c.events.length > 1 ? `${prefix}${mag} (${c.events.length})` : `${prefix}${mag}`;
}

export function LeaderCurveDetailCard({
  leader,
  replay,
  color,
  role,
  weightPct,
  viewMode,
  globalMinT,
  globalMaxT,
  useOwnTimeDomain = true,
  rangeTag = 'all',
}: LeaderCurveDetailCardProps) {
  const gradId = useId();
  const clipId = useId();
  const ddGradId = useId();

  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [useLogScale, setUseLogScale] = useState<boolean>(false);
  const [showCashflows, setShowCashflows] = useState<boolean>(true);
  const [hoveredClusterId, setHoveredClusterId] = useState<string | null>(null);
  const [pinnedEventId, setPinnedEventId] = useState<string | null>(null);
  const [cashflowFilter, setCashflowFilter] = useState<'all' | 'in' | 'out'>('all');
  const [showAllCashflows, setShowAllCashflows] = useState<boolean>(false);

  const ledgerEvents = leader.ledgerEvents ?? [];
  const monthlyStats = leader.monthlyStats ?? [];

  const isReplayActive =
    viewMode === 'replay' && Boolean(replay && replay.dailyPoints.length > 1);

  const chartPts: UnifiedChartPoint[] = useMemo(() => {
    if (isReplayActive && replay) {
      return replay.dailyPoints.map((dp) => ({
        t: dp.t,
        date: dp.date,
        val: dp.netCopyReturnPct,
        dd: dp.netCopyDrawdownPct,
        av: Math.max(0, replay.allocatedUsd + dp.cumNetCopyPnlUsd),
        pnl: dp.cumNetCopyPnlUsd,
        dpnl: dp.netCopyPnlUsd,
        flow: 0,
        fillsCount: dp.fillsCount,
        ordersCount: dp.ordersCount,
        copyVolumeUsd: dp.copyVolumeUsd,
        cumFeeAndSlipUsd: dp.cumCopyFeeUsd + dp.cumCopySlippageUsd,
        grossReturnPct: dp.grossReturnPct,
      }));
    }
    return leader.points.map((p) => ({
      t: p.t,
      date: p.date,
      val:
        viewMode === 'pnl'
          ? p.pnl
          : viewMode === 'raw'
            ? p.returnPct
            : p.botReturnPct,
      dd:
        viewMode === 'pnl'
          ? p.pnlDrawdownPct
          : viewMode === 'raw'
            ? p.drawdownPct
            : p.botDrawdownPct,
      av: p.av,
      pnl: p.pnl,
      dpnl: p.dpnl,
      flow: p.flow,
    }));
  }, [isReplayActive, replay, leader.points, viewMode]);

  const canUseLog = viewMode !== 'pnl';
  const effectiveLog = canUseLog && useLogScale;

  const getVal = useCallback((p: UnifiedChartPoint): number => p.val, []);
  const getDd = useCallback((p: UnifiedChartPoint): number => p.dd, []);

  const headlineReturn = isReplayActive && replay
    ? formatCompactPct(replay.netCopyReturnPct)
    : viewMode === 'pnl'
      ? fmtSignedUsd(leader.netPnl1yUsd)
      : formatCompactPct(viewMode === 'raw' ? leader.return1yPct : leader.botReturn1yPct);

  const headlinePositive = isReplayActive && replay
    ? replay.netCopyReturnPct >= 0
    : viewMode === 'pnl'
      ? leader.netPnl1yUsd >= 0
      : (viewMode === 'raw' ? leader.return1yPct : leader.botReturn1yPct) >= 0;

  const headlineDd = isReplayActive && replay
    ? `-${replay.netCopyMaxDrawdownPct.toFixed(1)}%`
    : viewMode === 'pnl'
      ? `${leader.maxPnlDrawdownPct.toFixed(1)}%`
      : `-${(viewMode === 'raw' ? leader.maxDrawdownPct : leader.botMaxDrawdownPct).toFixed(1)}%`;

  // Compute chart geometry + cashflow annotation layout
  const geom = useMemo(() => {
    const width = 1000;
    const ddH = 88;
    const padL = 78;
    const padR = 26;
    const padB = 30;
    const innerW = width - padL - padR;

    if (chartPts.length === 0) {
      return {
        width,
        mainH: 300,
        ddH,
        padL,
        padR,
        padT: 22,
        padB,
        innerW,
        innerH: 248,
        tStart: globalMinT,
        tEnd: globalMaxT,
        coords: [] as { x: number; y: number; pt: UnifiedChartPoint; val: number }[],
        linePath: '',
        areaPath: '',
        yTicks: [] as number[],
        xTicks: [] as { x: number; label: string; anchor: 'start' | 'middle' | 'end' }[],
        zeroY: 160,
        showZeroLine: false,
        toX: () => padL,
        toY: () => 160,
        ddPath: '',
        ddArea: '',
        ddMin: -20,
        ddTop: 10,
        ddInnerH: 56,
        clusters: [] as (ClusteredChartCashflow & {
          cx: number;
          cy: number;
          tagX: number;
          tagY: number;
          tagW: number;
          tagText: string;
        })[],
        minorDots: [] as { t: number; direction: 'in' | 'out'; cx: number; cy: number }[],
      };
    }

    const tMin = useOwnTimeDomain ? chartPts[0].t : Math.min(globalMinT, chartPts[0].t);
    const tMax = useOwnTimeDomain
      ? chartPts[chartPts.length - 1].t
      : Math.max(globalMaxT, chartPts[chartPts.length - 1].t);
    const tSpan = Math.max(1, tMax - tMin);
    const toX = (t: number) => padL + ((t - tMin) / tSpan) * innerW;

    const clusterFloorT = useOwnTimeDomain ? tMin - 10 * 86400_000 : tMin;
    const rawClusters = clusterLedgerEventsForChart(ledgerEvents, clusterFloorT, tMax, {
      minEventUsd: 500,
      minClusterUsd: 1000,
      maxLabels: 10,
    });

    // Compute collision-free tag lanes first so padT expands dynamically only when needed
    const laneYs = [12, 31, 50, 69, 88];
    const laneLastRight = laneYs.map(() => -Infinity);
    let maxUsedLane = -1;
    const preClusters = rawClusters.map((c) => {
      const clampedT = Math.max(tMin, Math.min(tMax, c.t));
      const cx = toX(clampedT);
      const tagText = formatShortFlowTag(c);
      const tagW = Math.max(60, Math.round(tagText.length * 6.8 + 18));
      let tagX = Math.max(padL + tagW / 2, Math.min(width - padR - tagW / 2, cx));
      const leftEdge = tagX - tagW / 2;

      let chosenLane = 0;
      let placed = false;
      for (let lane = 0; lane < laneYs.length; lane++) {
        if (leftEdge >= laneLastRight[lane] + 10) {
          chosenLane = lane;
          placed = true;
          break;
        }
      }
      if (!placed) {
        chosenLane = laneLastRight.reduce(
          (best, rightVal, idx) => (rightVal < laneLastRight[best] ? idx : best),
          0
        );
        // Nudge label cleanly right of previous tag on that lane within plot bounds
        tagX = Math.min(
          width - padR - tagW / 2,
          Math.max(tagX, laneLastRight[chosenLane] + 10 + tagW / 2)
        );
      }
      laneLastRight[chosenLane] = tagX + tagW / 2;
      if (chosenLane > maxUsedLane) maxUsedLane = chosenLane;

      return {
        ...c,
        cx,
        tagX,
        tagY: laneYs[chosenLane],
        tagW,
        tagText,
      };
    });

    const hasAnnotationBand = showCashflows && preClusters.length > 0;
    const padT = hasAnnotationBand
      ? Math.max(44, 22 + (maxUsedLane + 1) * 19)
      : 22;
    const innerH = 242;
    const mainH = padT + innerH + padB;

    const transformVal = (v: number): number => {
      if (!effectiveLog) return v;
      return Math.log10(Math.max(0.05, 1 + v / 100));
    };

    const vals = chartPts.map(getVal);
    const actualMin = Math.min(...vals);
    const rawMin = Math.min(0, actualMin);
    const defaultMax = viewMode === 'pnl' ? 1000 : 10;
    const rawMax = Math.max(defaultMax, ...vals);

    const tMinY = transformVal(rawMin);
    const tMaxY = transformVal(rawMax);
    const tSpanY = tMaxY - tMinY || 1;
    let yLo = tMinY - tSpanY * 0.06;
    if (!effectiveLog) {
      if (actualMin >= 0) {
        yLo = 0;
      } else {
        yLo =
          rawMin -
          Math.min(
            tSpanY * 0.06,
            Math.abs(actualMin) * 0.15 + (viewMode === 'pnl' ? Math.max(100, tSpanY * 0.01) : 0.8)
          );
      }
    }
    const yHi = tMaxY + tSpanY * 0.08;

    const toY = (v: number) => {
      const tv = transformVal(v);
      return padT + ((yHi - tv) / (yHi - yLo)) * innerH;
    };

    const zeroY = toY(0);
    const baselineY = Math.max(padT, Math.min(padT + innerH, zeroY));
    const showZeroLine =
      zeroY > padT + 4 && zeroY < padT + innerH - 4 && (viewMode === 'pnl' ? true : yLo < -1e-6);

    const coords = chartPts.map((p) => {
      const val = getVal(p);
      return { x: toX(p.t), y: toY(val), pt: p, val };
    });

    const linePath = coords
      .map((c, i) => `${i === 0 ? 'M' : 'L'}${c.x.toFixed(1)},${c.y.toFixed(1)}`)
      .join(' ');
    const areaPath =
      coords.length > 1
        ? `${linePath} L${coords[coords.length - 1].x.toFixed(1)},${baselineY.toFixed(1)} L${coords[0].x.toFixed(1)},${baselineY.toFixed(1)} Z`
        : '';

    const yTicks: number[] = [];
    for (let k = 0; k < 5; k++) {
      const frac = k / 4;
      const tv = yHi - frac * (yHi - yLo);
      if (effectiveLog) {
        yTicks.push((Math.pow(10, tv) - 1) * 100);
      } else {
        yTicks.push(tv);
      }
    }

    const xTicks: { x: number; label: string; anchor: 'start' | 'middle' | 'end' }[] = [
      0, 0.2, 0.4, 0.6, 0.8, 1,
    ].map((frac) => ({
      x: padL + frac * innerW,
      label: formatUtc8Date(tMin + frac * tSpan),
      anchor: frac === 0 ? 'start' : frac === 1 ? 'end' : 'middle',
    }));

    // Drawdown sub-chart
    const dds = chartPts.map(getDd);
    const ddMax = Math.max(5, ...dds);
    const ddTop = 10;
    const ddInnerH = ddH - 24;
    const toDdY = (ddPct: number) => ddTop + (Math.max(0, ddPct) / ddMax) * ddInnerH;
    const ddCoords = chartPts.map((p) => ({ x: toX(p.t), y: toDdY(getDd(p)) }));
    const ddPath = ddCoords
      .map((c, i) => `${i === 0 ? 'M' : 'L'}${c.x.toFixed(1)},${c.y.toFixed(1)}`)
      .join(' ');
    const ddArea =
      ddCoords.length > 1
        ? `M${ddCoords[0].x.toFixed(1)},${ddTop} ${ddCoords
            .map((c) => `L${c.x.toFixed(1)},${c.y.toFixed(1)}`)
            .join(' ')} L${ddCoords[ddCoords.length - 1].x.toFixed(1)},${ddTop} Z`
        : '';

    // Attach interpolated y-coordinates now that toY & padT are finalized
    const valSeries = chartPts.map((p) => ({ t: p.t, val: getVal(p) }));
    const positionedClusters = preClusters.map((c) => {
      const interpVal = interpolateValueAt(valSeries, c.t);
      return {
        ...c,
        cy: toY(interpVal),
      };
    });

    // Subtle dots on the line for any interval with net cashflow not represented by a cluster label
    const clusterTimes = rawClusters.map((c) => c.t);
    const minorDots =
      ledgerEvents.length > 0
        ? ledgerEvents
            .filter(
              (ev) =>
                ev.t >= clusterFloorT &&
                ev.t <= tMax &&
                ev.amountUsd >= 200 &&
                !clusterTimes.some((ct) => Math.abs(ct - ev.t) < 2 * 86400_000)
            )
            .slice(0, 30)
            .map((ev) => ({
              t: ev.t,
              direction: ev.direction,
              cx: toX(Math.max(tMin, Math.min(tMax, ev.t))),
              cy: toY(interpolateValueAt(valSeries, ev.t)),
            }))
        : chartPts
            .filter((p, idx) => idx > 0 && Math.abs(p.flow) >= 2000)
            .map((p) => ({
              t: p.t,
              direction: (p.flow >= 0 ? 'in' : 'out') as 'in' | 'out',
              cx: toX(p.t),
              cy: toY(getVal(p)),
            }));

    return {
      width,
      mainH,
      ddH,
      padL,
      padR,
      padT,
      padB,
      innerW,
      innerH,
      tStart: tMin,
      tEnd: tMax,
      coords,
      linePath,
      areaPath,
      yTicks,
      xTicks,
      zeroY,
      showZeroLine,
      toX,
      toY,
      ddPath,
      ddArea,
      ddMin: -ddMax,
      ddTop,
      ddInnerH,
      clusters: positionedClusters,
      minorDots,
    };
  }, [chartPts, ledgerEvents, globalMinT, globalMaxT, useOwnTimeDomain, showCashflows, effectiveLog, getVal, getDd, viewMode]);

  const activePoint =
    hoverIdx !== null && geom.coords[hoverIdx]
      ? geom.coords[hoverIdx]
      : geom.coords.length > 0
        ? geom.coords[geom.coords.length - 1]
        : null;

  // Determine active highlighted cashflow (either pinned single event, or hovered cluster)
  const pinnedEvent: LeaderCashflowEvent | null = useMemo(() => {
    if (!pinnedEventId) return null;
    return ledgerEvents.find((ev) => ev.id === pinnedEventId) ?? null;
  }, [ledgerEvents, pinnedEventId]);

  const activeCluster = useMemo(() => {
    if (hoveredClusterId) {
      return geom.clusters.find((c) => c.id === hoveredClusterId) ?? null;
    }
    if (pinnedEvent) {
      return (
        geom.clusters.find((c) => c.events.some((ev) => ev.id === pinnedEvent.id)) ?? null
      );
    }
    return null;
  }, [geom.clusters, hoveredClusterId, pinnedEvent]);

  const focusEventX = pinnedEvent
    ? geom.toX(Math.max(geom.tStart, Math.min(geom.tEnd, pinnedEvent.t)))
    : activeCluster
      ? activeCluster.cx
      : null;

  const spanDays =
    chartPts.length > 1
      ? Math.max(1, Math.round((chartPts[chartPts.length - 1].t - chartPts[0].t) / 86400_000))
      : 1;
  const periodWord =
    rangeTag === 'all'
      ? '全周期'
      : rangeTag === '30d'
        ? '30天'
        : rangeTag === '90d'
          ? '90天'
          : '1年';

  const filteredLedgerEvents = useMemo(() => {
    const base =
      cashflowFilter === 'all'
        ? ledgerEvents
        : ledgerEvents.filter((ev) => ev.direction === cashflowFilter);
    return base;
  }, [ledgerEvents, cashflowFilter]);

  const displayedLedgerEvents = useMemo(() => {
    if (showAllCashflows || filteredLedgerEvents.length <= 12) {
      return filteredLedgerEvents;
    }
    // Show top 12 largest events sorted chronologically so key deposits/withdrawals are immediately visible
    return [...filteredLedgerEvents]
      .sort((a, b) => b.amountUsd - a.amountUsd)
      .slice(0, 12)
      .sort((a, b) => a.t - b.t);
  }, [filteredLedgerEvents, showAllCashflows]);

  const inCount = ledgerEvents.filter((e) => e.direction === 'in').length;
  const outCount = ledgerEvents.filter((e) => e.direction === 'out').length;
  const maxMonthAbsPnl = Math.max(1000, ...monthlyStats.map((m) => Math.abs(m.pnlUsd)));

  // Date when max drawdown happened
  const maxDdPoint = useMemo(() => {
    if (chartPts.length === 0) return null;
    let best = chartPts[0];
    let bestVal = getDd(best);
    for (const p of chartPts) {
      const dd = getDd(p);
      if (dd > bestVal) {
        bestVal = dd;
        best = p;
      }
    }
    return best;
  }, [chartPts, getDd]);

  const handleSelectLedgerEvent = (ev: LeaderCashflowEvent) => {
    if (pinnedEventId === ev.id) {
      setPinnedEventId(null);
      return;
    }
    setPinnedEventId(ev.id);
    // Also snap curve crosshair to closest point in time
    if (chartPts.length > 0) {
      let bestIdx = 0;
      let bestDiff = Infinity;
      for (let i = 0; i < chartPts.length; i++) {
        const diff = Math.abs(chartPts[i].t - ev.t);
        if (diff < bestDiff) {
          bestDiff = diff;
          bestIdx = i;
        }
      }
      setHoverIdx(bestIdx);
    }
  };

  return (
    <article
      className="bg-[#101622] border border-white/10 rounded-xl p-5 md:p-6 space-y-5"
      data-testid={`leader-curve-card-${leader.address.slice(0, 6)}`}
    >
      {/* Top Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2.5">
            <span
              className="w-3 h-3 rounded-sm shrink-0"
              style={{ backgroundColor: color }}
              aria-hidden="true"
            />
            <h4 className="text-base md:text-lg font-semibold text-white truncate">
              {leader.name}
            </h4>
          </div>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-400 mt-1 font-mono tabular-nums">
            <span className="font-sans text-slate-300">{role}</span>
            <span aria-hidden="true" className="text-slate-600">·</span>
            <span>当前跟仓配比 {weightPct.toFixed(0)}%</span>
            <span aria-hidden="true" className="text-slate-600">·</span>
            {isReplayActive && replay ? (
              <>
                <span className="text-emerald-300">
                  逐笔回放 {replay.totalFills.toLocaleString()} 笔 ({replay.totalOrders.toLocaleString()} 单)
                </span>
                <span aria-hidden="true" className="text-slate-600">·</span>
                <span>
                  {replay.firstFillDate} ~ {replay.lastFillDate}（共 {spanDays} 天 · 活跃 {replay.activeDays} 天）
                </span>
              </>
            ) : (
              <>
                <span>高精度采样 {chartPts.length} 点</span>
                <span aria-hidden="true" className="text-slate-600">·</span>
                <span>
                  {leader.startDate} ~ {leader.endDate}（共 {spanDays} 天
                  {rangeTag === 'all' ? ' · 自第一笔交易起' : ''}）
                </span>
              </>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setShowCashflows((v) => !v)}
            className={`px-3 py-1.5 rounded-lg border text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap transition-colors ${
              showCashflows
                ? 'bg-emerald-500/12 border-emerald-500/35 text-emerald-300'
                : 'bg-[#090d14] border-white/10 text-slate-400 hover:text-white'
            }`}
          >
            {showCashflows ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}
            {showCashflows
              ? `充提标注已开启 (${ledgerEvents.length} 笔)`
              : `已隐藏充提标注`}
          </button>

          {canUseLog && (
            <button
              type="button"
              onClick={() => setUseLogScale((v) => !v)}
              className={`px-3 py-1.5 rounded-lg border text-xs font-medium whitespace-nowrap transition-colors ${
                useLogScale
                  ? 'bg-blue-600/20 border-blue-500/40 text-blue-300'
                  : 'bg-[#090d14] border-white/10 text-slate-300 hover:text-white'
              }`}
            >
              {useLogScale ? '对数坐标 (Log)' : '线性坐标'}
            </button>
          )}
        </div>
      </div>

      {/* 6-Metric Quantitative Strip */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-4 pb-4 border-b border-white/8">
        <div>
          <div className="text-xs text-slate-400">
            {isReplayActive
              ? `${periodWord}逐笔跟单净收益`
              : viewMode === 'pnl'
                ? `${periodWord}累计交易净利`
                : viewMode === 'raw'
                  ? `${periodWord}账户裸 TWR`
                  : `${periodWord}跟单映射收益`}
          </div>
          <div
            className={`text-xl font-bold font-mono tabular-nums mt-1 ${
              headlinePositive ? 'text-emerald-400' : 'text-red-400'
            }`}
          >
            {headlineReturn}
          </div>
          <div className="text-[11px] font-mono tabular-nums text-slate-400 mt-0.5">
            {isReplayActive && replay
              ? `毛收益 ${formatCompactPct(replay.grossReturnPct)} · 裸TWR ${formatCompactPct(leader.return1yPct)}`
              : viewMode === 'bot'
                ? `裸TWR ${formatCompactPct(leader.return1yPct)}`
                : `跟单映射 ${formatCompactPct(leader.botReturn1yPct)}`}
          </div>
        </div>

        <div>
          <div className="text-xs text-slate-400">区间最大回撤</div>
          <div className="text-xl font-bold font-mono tabular-nums text-red-400 mt-1">
            {headlineDd}
          </div>
          <div className="text-[11px] font-mono tabular-nums text-slate-400 mt-0.5">
            {isReplayActive && replay
              ? `零磨损毛回撤 -${replay.grossMaxDrawdownPct.toFixed(1)}%${maxDdPoint ? ` (${maxDdPoint.date.slice(5)})` : ''}`
              : `盈亏峰谷 ${formatCompactUsdSigned(-leader.maxPnlDrawdownUsd)}${maxDdPoint ? ` (${maxDdPoint.date.slice(5)})` : ''}`}
          </div>
        </div>

        <div>
          <div className="text-xs text-slate-400">当前净值 / 期初净值</div>
          <div className="text-xl font-bold font-mono tabular-nums text-white mt-1">
            {formatAxisValue(leader.endEquityUsd, 'usd')}
          </div>
          <div className="text-[11px] font-mono tabular-nums text-slate-400 mt-0.5">
            {isReplayActive && replay
              ? `配资 $${Math.round(replay.allocatedUsd).toLocaleString()} → $${Math.round(replay.allocatedUsd + replay.netCopyPnlUsd).toLocaleString()}`
              : `期初 ${formatAxisValue(leader.startEquityUsd, 'usd')} · 底线 ${formatAxisValue(leader.floorEquityUsd, 'usd')}`}
          </div>
        </div>

        <div>
          <div className="text-xs text-slate-400">
            {isReplayActive ? `${periodWord}跟单净盈亏` : `${periodWord}实盘净盈亏 / 胜率`}
          </div>
          <div
            className={`text-xl font-bold font-mono tabular-nums mt-1 ${
              (isReplayActive && replay ? replay.netCopyPnlUsd : leader.netPnl1yUsd) >= 0
                ? 'text-emerald-400'
                : 'text-red-400'
            }`}
          >
            {isReplayActive && replay
              ? formatCompactUsdSigned(replay.netCopyPnlUsd)
              : formatCompactUsdSigned(leader.netPnl1yUsd)}
          </div>
          <div className="text-[11px] font-mono tabular-nums text-slate-400 mt-0.5">
            {isReplayActive && replay
              ? `毛缩放 ${formatCompactUsdSigned(replay.grossScaledPnlUsd)} · 磨损 -$${(replay.copyFeesUsd + replay.copySlippageUsd).toFixed(1)}`
              : `胜率 ${viewMode === 'raw' ? leader.winRatePct : leader.botWinRatePct}% (${viewMode === 'raw' ? leader.positivePeriods : leader.botPositivePeriods}/${leader.totalPeriods} 期)`}
          </div>
        </div>

        <div>
          <div className="text-xs text-slate-400 flex items-center gap-1">
            <ArrowUpRight className="w-3.5 h-3.5 text-emerald-400" aria-hidden="true" />
            {periodWord}累计充值 / 转入
          </div>
          <div className="text-xl font-bold font-mono tabular-nums text-emerald-300 mt-1">
            +{fmtUsd(leader.totalInflow1yUsd, 0)}
          </div>
          <div className="text-[11px] font-mono tabular-nums text-slate-400 mt-0.5">
            {inCount} 笔转入记录
          </div>
        </div>

        <div>
          <div className="text-xs text-slate-400 flex items-center gap-1">
            <ArrowDownRight className="w-3.5 h-3.5 text-amber-400" aria-hidden="true" />
            {periodWord}累计提现 / 转出
          </div>
          <div className="text-xl font-bold font-mono tabular-nums text-amber-300 mt-1">
            -{fmtUsd(leader.totalOutflow1yUsd, 0)}
          </div>
          <div className="text-[11px] font-mono tabular-nums text-slate-400 mt-0.5">
            {outCount} 笔转出 · 净流 {formatCompactUsdSigned(leader.netFlow1yUsd)}
          </div>
        </div>
      </div>

      {/* 5-Item Fill-by-Fill Copy-Trading Replay Audit Strip */}
      {replay && replay.totalFills > 0 && (
        <div
          className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3 px-3.5 py-3 rounded-lg bg-[#090d14] border border-white/8 text-xs font-mono tabular-nums"
          data-testid={`leader-replay-audit-${leader.address.slice(0, 6)}`}
        >
          <div>
            <div className="text-[11px] font-sans text-slate-400">逐笔明细重放</div>
            <div className="text-sm font-semibold text-white mt-0.5">
              {replay.totalFills.toLocaleString()} 笔 / {replay.totalOrders.toLocaleString()} 单
            </div>
            <div className="text-[11px] text-slate-400 mt-0.5">
              大神成交 {formatAxisValue(replay.leaderTotalVolumeUsd, 'usd')}
            </div>
          </div>

          <div>
            <div className="text-[11px] font-sans text-slate-400">开平 Taker 占比</div>
            <div className="text-sm font-semibold text-blue-300 mt-0.5">
              总 {replay.takerVolumePct}%
            </div>
            <div className="text-[11px] text-slate-400 mt-0.5">
              开 {replay.openTakerVolumePct}% / 平 {replay.closeTakerVolumePct}%
            </div>
          </div>

          <div>
            <div className="text-[11px] font-sans text-slate-400">$10.5 门槛直通率</div>
            <div
              className={`text-sm font-semibold mt-0.5 ${
                replay.passRateVolumePct >= 90
                  ? 'text-emerald-300'
                  : replay.passRateVolumePct >= 75
                    ? 'text-amber-300'
                    : 'text-red-300'
              }`}
            >
              按单 {replay.passRateOrderPct}%
            </div>
            <div className="text-[11px] text-slate-400 mt-0.5">
              按额 {replay.passRateVolumePct}% · 漏 {replay.skippedSmallOrders} 单
            </div>
          </div>

          <div>
            <div className="text-[11px] font-sans text-slate-400">模拟跟单磨损</div>
            <div className="text-sm font-semibold text-amber-300 mt-0.5">
              -{fmtUsd(replay.copyFeesUsd + replay.copySlippageUsd, 1)}
            </div>
            <div className="text-[11px] text-slate-400 mt-0.5">
              费 {fmtUsd(replay.copyFeesUsd, 1)} + 滑 {fmtUsd(replay.copySlippageUsd, 1)}
            </div>
          </div>

          <div>
            <div className="text-[11px] font-sans text-slate-400">
              配资 {fmtUsd(replay.allocatedUsd, 0)} 实盘回放
            </div>
            <div
              className={`text-sm font-semibold mt-0.5 ${
                replay.netCopyPnlUsd >= 0 ? 'text-emerald-300' : 'text-red-300'
              }`}
            >
              {formatCompactUsdSigned(replay.netCopyPnlUsd)} ({formatCompactPct(replay.netCopyReturnPct)})
            </div>
            <div className="text-[11px] text-slate-400 mt-0.5">
              零磨损毛利 {formatCompactUsdSigned(replay.grossScaledPnlUsd)}
            </div>
          </div>
        </div>
      )}

      {/* Live Hover & Pinned Cashflow Inspector Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5 rounded-lg bg-[#090d14] border border-white/8 text-xs font-mono tabular-nums">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="text-slate-400">
            日期 <strong className="text-white">{activePoint?.pt.date ?? '--'}</strong>
          </span>
          <span aria-hidden="true" className="text-slate-600">·</span>
          <span>
            {isReplayActive ? '回放净收益 ' : viewMode === 'pnl' ? '累计盈亏 ' : '曲线收益 '}
            <strong
              className={
                activePoint && activePoint.val >= 0 ? 'text-emerald-400' : 'text-red-400'
              }
            >
              {activePoint
                ? viewMode === 'pnl'
                  ? fmtSignedUsd(activePoint.pt.pnl)
                  : formatCompactPct(activePoint.val)
                : '--'}
            </strong>
          </span>
          <span aria-hidden="true" className="text-slate-600">·</span>
          <span>
            {isReplayActive ? '模拟净值 ' : '当时净值 '}
            <strong className="text-slate-200">
              {activePoint ? fmtUsd(activePoint.pt.av, 0) : '--'}
            </strong>
          </span>
          <span aria-hidden="true" className="text-slate-600">·</span>
          <span>
            当时回撤{' '}
            <strong className="text-red-400">
              {activePoint ? `-${getDd(activePoint.pt).toFixed(1)}%` : '--'}
            </strong>
          </span>
          <span aria-hidden="true" className="text-slate-600">·</span>
          <span>
            {isReplayActive ? '当日净盈亏 ' : '本区间盈亏 '}
            <strong
              className={
                activePoint && activePoint.pt.dpnl >= 0 ? 'text-emerald-300' : 'text-red-300'
              }
            >
              {activePoint ? formatCompactUsdSigned(activePoint.pt.dpnl) : '--'}
            </strong>
          </span>
          {isReplayActive && activePoint && (
            <>
              <span aria-hidden="true" className="text-slate-600">·</span>
              <span className="text-slate-300">
                当日成交 {activePoint.pt.fillsCount ?? 0} 笔 · 跟单额{' '}
                {fmtUsd(activePoint.pt.copyVolumeUsd ?? 0, 0)} · 累计扣费+滑点{' '}
                {fmtUsd(activePoint.pt.cumFeeAndSlipUsd ?? 0, 1)}
              </span>
            </>
          )}
          {!isReplayActive && activePoint && Math.abs(activePoint.pt.flow) >= 500 && (
            <>
              <span aria-hidden="true" className="text-slate-600">·</span>
              <span className="text-amber-300">
                区间净充提 {formatCompactUsdSigned(activePoint.pt.flow)}
              </span>
            </>
          )}
        </div>

        {(pinnedEvent || activeCluster) && (
          <div className="flex flex-wrap items-center gap-2 text-[11px]">
            {pinnedEvent ? (
              <span
                className={
                  pinnedEvent.direction === 'in' ? 'text-emerald-300' : 'text-amber-300'
                }
              >
                定位 {pinnedEvent.dateTimeStr} · {pinnedEvent.label}{' '}
                {pinnedEvent.direction === 'in'
                  ? `+${fmtUsd(pinnedEvent.amountUsd)}`
                  : `-${fmtUsd(pinnedEvent.amountUsd)}`}{' '}
                ({pinnedEvent.token})
              </span>
            ) : activeCluster ? (
              <span
                className={
                  activeCluster.direction === 'in' ? 'text-emerald-300' : 'text-amber-300'
                }
              >
                {activeCluster.date} · {activeCluster.events.length}笔资金流动 · 净{' '}
                {formatCompactUsdSigned(activeCluster.netSignedUsd)}
                {activeCluster.totalInUsd > 0 && activeCluster.totalOutUsd > 0
                  ? ` (转入 +$${Math.round(activeCluster.totalInUsd).toLocaleString('en-US')} / 转出 -$${Math.round(activeCluster.totalOutUsd).toLocaleString('en-US')})`
                  : ''}
              </span>
            ) : null}
            {pinnedEvent && (
              <button
                type="button"
                onClick={() => setPinnedEventId(null)}
                className="text-slate-400 hover:text-white inline-flex items-center gap-0.5 ml-1"
                aria-label="清除充提定位"
              >
                <X className="w-3.5 h-3.5" />
                清除
              </button>
            )}
          </div>
        )}
      </div>

      {/* Large Main SVG Chart + Synchronized Underwater Drawdown Chart */}
      <div className="space-y-1.5 select-none">
        <svg
          viewBox={`0 0 ${geom.width} ${geom.mainH}`}
          className="w-full h-auto overflow-hidden"
          role="img"
          aria-label={`${leader.name} ${periodWord}高精收益与充提标记图`}
          onMouseLeave={() => {
            setHoverIdx(null);
            setHoveredClusterId(null);
          }}
        >
          <defs>
            <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={color} stopOpacity="0.28" />
              <stop offset="100%" stopColor={color} stopOpacity="0.01" />
            </linearGradient>
            <clipPath id={clipId}>
              <rect
                x={geom.padL - 2}
                y={geom.padT - 6}
                width={geom.innerW + 4}
                height={geom.innerH + 12}
              />
            </clipPath>
          </defs>

          {/* Horizontal Y gridlines */}
          {geom.yTicks.map((val, i) => {
            const y = geom.toY(val);
            return (
              <g key={i}>
                <line
                  x1={geom.padL}
                  x2={geom.width - geom.padR}
                  y1={y}
                  y2={y}
                  stroke="rgba(255,255,255,0.06)"
                  strokeWidth="1"
                />
                <text
                  x={geom.padL - 8}
                  y={y + 3.5}
                  textAnchor="end"
                  fill="#94a3b8"
                  fontSize="11"
                  className="font-mono"
                >
                  {formatAxisValue(val, viewMode === 'pnl' ? 'usd' : 'pct')}
                </text>
              </g>
            );
          })}

          {/* Vertical subtle date gridlines */}
          {geom.xTicks.slice(1, -1).map((tk, i) => (
            <line
              key={`vx-${i}`}
              x1={tk.x}
              x2={tk.x}
              y1={geom.padT}
              y2={geom.padT + geom.innerH}
              stroke="rgba(255,255,255,0.035)"
              strokeWidth="1"
            />
          ))}

          {/* Breakeven 0 line */}
          {geom.showZeroLine && (
            <g>
              <line
                x1={geom.padL}
                x2={geom.width - geom.padR}
                y1={geom.zeroY}
                y2={geom.zeroY}
                stroke="rgba(148,163,184,0.38)"
                strokeDasharray="4 4"
                strokeWidth="1"
              />
              <text
                x={geom.width - geom.padR - 4}
                y={geom.zeroY - 5}
                textAnchor="end"
                fill="#94a3b8"
                fontSize="10"
                className="font-mono"
              >
                {viewMode === 'pnl' ? '$0 盈亏线' : '0% 回本线'}
              </text>
            </g>
          )}

          {/* Curve & Area */}
          <g clipPath={`url(#${clipId})`}>
            <path d={geom.areaPath} fill={`url(#${gradId})`} />
            <path
              d={geom.linePath}
              fill="none"
              stroke={color}
              strokeWidth="2.4"
              strokeLinejoin="round"
            />

            {/* Minor cashflow dots on line */}
            {showCashflows &&
              geom.minorDots.map((d, i) => (
                <circle
                  key={`mdot-${i}`}
                  cx={d.cx}
                  cy={d.cy}
                  r="2.4"
                  fill={d.direction === 'in' ? '#34d399' : '#fbbf24'}
                  fillOpacity="0.65"
                />
              ))}
          </g>

          {/* Pinned / Hovered Cashflow Highlight Vertical Line */}
          {focusEventX !== null && (
            <line
              x1={focusEventX}
              x2={focusEventX}
              y1={geom.padT - 8}
              y2={geom.padT + geom.innerH}
              stroke={
                (pinnedEvent?.direction ?? activeCluster?.direction) === 'in'
                  ? 'rgba(52,211,153,0.75)'
                  : 'rgba(251,191,36,0.75)'
              }
              strokeDasharray="3 3"
              strokeWidth="1.5"
            />
          )}

          {/* Explicit Clustered Deposit / Withdrawal Stems + Curve Markers + Callout Tags */}
          {showCashflows &&
            geom.clusters.map((c) => {
              const isIn = c.direction === 'in';
              const strokeCol = isIn ? '#34d399' : '#fbbf24';
              const bgFill = isIn ? 'rgba(6, 78, 59, 0.85)' : 'rgba(120, 53, 15, 0.85)';
              const isHighlighted =
                hoveredClusterId === c.id ||
                (pinnedEvent !== null && c.events.some((e) => e.id === pinnedEvent.id));

              // Upward triangle for deposit (▲), downward triangle for withdrawal (▼)
              const triPoints = isIn
                ? `${c.cx},${c.cy - 5.5} ${c.cx - 4.5},${c.cy + 3} ${c.cx + 4.5},${c.cy + 3}`
                : `${c.cx},${c.cy + 5.5} ${c.cx - 4.5},${c.cy - 3} ${c.cx + 4.5},${c.cy - 3}`;

              return (
                <g
                  key={c.id}
                  className="cursor-pointer"
                  onMouseEnter={() => setHoveredClusterId(c.id)}
                  onMouseLeave={() => setHoveredClusterId(null)}
                  onClick={() => {
                    const primary = [...c.events].sort((a, b) => b.amountUsd - a.amountUsd)[0];
                    if (primary) handleSelectLedgerEvent(primary);
                  }}
                >
                  {/* Stem from curve marker up to callout tag */}
                  <line
                    x1={c.cx}
                    y1={c.cy}
                    x2={c.tagX}
                    y2={c.tagY + 14}
                    stroke={strokeCol}
                    strokeOpacity={isHighlighted ? 0.95 : 0.42}
                    strokeWidth={isHighlighted ? 1.6 : 1}
                    strokeDasharray="2 2"
                  />

                  {/* Tag pill */}
                  <rect
                    x={c.tagX - c.tagW / 2}
                    y={c.tagY - 7}
                    width={c.tagW}
                    height={16}
                    rx={4}
                    fill={bgFill}
                    stroke={strokeCol}
                    strokeOpacity={isHighlighted ? 1 : 0.65}
                    strokeWidth={isHighlighted ? 1.5 : 0.9}
                  />
                  <text
                    x={c.tagX}
                    y={c.tagY + 4}
                    textAnchor="middle"
                    fill={isIn ? '#a7f3d0' : '#fde68a'}
                    fontSize="9.5"
                    fontWeight="600"
                    className="font-mono"
                  >
                    {c.tagText}
                  </text>

                  {/* Marker triangle on curve */}
                  <polygon
                    points={triPoints}
                    fill={strokeCol}
                    stroke="#090d14"
                    strokeWidth="1.2"
                  />
                </g>
              );
            })}

          {/* Hover Crosshair on main curve */}
          {activePoint && (
            <>
              <line
                x1={activePoint.x}
                x2={activePoint.x}
                y1={geom.padT}
                y2={geom.padT + geom.innerH}
                stroke="rgba(255,255,255,0.28)"
                strokeDasharray="3 3"
                strokeWidth="1"
              />
              <circle
                cx={activePoint.x}
                cy={activePoint.y}
                r="5"
                fill={color}
                stroke="#090d14"
                strokeWidth="2"
              />
            </>
          )}

          {/* X-axis Dates */}
          {geom.xTicks.map((tk, i) => (
            <text
              key={i}
              x={tk.x}
              y={geom.mainH - 7}
              textAnchor={tk.anchor}
              fill="#64748b"
              fontSize="11"
              className="font-mono"
            >
              {tk.label}
            </text>
          ))}

          {/* Contiguous time-based hover hit targets across curve body */}
          {geom.coords.map((c, idx) => {
            const left = idx === 0 ? geom.padL : (geom.coords[idx - 1].x + c.x) / 2;
            const right =
              idx === geom.coords.length - 1
                ? geom.padL + geom.innerW
                : (c.x + geom.coords[idx + 1].x) / 2;
            return (
              <rect
                key={`hit-${idx}`}
                x={left}
                y={geom.padT}
                width={Math.max(2, right - left)}
                height={geom.innerH}
                fill="transparent"
                onMouseEnter={() => setHoverIdx(idx)}
              />
            );
          })}
        </svg>

        {/* Synchronized Underwater Drawdown Sub-Chart */}
        <div className="pt-2 border-t border-white/8">
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400 mb-1">
            <div className="flex flex-wrap items-center gap-3">
              <span>
                水下回撤走势（相对当时历史最高净值的回落幅度，0% 代表刚创新高）
              </span>
              {showCashflows && geom.clusters.length > 0 && (
                <span className="text-slate-500 hidden sm:inline">
                  ▲ 绿色=充值/转入 · ▼ 琥珀=提现/转出（点击定位）
                </span>
              )}
            </div>
            <span className="font-mono tabular-nums text-red-400">
              区间最大回撤 {headlineDd}
              {maxDdPoint ? ` · ${maxDdPoint.date}` : ''}
            </span>
          </div>
          <svg
            viewBox={`0 0 ${geom.width} ${geom.ddH}`}
            className="w-full h-auto overflow-hidden"
            role="img"
            aria-label={`${leader.name} 水下回撤走势`}
          >
            <defs>
              <linearGradient id={ddGradId} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="#ef4444" stopOpacity="0.06" />
                <stop offset="100%" stopColor="#ef4444" stopOpacity="0.34" />
              </linearGradient>
            </defs>
            <line
              x1={geom.padL}
              x2={geom.width - geom.padR}
              y1={geom.ddTop}
              y2={geom.ddTop}
              stroke="rgba(255,255,255,0.12)"
              strokeWidth="1"
            />
            <line
              x1={geom.padL}
              x2={geom.width - geom.padR}
              y1={geom.ddTop + geom.ddInnerH / 2}
              y2={geom.ddTop + geom.ddInnerH / 2}
              stroke="rgba(255,255,255,0.05)"
              strokeWidth="1"
            />
            <text
              x={geom.padL - 8}
              y={geom.ddTop + 4}
              textAnchor="end"
              fill="#64748b"
              fontSize="10"
              className="font-mono"
            >
              0%
            </text>
            <text
              x={geom.padL - 8}
              y={geom.ddTop + geom.ddInnerH / 2 + 3}
              textAnchor="end"
              fill="#94a3b8"
              fontSize="10"
              className="font-mono"
            >
              {(geom.ddMin / 2).toFixed(0)}%
            </text>
            <text
              x={geom.padL - 8}
              y={geom.ddH - 12}
              textAnchor="end"
              fill="#f87171"
              fontSize="10"
              className="font-mono"
            >
              {geom.ddMin.toFixed(0)}%
            </text>

            <path d={geom.ddArea} fill={`url(#${ddGradId})`} />
            <path d={geom.ddPath} fill="none" stroke="#ef4444" strokeWidth="1.5" />

            {/* Subtle cashflow vertical ticks on drawdown panel */}
            {showCashflows &&
              geom.clusters.map((c) => (
                <line
                  key={`dd-cf-${c.id}`}
                  x1={c.cx}
                  x2={c.cx}
                  y1={geom.ddTop}
                  y2={geom.ddH - 14}
                  stroke={c.direction === 'in' ? 'rgba(52,211,153,0.28)' : 'rgba(251,191,36,0.28)'}
                  strokeDasharray="2 2"
                  strokeWidth="1"
                />
              ))}

            {focusEventX !== null && (
              <line
                x1={focusEventX}
                x2={focusEventX}
                y1={geom.ddTop}
                y2={geom.ddH - 14}
                stroke={
                  (pinnedEvent?.direction ?? activeCluster?.direction) === 'in'
                    ? 'rgba(52,211,153,0.85)'
                    : 'rgba(251,191,36,0.85)'
                }
                strokeWidth="1.5"
              />
            )}

            {activePoint && (
              <line
                x1={activePoint.x}
                x2={activePoint.x}
                y1={geom.ddTop}
                y2={geom.ddH - 14}
                stroke="rgba(255,255,255,0.28)"
                strokeDasharray="2 2"
                strokeWidth="1"
              />
            )}
          </svg>
        </div>
      </div>

      {/* 12-Month Trading PnL & Cashflow Distribution */}
      {monthlyStats.length > 0 && (
        <div className="pt-3 border-t border-white/8 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="font-medium text-slate-300">
              月度纯交易净盈亏 & 充提资金分布（共 {monthlyStats.length} 个自然月）
            </span>
            <span className="text-[11px] text-slate-500 font-mono tabular-nums">
              已核对交易净盈亏合计 {formatCompactUsdSigned(leader.netPnl1yUsd)} · 不含充提缩放误差
            </span>
          </div>
          <div
            className={`grid grid-cols-3 sm:grid-cols-6 gap-2 ${
              monthlyStats.length === 13
                ? 'lg:grid-cols-7 xl:grid-cols-[repeat(13,minmax(0,1fr))]'
                : monthlyStats.length === 14
                  ? 'lg:grid-cols-7 xl:grid-cols-[repeat(14,minmax(0,1fr))]'
                  : 'lg:grid-cols-8 xl:grid-cols-12'
            }`}
          >
            {monthlyStats.map((m) => {
              const barHeightPct = Math.max(
                8,
                Math.min(100, (Math.abs(m.pnlUsd) / maxMonthAbsPnl) * 100)
              );
              const isPos = m.pnlUsd >= 0;
              return (
                <div
                  key={m.month}
                  className="bg-[#090d14] border border-white/6 rounded-lg px-2 py-2 flex flex-col justify-between gap-1.5 font-mono tabular-nums"
                >
                  <div className="text-[10px] text-slate-400 text-center">{m.label}</div>
                  <div className="h-9 flex items-end justify-center px-1">
                    <div
                      className={`w-full max-w-[18px] rounded-t-sm ${
                        isPos ? 'bg-emerald-500/75' : 'bg-red-500/75'
                      }`}
                      style={{ height: `${barHeightPct}%` }}
                      title={`${m.month} 交易净盈亏 ${fmtSignedUsd(m.pnlUsd)}`}
                    />
                  </div>
                  <div
                    className={`text-[11px] font-semibold text-center whitespace-nowrap ${
                      isPos ? 'text-emerald-400' : 'text-red-400'
                    }`}
                  >
                    {formatCompactUsdSigned(m.pnlUsd)}
                  </div>
                  <div className="text-[10px] text-center leading-tight min-h-[14px]">
                    {m.inflowUsd >= 500 || m.outflowUsd >= 500 ? (
                      <span className="text-slate-400">
                        {m.inflowUsd >= 500 && (
                          <span className="text-emerald-300/90 block">
                            充{formatCompactUsdSigned(m.inflowUsd)}
                          </span>
                        )}
                        {m.outflowUsd >= 500 && (
                          <span className="text-amber-300/90 block">
                            提{formatCompactUsdSigned(-m.outflowUsd)}
                          </span>
                        )}
                      </span>
                    ) : (
                      <span className="text-slate-600">无大额充提</span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Chronological Deposit & Withdrawal Ledger Strip */}
      <div className="pt-3 border-t border-white/8 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="font-medium text-slate-300">链上充值 / 提现流水记录</span>
            <span className="text-[11px] text-slate-500">
              点击任意一笔可在上方曲线同步定位精确时刻
            </span>
          </div>
          <div className="flex items-center gap-1 p-0.5 bg-[#090d14] border border-white/10 rounded-lg text-[11px]">
            {(
              [
                { id: 'all', label: `全部 (${ledgerEvents.length})` },
                { id: 'in', label: `充值/转入 (${inCount})` },
                { id: 'out', label: `提现/转出 (${outCount})` },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setCashflowFilter(tab.id)}
                className={`px-2.5 py-1 rounded-md font-medium whitespace-nowrap transition-colors ${
                  cashflowFilter === tab.id
                    ? 'bg-blue-600 text-white'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        {filteredLedgerEvents.length === 0 ? (
          <div className="text-xs text-slate-500 py-2">
            {rangeTag === 'all'
              ? '该大神全历史'
              : rangeTag === '30d'
                ? '过去 30 天'
                : rangeTag === '90d'
                  ? '过去 90 天'
                  : '过去 1 年'}
            该筛选条件下无满足金额门槛（≥ $10）的链上充提或划转记录。
          </div>
        ) : (
          <div className="space-y-2">
            <div className="flex flex-wrap gap-1.5">
              {displayedLedgerEvents.map((ev) => {
                const isPinned = pinnedEventId === ev.id;
                const isIn = ev.direction === 'in';
                return (
                  <button
                    key={ev.id}
                    type="button"
                    onClick={() => handleSelectLedgerEvent(ev)}
                    className={`px-2.5 py-1.5 rounded-lg border text-[11px] font-mono tabular-nums inline-flex items-center gap-1.5 whitespace-nowrap transition-colors ${
                      isPinned
                        ? isIn
                          ? 'bg-emerald-500/20 border-emerald-400 text-emerald-200'
                          : 'bg-amber-500/20 border-amber-400 text-amber-200'
                        : 'bg-[#090d14] border-white/10 text-slate-300 hover:border-white/25 hover:text-white'
                    }`}
                    title={`${ev.dateTimeStr} · ${ev.label} ${fmtSignedUsd(ev.signedUsd)} (${ev.token})`}
                  >
                    <span className={isIn ? 'text-emerald-400' : 'text-amber-400'}>
                      {isIn ? '▲' : '▼'}
                    </span>
                    <span className="text-slate-400">{ev.date}</span>
                    <span className="font-sans text-slate-300">{ev.label}</span>
                    <span className={`font-semibold ${isIn ? 'text-emerald-300' : 'text-amber-300'}`}>
                      {formatCompactUsdSigned(ev.signedUsd)}
                    </span>
                  </button>
                );
              })}
            </div>

            {filteredLedgerEvents.length > 12 && (
              <div>
                <button
                  type="button"
                  onClick={() => setShowAllCashflows((v) => !v)}
                  className="text-xs text-blue-400 hover:text-blue-300 inline-flex items-center gap-1"
                >
                  {showAllCashflows ? (
                    <>
                      <ChevronUp className="w-3.5 h-3.5" />
                      收起仅看大额关键充提（12 笔）
                    </>
                  ) : (
                    <>
                      <ChevronDown className="w-3.5 h-3.5" />
                      展开全部 {filteredLedgerEvents.length} 笔链上充提记录
                    </>
                  )}
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </article>
  );
}

import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { RefreshCw, SlidersHorizontal } from 'lucide-react';
import {
  formatUtc8Date,
  simulateCopyPortfolioCurve,
  type CopySimulationOptions,
} from '../engine/performanceCurve';
import { synthesizeTradeReplays } from '../engine/tradeReplay';
import type { ConsoleStatus, LeaderPerformance1yResponse } from '../types/console';
import { fmtSignedUsd, fmtUsd } from '../utils/format';
import { LeaderCurveDetailCard, type LeaderViewMode } from './LeaderCurveDetailCard';

type PerfRange = 'all' | '1y' | '90d' | '30d';
type SynthEngine = 'fills_replay' | 'portfolio_twr';

interface SynthUnifiedPoint {
  t: number;
  date: string;
  portfolioEquityUsd: number;
  portfolioReturnPct: number;
  drawdownPct: number;
  leaderReturnsPct: Record<string, number>;
  weights: Record<string, number>;
  dailyFillsCount?: number;
  dailyCopyVolumeUsd?: number;
  dailyCopyFeeUsd?: number;
}

interface PerformanceCurvesViewProps {
  token: string;
  status: ConsoleStatus;
  leadersKey: string;
  onOpenLeadersModal?: () => void;
}

const LEADER_COLORS = [
  '#10b981',
  '#38bdf8',
  '#a78bfa',
  '#f59e0b',
  '#f43f5e',
  '#14b8a6',
  '#eab308',
  '#ec4899',
  '#6366f1',
  '#84cc16',
];

function getRangeLabel(r: PerfRange): string {
  if (r === 'all') return '全历史';
  if (r === '30d') return '近 30 天';
  if (r === '90d') return '近 90 天';
  return '近 1 年';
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

export function PerformanceCurvesView({
  token,
  status,
  leadersKey,
  onOpenLeadersModal,
}: PerformanceCurvesViewProps) {
  const [data, setData] = useState<LeaderPerformance1yResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const configuredEquity =
    status.account.configured && (status.account.equity ?? 0) >= 50
      ? Math.round(status.account.equity ?? 2000)
      : null;

  const [timeRange, setTimeRange] = useState<PerfRange>('all');
  const [leaderViewMode, setLeaderViewMode] = useState<LeaderViewMode>('replay');
  const [synthEngine, setSynthEngine] = useState<SynthEngine>('fills_replay');
  const [useProtectedScale, setUseProtectedScale] = useState<boolean>(true);
  const [initialCapital, setInitialCapital] = useState<number>(configuredEquity ?? 2000);
  const [debouncedCapital, setDebouncedCapital] = useState<number>(configuredEquity ?? 2000);
  const [simMode, setSimMode] = useState<'configured' | 'equal' | 'custom'>('configured');
  const [rebalanceMode, setRebalanceMode] =
    useState<CopySimulationOptions['rebalanceMode']>('dynamic_rebalance');
  const [applyFeeDrag, setApplyFeeDrag] = useState<boolean>(true);
  const [customPcts, setCustomPcts] = useState<Record<string, number>>(() => {
    const init: Record<string, number> = {};
    for (const l of status.leaders) {
      init[l.address] = Number(((l.triWeight ?? l.weight) * 100).toFixed(2));
    }
    return init;
  });

  const [yUnit, setYUnit] = useState<'pct' | 'usd'>('pct');
  const [showOverlayLeaders, setShowOverlayLeaders] = useState<boolean>(false);
  const [useLogScale, setUseLogScale] = useState<boolean>(false);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const mainGradId = useId();
  const mainClipId = useId();
  const ddGradId = useId();

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedCapital(Math.max(50, Math.round(initialCapital || 2000)));
    }, 180);
    return () => clearTimeout(timer);
  }, [initialCapital]);

  // Keep temporary custom weight editor synchronized when configured leaders change
  useEffect(() => {
    const next: Record<string, number> = {};
    for (const l of status.leaders) {
      next[l.address] = Number(((l.triWeight ?? l.weight) * 100).toFixed(2));
    }
    setCustomPcts(next);
  }, [leadersKey, status.leaders]);

  const fetchPerformance = useCallback(
    async (force = false, rangeOverride?: PerfRange) => {
      const targetRange = rangeOverride ?? timeRange;
      setLoading(true);
      setError('');
      try {
        const params = new URLSearchParams({
          range: targetRange,
          capital: String(Math.max(50, Math.round(debouncedCapital || 2000))),
          friction: applyFeeDrag ? '1' : '0',
        });
        if (force) params.set('force', 'true');
        const res = await fetch(`/api/leader_performance_1y?${params.toString()}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        const text = await res.text();
        let json: LeaderPerformance1yResponse | null = null;
        try {
          json = JSON.parse(text) as LeaderPerformance1yResponse;
        } catch {
          json = null;
        }
        if (!res.ok || !json || !json.ok) {
          setError(
            json?.error || `拉取${getRangeLabel(targetRange)}曲线与逐笔回放数据失败 (HTTP ${res.status})`
          );
        } else {
          setData(json);
        }
      } catch {
        setError('网络请求异常，请检查服务器连接');
      } finally {
        setLoading(false);
      }
    },
    [token, timeRange, debouncedCapital, applyFeeDrag]
  );

  useEffect(() => {
    void fetchPerformance(false, timeRange);
  }, [fetchPerformance, timeRange, leadersKey]);

  const activeTimeline = useMemo(() => {
    if (!data) return [];
    if (useProtectedScale && data.timelineBot && data.timelineBot.length > 0) {
      return data.timelineBot;
    }
    return data.timeline;
  }, [data, useProtectedScale]);

  const leaderList = useMemo(() => {
    const src = data?.leaders?.length ? data.leaders : status.leaders;
    return src.map((item, idx) => {
      const stLeader = status.leaders.find((l) => l.address === item.address);
      const weightPct = Number((((stLeader?.triWeight ?? stLeader?.weight) ?? 0) * 100).toFixed(2));
      return {
        address: item.address,
        name: stLeader?.name ?? item.name,
        color: LEADER_COLORS[idx % LEADER_COLORS.length],
        defaultPct: weightPct,
        role: `配置比例 ${weightPct.toFixed(0)}%`,
      };
    });
  }, [data, status.leaders]);

  const leaderMetaByAddr = useMemo(() => {
    const map: Record<string, (typeof leaderList)[number]> = {};
    for (const item of leaderList) {
      map[item.address] = item;
    }
    return map;
  }, [leaderList]);

  const configuredWeightsInput = useMemo(() => {
    const map: Record<string, number> = {};
    for (const item of leaderList) {
      map[item.address] = item.defaultPct;
    }
    return map;
  }, [leaderList]);

  const simResult = useMemo(() => {
    if (activeTimeline.length === 0) return null;
    const simCustomWeights = simMode === 'custom' ? customPcts : configuredWeightsInput;
    return simulateCopyPortfolioCurve(activeTimeline, {
      initialCapitalUsd: initialCapital,
      mode: simMode,
      customWeights: simCustomWeights,
      rebalanceMode,
      applyFeeDrag,
      monthlyFeeDragPct: 1.45,
    });
  }, [activeTimeline, initialCapital, simMode, customPcts, configuredWeightsInput, rebalanceMode, applyFeeDrag]);

  const activeWeightMap = useMemo<Record<string, number>>(() => {
    const addrs = leaderList.map((l) => l.address);
    const out: Record<string, number> = {};
    if (addrs.length === 0) return out;

    if (simMode === 'equal') {
      const each = 100 / addrs.length;
      for (const a of addrs) out[a] = each;
      return out;
    }

    const source = simMode === 'custom' ? customPcts : configuredWeightsInput;
    const sum = addrs.reduce((acc, a) => acc + Math.max(0, source[a] ?? 0), 0);
    if (sum <= 0) {
      const each = 100 / addrs.length;
      for (const a of addrs) out[a] = each;
      return out;
    }
    for (const a of addrs) {
      out[a] = (Math.max(0, source[a] ?? 0) / sum) * 100;
    }
    return out;
  }, [leaderList, simMode, customPcts, configuredWeightsInput]);

  const replayByAddr = useMemo(() => {
    const map: Record<string, NonNullable<LeaderPerformance1yResponse['tradeReplays']>[number]> = {};
    for (const r of data?.tradeReplays ?? []) {
      map[r.address] = r;
    }
    return map;
  }, [data?.tradeReplays]);

  const replayWeights = useMemo(() => {
    const map: Record<string, number> = {};
    for (const item of leaderList) {
      map[item.address] = (activeWeightMap[item.address] ?? 0) / 100;
    }
    return map;
  }, [leaderList, activeWeightMap]);

  const activeRange: PerfRange = data?.range ?? timeRange;

  const replaySynth = useMemo(() => {
    if (!data?.tradeReplays?.length) return null;
    return synthesizeTradeReplays(data.tradeReplays, {
      initialCapitalUsd: initialCapital,
      weights: replayWeights,
      rebalanceMode,
      jointWindow: activeRange === 'all',
    });
  }, [data?.tradeReplays, initialCapital, replayWeights, rebalanceMode, activeRange]);

  const isReplaySynthActive =
    synthEngine === 'fills_replay' && Boolean(replaySynth && replaySynth.points.length > 1);

  const synthChartPts: SynthUnifiedPoint[] = useMemo(() => {
    if (isReplaySynthActive && replaySynth) {
      return replaySynth.points.map((p) => ({
        t: p.t,
        date: p.date,
        portfolioEquityUsd: p.portfolioNetEquityUsd,
        portfolioReturnPct: p.portfolioNetReturnPct,
        drawdownPct: p.netDrawdownPct,
        leaderReturnsPct: p.leaderNetReturnPct,
        weights: replayWeights,
        dailyFillsCount: p.dailyFillsCount,
        dailyCopyVolumeUsd: p.dailyCopyVolumeUsd,
        dailyCopyFeeUsd: p.dailyCopyFeeUsd,
      }));
    }
    return (simResult?.points ?? []).map((p) => ({
      t: p.t,
      date: p.date,
      portfolioEquityUsd: p.portfolioEquityUsd,
      portfolioReturnPct: p.portfolioReturnPct,
      drawdownPct: p.drawdownPct,
      leaderReturnsPct: p.leaderReturnsPct,
      weights: p.weights,
    }));
  }, [isReplaySynthActive, replaySynth, replayWeights, simResult]);

  const { globalMinT, globalMaxT } = useMemo(() => {
    if (!data || data.leaders.length === 0) {
      const now = Date.now();
      return { globalMinT: now - 365 * 86400_000, globalMaxT: now };
    }
    let minT = Infinity;
    let maxT = -Infinity;
    for (const l of data.leaders) {
      for (const p of l.points) {
        if (p.t < minT) minT = p.t;
        if (p.t > maxT) maxT = p.t;
      }
    }
    return {
      globalMinT: Number.isFinite(minT) ? minT : data.startMs,
      globalMaxT: Number.isFinite(maxT) ? maxT : data.endMs,
    };
  }, [data]);

  const globalSpanDays = Math.max(1, Math.round((globalMaxT - globalMinT) / 86400_000));
  const jointStartMs =
    isReplaySynthActive && replaySynth
      ? replaySynth.jointStartMs
      : data?.jointStartMs ?? (activeTimeline.length > 0 ? activeTimeline[0].t : globalMinT);
  const jointEndMs =
    isReplaySynthActive && replaySynth ? replaySynth.endMs : data?.endMs ?? globalMaxT;
  const jointSpanDays = Math.max(1, Math.round((jointEndMs - jointStartMs) / 86400_000));

  // Main synthesized chart geometry (strictly time-linear X axis)
  const chartGeom = useMemo(() => {
    const pts = synthChartPts;
    const width = 980;
    const mainH = 308;
    const ddH = 88;
    const padL = 76;
    const padR = 20;
    const padT = 18;
    const padB = 28;
    const innerW = width - padL - padR;
    const innerH = mainH - padT - padB;

    if (pts.length < 2) {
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
        pts: [] as SynthUnifiedPoint[],
        tMin: 0,
        tMax: 1,
        yTicks: [] as number[],
        xCoords: [] as number[],
        xTicks: [] as { x: number; label: string; anchor: 'start' | 'middle' | 'end' }[],
        toX: () => padL,
        toY: () => padT,
        zeroRefY: null as number | null,
        portPath: '',
        portArea: '',
        overlayPaths: {} as Record<string, string>,
        ddPath: '',
        ddArea: '',
        ddMin: -30,
      };
    }

    const tMin = pts[0].t;
    const tMax = pts[pts.length - 1].t;
    const tSpan = Math.max(1, tMax - tMin);
    const toXTs = (t: number) => padL + ((t - tMin) / tSpan) * innerW;
    const xCoords = pts.map((p) => toXTs(p.t));
    const toX = (i: number) => xCoords[i] ?? padL;

    const transformVal = (rawVal: number): number => {
      if (!useLogScale) return rawVal;
      if (yUnit === 'usd') {
        return Math.log10(Math.max(10, rawVal));
      }
      return Math.log10(Math.max(0.05, 1 + rawVal / 100));
    };

    const getPortRaw = (p: (typeof pts)[number]) =>
      yUnit === 'usd' ? p.portfolioEquityUsd : p.portfolioReturnPct;

    const getLeaderRaw = (p: (typeof pts)[number], addr: string) => {
      const pct = p.leaderReturnsPct[addr] ?? 0;
      return yUnit === 'usd' ? initialCapital * (1 + pct / 100) : pct;
    };

    const allRawVals: number[] = pts.map(getPortRaw);
    const leaderAddrs = leaderList.map((l) => l.address);
    if (showOverlayLeaders) {
      for (const addr of leaderAddrs) {
        for (const p of pts) allRawVals.push(getLeaderRaw(p, addr));
      }
    }

    const actualMin = Math.min(...allRawVals);
    const rawMin = Math.min(yUnit === 'usd' ? Math.min(initialCapital * 0.9, actualMin) : 0, actualMin);
    const rawMax = Math.max(yUnit === 'usd' ? initialCapital * 1.1 : 20, ...allRawVals);

    const tMinY = transformVal(rawMin);
    const tMaxY = transformVal(rawMax);
    const tSpanY = tMaxY - tMinY || 1;
    let yLo = tMinY - tSpanY * 0.06;
    if (!useLogScale) {
      if (yUnit === 'usd') {
        yLo = Math.max(0, tMinY - Math.min(tSpanY * 0.04, initialCapital * 0.1));
      } else if (actualMin >= 0) {
        yLo = 0;
      } else {
        yLo = tMinY - Math.min(tSpanY * 0.05, Math.abs(actualMin) * 0.15 + 0.8);
      }
    }
    const yHi = tMaxY + tSpanY * 0.08;

    const toY = (rawVal: number) => {
      const tv = transformVal(rawVal);
      return padT + ((yHi - tv) / (yHi - yLo)) * innerH;
    };

    const breakevenVal = yUnit === 'usd' ? initialCapital : 0;
    const rawBreakevenY = toY(breakevenVal);
    const zeroRefY =
      rawBreakevenY > padT + 4 && rawBreakevenY < padT + innerH - 4 ? rawBreakevenY : null;
    const baselineY = Math.max(padT, Math.min(padT + innerH, rawBreakevenY));

    const portPath = pts
      .map((p, i) => `${i === 0 ? 'M' : 'L'}${toX(i).toFixed(1)},${toY(getPortRaw(p)).toFixed(1)}`)
      .join(' ');
    const portArea = `${portPath} L${toX(pts.length - 1).toFixed(1)},${baselineY.toFixed(1)} L${toX(0).toFixed(1)},${baselineY.toFixed(1)} Z`;

    const overlayPaths: Record<string, string> = {};
    if (showOverlayLeaders) {
      for (const addr of leaderAddrs) {
        overlayPaths[addr] = pts
          .map(
            (p, i) =>
              `${i === 0 ? 'M' : 'L'}${toX(i).toFixed(1)},${toY(getLeaderRaw(p, addr)).toFixed(1)}`
          )
          .join(' ');
      }
    }

    const tickCount = 5;
    const yTicks: number[] = [];
    for (let k = 0; k < tickCount; k++) {
      const frac = k / (tickCount - 1);
      const tv = yHi - frac * (yHi - yLo);
      if (useLogScale) {
        if (yUnit === 'usd') yTicks.push(Math.pow(10, tv));
        else yTicks.push((Math.pow(10, tv) - 1) * 100);
      } else {
        yTicks.push(tv);
      }
    }

    const xTicks: { x: number; label: string; anchor: 'start' | 'middle' | 'end' }[] = [
      0, 0.25, 0.5, 0.75, 1,
    ].map((frac) => {
      const ts = tMin + frac * tSpan;
      return {
        x: padL + frac * innerW,
        label: formatUtc8Date(ts),
        anchor: frac === 0 ? 'start' : frac === 1 ? 'end' : 'middle',
      };
    });

    const ddMax = Math.max(5, ...pts.map((p) => p.drawdownPct));
    const ddTop = 8;
    const ddInnerH = ddH - 22;
    const toDdY = (ddPct: number) => ddTop + (Math.max(0, ddPct) / ddMax) * ddInnerH;
    const ddCoords = pts.map((p, i) => ({ x: toX(i), y: toDdY(p.drawdownPct) }));
    const ddPath = ddCoords
      .map((c, i) => `${i === 0 ? 'M' : 'L'}${c.x.toFixed(1)},${c.y.toFixed(1)}`)
      .join(' ');
    const ddArea = `M${ddCoords[0].x.toFixed(1)},${ddTop} ${ddCoords.map((c) => `L${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' ')} L${ddCoords[ddCoords.length - 1].x.toFixed(1)},${ddTop} Z`;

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
      pts,
      tMin,
      tMax,
      yTicks,
      xCoords,
      xTicks,
      toX,
      toY,
      zeroRefY,
      portPath,
      portArea,
      overlayPaths,
      ddPath,
      ddArea,
      ddMin: -ddMax,
    };
  }, [synthChartPts, yUnit, showOverlayLeaders, useLogScale, initialCapital, leaderList]);

  const activeSimIdx =
    hoverIdx !== null && chartGeom.pts[hoverIdx]
      ? hoverIdx
      : chartGeom.pts.length > 0
        ? chartGeom.pts.length - 1
        : null;
  const activeSimPoint = activeSimIdx !== null ? chartGeom.pts[activeSimIdx] : null;

  const reached3000Date = useMemo(
    () => synthChartPts.find((p) => p.portfolioEquityUsd >= 3000)?.date ?? null,
    [synthChartPts]
  );
  const reached4000Date = useMemo(
    () => synthChartPts.find((p) => p.portfolioEquityUsd >= 4000)?.date ?? null,
    [synthChartPts]
  );

  const customSum = Object.values(customPcts).reduce((a, b) => a + Math.max(0, b), 0);

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold text-white">
            当前配置 {leaderList.length} 位大神{getRangeLabel(timeRange)}逐笔真实跟单回放 & 合成净值曲线
          </h2>
          <p className="text-xs text-slate-400 mt-1">
            全量分页拉取 Hyperliquid <code className="font-mono">userFillsByTime(startTime=0)</code> 每一笔真实成交，按{' '}
            <code className="font-mono">oid</code> 归并订单并结合 <code className="font-mono">$10.5</code> 最小下单过滤、Taker 费率及滑点真实回放
            {data?.cachedAtStr ? ` · 数据快照 ${data.cachedAtStr}` : ''}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 max-w-full">
          {onOpenLeadersModal && (
            <button
              type="button"
              onClick={onOpenLeadersModal}
              className="px-3 py-2 rounded-lg bg-[#101622] hover:bg-white/5 border border-white/10 text-xs font-medium text-slate-200 inline-flex items-center gap-1.5 whitespace-nowrap"
            >
              <SlidersHorizontal className="w-3.5 h-3.5" />
              修改大神与比例
            </button>
          )}
          <div
            className="flex flex-wrap items-center gap-1 p-1 bg-[#101622] border border-white/10 rounded-lg text-xs max-w-full"
            role="group"
            aria-label="历史数据时间跨度"
          >
            {(
              [
                { id: 'all', label: '全部历史（自第一笔起）' },
                { id: '1y', label: '近 1 年' },
                { id: '90d', label: '近 90 天' },
                { id: '30d', label: '近 30 天' },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setTimeRange(opt.id)}
                disabled={loading}
                className={`px-2.5 py-1 rounded-md font-medium whitespace-nowrap transition-colors ${
                  timeRange === opt.id
                    ? 'bg-blue-600 text-white'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={() => void fetchPerformance(true, timeRange)}
            disabled={loading}
            className="px-3.5 py-2 rounded-lg bg-[#101622] hover:bg-white/5 border border-white/10 text-xs font-medium text-slate-200 inline-flex items-center gap-1.5 whitespace-nowrap disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            {loading ? '正在分页同步...' : `强制刷新${getRangeLabel(timeRange)}`}
          </button>
        </div>
      </div>

      {error && (
        <div
          role="alert"
          className="px-4 py-3 rounded-lg bg-red-500/10 border border-red-500/30 text-xs text-red-300"
        >
          {error}
        </div>
      )}

      {loading && !data ? (
        <div className="space-y-5">
          {[0, 1, 2, 3].map((i) => (
            <div
              key={i}
              className="h-[480px] bg-[#101622] border border-white/10 rounded-xl animate-pulse"
            />
          ))}
          <div className="h-[460px] bg-[#101622] border border-white/10 rounded-xl animate-pulse" />
        </div>
      ) : data ? (
        <>
          {/* Section 1: Individual Full-Width Stacked Leader Curves */}
          <section className="space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold text-white">
                  {`01. ${data.leaders.length} 位大神各自${getRangeLabel(activeRange)}逐笔成交回放与充提全记录（单核独立大图）`}
                </h3>
                <p className="text-[11px] text-slate-400 mt-0.5">
                  {leaderViewMode === 'replay'
                    ? '逐笔回放净收益 (%)：全量分页拉取每一笔 Hyperliquid 成交，按 oid 归并并结合 $10.5 门槛跳过、实际跟单仓位闭环与实盘手续费+滑点真实模拟'
                    : leaderViewMode === 'bot'
                      ? '跟单风控映射：基于账户净值快照叠加 initEquity/1.5 分母保护与充提校准，消除大神大额提盈后小余额导致的假性暴跌/暴涨'
                      : leaderViewMode === 'pnl'
                        ? '累计实盘盈亏 ($)：展示纯交易净盈亏走势（不受充提余数分母缩放影响），可直接核对各月赚赔与真实充提金额'
                        : '账户裸 TWR (%)：已按精确充提时间戳校准 Modified Dietz（注：大神大额提现后若留小额余钱交易，裸 TWR 会被极小分母放大）'}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-3">
                <div className="flex flex-wrap items-center gap-1 p-1 bg-[#101622] border border-white/10 rounded-lg text-xs">
                  {(
                    [
                      { id: 'replay', label: '逐笔回放净收益 (%)' },
                      { id: 'bot', label: '跟单风控映射 (%)' },
                      { id: 'pnl', label: '累计实盘盈亏 ($)' },
                      { id: 'raw', label: '账户裸 TWR (%)' },
                    ] as const
                  ).map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => setLeaderViewMode(m.id)}
                      className={`px-2.5 py-1 rounded-md font-medium whitespace-nowrap transition-colors ${
                        leaderViewMode === m.id
                          ? 'bg-blue-600 text-white'
                          : 'text-slate-400 hover:text-white'
                      }`}
                    >
                      {m.label}
                    </button>
                  ))}
                </div>
                <span className="text-xs text-slate-400 font-mono tabular-nums whitespace-nowrap">
                  {activeRange === 'all'
                    ? `各自首笔起 ~ ${formatUtc8Date(globalMaxT)}（最长 ${globalSpanDays} 天）`
                    : `${formatUtc8Date(globalMinT)} ~ ${formatUtc8Date(globalMaxT)}（${getRangeLabel(activeRange)}）`}
                </span>
              </div>
            </div>
            <div className="space-y-6">
              {data.leaders.map((leader, idx) => {
                const meta = leaderMetaByAddr[leader.address] ?? {
                  short: leader.name,
                  color: LEADER_COLORS[idx % LEADER_COLORS.length],
                  role: '跟单核心',
                  defaultPct: 0,
                };
                return (
                  <LeaderCurveDetailCard
                    key={leader.address}
                    leader={leader}
                    replay={replayByAddr[leader.address]}
                    color={meta.color}
                    role={meta.role}
                    weightPct={activeWeightMap[leader.address] ?? meta.defaultPct}
                    viewMode={leaderViewMode}
                    globalMinT={globalMinT}
                    globalMaxT={globalMaxT}
                    useOwnTimeDomain={activeRange === 'all'}
                    rangeTag={activeRange}
                  />
                );
              })}
            </div>
          </section>

          {/* Section 2: Synthesized Proportional Copy-Trading Curve */}
          {(isReplaySynthActive || simResult) && (
            <section className="bg-[#101622] border border-white/10 rounded-xl p-5 space-y-5">
              {/* Top Title + View Toggles */}
              <div className="flex flex-wrap items-start justify-between gap-4 border-b border-white/10 pb-4">
                <div>
                  <h3 className="text-sm font-semibold text-white">
                    {`02. 合成按比例跟仓${getRangeLabel(activeRange)}收益曲线（${leaderList.length} 核同台联合回测 · ${
                      isReplaySynthActive ? '逐笔成交回放引擎' : 'Portfolio 净值快照对照'
                    }）`}
                  </h3>
                  <p className="text-xs text-slate-400 mt-1">
                    {`当前组合 ${leaderList.map((l) => l.name).join(' + ')} ${
                      activeRange === 'all' ? '共同在线周期为' : '回放周期为'
                    } ${formatUtc8Date(jointStartMs)} ~ ${formatUtc8Date(jointEndMs)}（共 ${jointSpanDays} 天）`}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <div
                    className="flex items-center gap-1 p-1 bg-[#090d14] border border-white/10 rounded-lg text-xs"
                    role="group"
                    aria-label="合成回测引擎切换"
                  >
                    <button
                      type="button"
                      onClick={() => setSynthEngine('fills_replay')}
                      className={`px-2.5 py-1 rounded-md font-medium whitespace-nowrap transition-colors ${
                        synthEngine === 'fills_replay'
                          ? 'bg-emerald-600 text-white'
                          : 'text-slate-400 hover:text-white'
                      }`}
                    >
                      逐笔真实回放引擎
                    </button>
                    <button
                      type="button"
                      onClick={() => setSynthEngine('portfolio_twr')}
                      className={`px-2.5 py-1 rounded-md font-medium whitespace-nowrap transition-colors ${
                        synthEngine === 'portfolio_twr'
                          ? 'bg-blue-600 text-white'
                          : 'text-slate-400 hover:text-white'
                      }`}
                    >
                      Portfolio 快照对照
                    </button>
                  </div>

                  <div className="flex items-center gap-1 p-1 bg-[#090d14] border border-white/10 rounded-lg text-xs">
                    <button
                      type="button"
                      onClick={() => setYUnit('pct')}
                      className={`px-2.5 py-1 rounded-md font-medium whitespace-nowrap transition-colors ${
                        yUnit === 'pct' ? 'bg-blue-600 text-white' : 'text-slate-400 hover:text-white'
                      }`}
                    >
                      收益率 (%)
                    </button>
                    <button
                      type="button"
                      onClick={() => setYUnit('usd')}
                      className={`px-2.5 py-1 rounded-md font-medium whitespace-nowrap transition-colors ${
                        yUnit === 'usd' ? 'bg-blue-600 text-white' : 'text-slate-400 hover:text-white'
                      }`}
                    >
                      模拟净值 ($)
                    </button>
                  </div>

                  <button
                    type="button"
                    onClick={() => setShowOverlayLeaders((v) => !v)}
                    className={`px-3 py-1.5 rounded-lg border text-xs font-medium whitespace-nowrap transition-colors ${
                      showOverlayLeaders
                        ? 'bg-blue-600/20 border-blue-500/40 text-blue-300'
                        : 'bg-[#090d14] border-white/10 text-slate-300 hover:text-white'
                    }`}
                  >
                    {showOverlayLeaders ? '隐藏单核对比线' : '叠加单核曲线对比'}
                  </button>

                  <button
                    type="button"
                    onClick={() => setUseLogScale((v) => !v)}
                    className={`px-3 py-1.5 rounded-lg border text-xs font-medium whitespace-nowrap transition-colors ${
                      useLogScale
                        ? 'bg-emerald-600/20 border-emerald-500/40 text-emerald-300'
                        : 'bg-[#090d14] border-white/10 text-slate-300 hover:text-white'
                    }`}
                  >
                    {useLogScale ? '对数坐标 (Log)' : '线性坐标'}
                  </button>
                </div>
              </div>

              {/* Controls Bar */}
              <div className="flex flex-wrap items-center gap-x-6 gap-y-3 pb-4 border-b border-white/10 text-xs">
                {/* Initial Capital */}
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-slate-400 whitespace-nowrap">起始本金:</span>
                  {[1000, 1500, 2000, 3000, 5000].map((amt) => (
                    <button
                      key={amt}
                      type="button"
                      onClick={() => setInitialCapital(amt)}
                      className={`px-2.5 py-1 rounded-md font-mono tabular-nums border whitespace-nowrap transition-colors ${
                        initialCapital === amt
                          ? 'bg-blue-600 border-blue-500 text-white'
                          : 'bg-[#090d14] border-white/10 text-slate-300 hover:text-white'
                      }`}
                    >
                      ${amt.toLocaleString('en-US')}
                    </button>
                  ))}
                  {configuredEquity !== null && (
                    <button
                      type="button"
                      onClick={() => setInitialCapital(configuredEquity)}
                      className={`px-2.5 py-1 rounded-md font-mono tabular-nums border whitespace-nowrap transition-colors ${
                        initialCapital === configuredEquity
                          ? 'bg-blue-600 border-blue-500 text-white'
                          : 'bg-[#090d14] border-white/10 text-blue-300 hover:text-white'
                      }`}
                    >
                      我的净值 ${configuredEquity}
                    </button>
                  )}
                  <input
                    type="number"
                    min={50}
                    step={100}
                    aria-label="起始跟单本金"
                    value={initialCapital}
                    onChange={(e) => setInitialCapital(Math.max(50, Number(e.target.value) || 50))}
                    className="w-24 px-2.5 py-1 rounded-md bg-[#090d14] border border-white/15 font-mono tabular-nums text-white focus:outline-none focus:border-blue-500"
                  />
                </div>

                {/* Weight Allocation Preset */}
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-slate-400 whitespace-nowrap">跟仓比例:</span>
                  <div className="flex flex-wrap items-center gap-1 p-1 bg-[#090d14] border border-white/10 rounded-lg">
                    {(
                      [
                        {
                          id: 'configured',
                          label: `当前配置比例 (${leaderList.map((l) => l.defaultPct.toFixed(0)).join('/')})`,
                        },
                        {
                          id: 'equal',
                          label: `等权均分 (${(100 / Math.max(1, leaderList.length)).toFixed(0)}%×${leaderList.length})`,
                        },
                        { id: 'custom', label: '临时调参试算' },
                      ] as const
                    ).map((m) => (
                      <button
                        key={m.id}
                        type="button"
                        onClick={() => setSimMode(m.id)}
                        className={`px-2.5 py-1 rounded-md font-medium whitespace-nowrap transition-colors ${
                          simMode === m.id
                            ? 'bg-blue-600 text-white'
                            : 'text-slate-400 hover:text-white'
                        }`}
                      >
                        {m.label}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Rebalance + Fee + Protection Floor */}
                <div className="flex flex-wrap items-center gap-2">
                  {!isReplaySynthActive && (
                    <button
                      type="button"
                      onClick={() => setUseProtectedScale((v) => !v)}
                      className={`px-2.5 py-1.5 rounded-md border whitespace-nowrap transition-colors ${
                        useProtectedScale
                          ? 'bg-emerald-500/15 border-emerald-500/35 text-emerald-300'
                          : 'bg-[#090d14] border-white/10 text-slate-300 hover:text-white'
                      }`}
                    >
                      {useProtectedScale ? '分母保护: 已开启 (initEq/1.5)' : '分母保护: 已关闭 (裸TWR)'}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() =>
                      setRebalanceMode((m) =>
                        m === 'dynamic_rebalance' ? 'independent_buckets' : 'dynamic_rebalance'
                      )
                    }
                    className={`px-2.5 py-1.5 rounded-md border whitespace-nowrap transition-colors ${
                      rebalanceMode === 'dynamic_rebalance'
                        ? 'bg-blue-500/15 border-blue-500/35 text-blue-200'
                        : 'bg-amber-500/15 border-amber-500/35 text-amber-200'
                    }`}
                  >
                    模式:{' '}
                    {rebalanceMode === 'dynamic_rebalance'
                      ? '随净值动态配比 (实盘默认)'
                      : '分仓独立复利 (理论对比)'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setApplyFeeDrag((v) => !v)}
                    className={`px-2.5 py-1.5 rounded-md border whitespace-nowrap transition-colors ${
                      applyFeeDrag
                        ? 'bg-amber-500/15 border-amber-500/35 text-amber-300'
                        : 'bg-[#090d14] border-white/10 text-slate-300 hover:text-white'
                    }`}
                  >
                    {applyFeeDrag
                      ? isReplaySynthActive
                        ? '实盘费率+滑点: 4.5/7bps+2bps'
                        : '已扣保守费率 (-1.45%/月)'
                      : '零磨损毛收益对照'}
                  </button>
                </div>
              </div>

              {/* Explicit Mode Comparison & Live Engine Confirmation Note */}
              <div className="px-3.5 py-2.5 rounded-lg bg-[#090d14] border border-white/8 text-[11px] text-slate-300 leading-relaxed">
                <strong className="text-blue-300 font-medium">
                  实盘引擎当前采用「随净值动态配比」：
                </strong>
                代码（<code className="font-mono text-slate-200">botEngine.ts</code>）每次跟单都以你账户
                <strong>
                  实时总净值 × 当前配置配比（
                  {leaderList.map((l) => `${l.name} ${l.defaultPct.toFixed(0)}%`).join(' / ')}）
                </strong>
                自动再平衡下单——赚得多的核心利润会动态分摊给其他核心，从而把组合回撤锁在低位；而
                <strong className="text-amber-300 font-medium">「分仓独立复利」</strong>
                模拟把本金切入 {leaderList.length} 个互不匀仓的子钱包各自滚雪球，不进行跨核利润再平衡。
              </div>

              {/* Custom weights input row when custom mode selected */}
              {simMode === 'custom' && (
                <div className="flex flex-wrap items-center gap-4 pb-4 border-b border-white/10 text-xs">
                  {leaderList.map((item) => (
                    <label key={item.address} className="flex items-center gap-2 text-slate-300">
                      <span
                        className="w-2 h-2 rounded-sm"
                        style={{ backgroundColor: item.color }}
                        aria-hidden="true"
                      />
                      <span>{item.name} (%)</span>
                      <input
                        type="number"
                        min={0}
                        max={1000}
                        value={customPcts[item.address] ?? 0}
                        onChange={(e) =>
                          setCustomPcts((prev) => ({
                            ...prev,
                            [item.address]: Math.max(0, Number(e.target.value) || 0),
                          }))
                        }
                        className="w-16 px-2 py-1 rounded bg-[#090d14] border border-white/15 font-mono tabular-nums text-white"
                      />
                    </label>
                  ))}
                  <span className="text-slate-400 font-mono tabular-nums">
                    输入合计 {customSum.toFixed(0)}%（计算时自动归一化为 100%）
                  </span>
                </div>
              )}

              {/* 4-Column Quantitative Summary Strip */}
              {isReplaySynthActive && replaySynth ? (
                <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
                  <div>
                    <div className="text-xs text-slate-400">
                      {getRangeLabel(activeRange)}模拟期末净值 ({applyFeeDrag ? '扣费+滑点后' : '零磨损'})
                    </div>
                    <div className="text-xl font-bold font-mono tabular-nums text-white mt-1">
                      {fmtUsd(replaySynth.finalNetEquityUsd)}
                    </div>
                    <div className="text-xs font-mono tabular-nums text-emerald-400 mt-0.5">
                      净盈利 {fmtSignedUsd(replaySynth.finalNetEquityUsd - replaySynth.initialCapitalUsd)} · 毛净值{' '}
                      {fmtUsd(replaySynth.finalGrossEquityUsd, 0)}
                    </div>
                  </div>
                  <div>
                    <div className="text-xs text-slate-400">逐笔回放合成净收益率</div>
                    <div
                      className={`text-xl font-bold font-mono tabular-nums mt-1 ${
                        replaySynth.netReturnPct >= 0 ? 'text-emerald-400' : 'text-red-400'
                      }`}
                    >
                      {formatCompactPct(replaySynth.netReturnPct)}
                    </div>
                    <div className="text-xs font-mono tabular-nums text-slate-400 mt-0.5">
                      毛收益 {formatCompactPct(replaySynth.grossReturnPct)} · 起投{' '}
                      {fmtUsd(replaySynth.initialCapitalUsd, 0)} ·{' '}
                      {leaderList.map((l) => (activeWeightMap[l.address] ?? 0).toFixed(0)).join('/')}
                    </div>
                  </div>
                  <div>
                    <div className="text-xs text-slate-400">合成历史最大回撤</div>
                    <div className="text-xl font-bold font-mono tabular-nums text-red-400 mt-1">
                      -{replaySynth.netMaxDrawdownPct.toFixed(1)}%
                    </div>
                    <div className="text-xs font-mono tabular-nums text-slate-400 mt-0.5">
                      Calmar {replaySynth.netCalmarRatio.toFixed(2)} · 胜日率 {replaySynth.winDayRatePct}% (
                      {replaySynth.positiveDays}/{replaySynth.totalDays}天)
                    </div>
                  </div>
                  <div>
                    <div className="text-xs text-slate-400">全量逐笔重放 & 磨损审计</div>
                    <div className="text-xl font-bold font-mono tabular-nums text-white mt-1">
                      {replaySynth.totalFills.toLocaleString()}{' '}
                      <span className="text-xs font-normal text-slate-400">
                        笔 ({replaySynth.totalOrders.toLocaleString()} 单)
                      </span>
                    </div>
                    <div className="text-xs font-mono tabular-nums text-slate-400 mt-0.5">
                      $10.5直通率 {replaySynth.passRateOrderPct}% · 磨损{' '}
                      <span className="text-amber-300">
                        -{fmtUsd(replaySynth.totalCopyFeesUsd + replaySynth.totalCopySlippageUsd, 1)}
                      </span>
                    </div>
                  </div>
                </div>
              ) : simResult ? (
                <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
                  <div>
                    <div className="text-xs text-slate-400">
                      {getRangeLabel(activeRange)}模拟期末净值
                    </div>
                    <div className="text-xl font-bold font-mono tabular-nums text-white mt-1">
                      {fmtUsd(simResult.finalEquityUsd)}
                    </div>
                    <div className="text-xs font-mono tabular-nums text-emerald-400 mt-0.5">
                      净盈利 {fmtSignedUsd(simResult.netProfitUsd)}
                    </div>
                  </div>
                  <div>
                    <div className="text-xs text-slate-400">
                      {getRangeLabel(activeRange)}合成累计收益率
                    </div>
                    <div
                      className={`text-xl font-bold font-mono tabular-nums mt-1 ${
                        simResult.totalReturnPct >= 0 ? 'text-emerald-400' : 'text-red-400'
                      }`}
                    >
                      {formatCompactPct(simResult.totalReturnPct)}
                    </div>
                    <div className="text-xs font-mono tabular-nums text-slate-400 mt-0.5">
                      起投 {fmtUsd(simResult.initialCapitalUsd, 0)} ·{' '}
                      {leaderList.map((l) => (activeWeightMap[l.address] ?? 0).toFixed(0)).join('/')}
                    </div>
                  </div>
                  <div>
                    <div className="text-xs text-slate-400">合成历史最大回撤</div>
                    <div className="text-xl font-bold font-mono tabular-nums text-red-400 mt-1">
                      -{simResult.maxDrawdownPct.toFixed(1)}%
                    </div>
                    <div className="text-xs font-mono tabular-nums text-slate-400 mt-0.5">
                      收益回撤比 (Calmar) {simResult.calmarRatio.toFixed(1)}
                    </div>
                  </div>
                  <div>
                    <div className="text-xs text-slate-400">周期胜率 & 极端波动</div>
                    <div className="text-xl font-bold font-mono tabular-nums text-white mt-1">
                      {simResult.winPeriodRatePct}%
                    </div>
                    <div className="text-xs font-mono tabular-nums text-slate-400 mt-0.5">
                      {simResult.positivePeriods}/{simResult.totalPeriods} 期盈利 · 最差{' '}
                      <span className="text-red-400">{simResult.worstPeriodPct.toFixed(1)}%</span>
                    </div>
                  </div>
                </div>
              ) : null}

              {/* Hover Inspector Line */}
              <div className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5 rounded-lg bg-[#090d14] border border-white/8 text-xs font-mono tabular-nums">
                <div className="flex flex-wrap items-center gap-3">
                  <span className="text-slate-400">
                    日期 <strong className="text-white">{activeSimPoint?.date ?? '--'}</strong>
                  </span>
                  <span aria-hidden="true" className="text-slate-600">·</span>
                  <span>
                    合成净值{' '}
                    <strong className="text-emerald-400">
                      {activeSimPoint ? fmtUsd(activeSimPoint.portfolioEquityUsd) : '--'}
                    </strong>
                  </span>
                  <span aria-hidden="true" className="text-slate-600">·</span>
                  <span>
                    合成收益{' '}
                    <strong
                      className={
                        activeSimPoint && activeSimPoint.portfolioReturnPct >= 0
                          ? 'text-emerald-400'
                          : 'text-red-400'
                      }
                    >
                      {activeSimPoint ? formatCompactPct(activeSimPoint.portfolioReturnPct) : '--'}
                    </strong>
                  </span>
                  <span aria-hidden="true" className="text-slate-600">·</span>
                  <span>
                    当时回撤{' '}
                    <strong className="text-red-400">
                      {activeSimPoint ? `-${activeSimPoint.drawdownPct.toFixed(1)}%` : '--'}
                    </strong>
                  </span>
                  {isReplaySynthActive && activeSimPoint && (
                    <>
                      <span aria-hidden="true" className="text-slate-600">·</span>
                      <span className="text-slate-300">
                        当日成交 {activeSimPoint.dailyFillsCount ?? 0} 笔 · 跟单额{' '}
                        {fmtUsd(activeSimPoint.dailyCopyVolumeUsd ?? 0, 0)} · 手续费{' '}
                        {fmtUsd(activeSimPoint.dailyCopyFeeUsd ?? 0, 2)}
                      </span>
                    </>
                  )}
                </div>
                {activeSimPoint && (
                  <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-400">
                    {leaderList.map((item) => (
                      <span key={item.address}>
                        <span style={{ color: item.color }}>{item.name}</span>{' '}
                        {formatCompactPct(activeSimPoint.leaderReturnsPct[item.address] ?? 0)} (
                        {((activeSimPoint.weights[item.address] ?? 0) * 100).toFixed(0)}%)
                      </span>
                    ))}
                  </div>
                )}
              </div>

              {/* Main Synthesized Equity/Return Curve + Underwater Drawdown Strip */}
              <div className="space-y-2 select-none">
                <svg
                  viewBox={`0 0 ${chartGeom.width} ${chartGeom.mainH}`}
                  className="w-full h-auto overflow-hidden"
                  role="img"
                  aria-label="合成按比例跟仓一年收益曲线"
                  onMouseLeave={() => setHoverIdx(null)}
                >
                  <defs>
                    <linearGradient id={mainGradId} x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="#10b981" stopOpacity="0.26" />
                      <stop offset="100%" stopColor="#10b981" stopOpacity="0.01" />
                    </linearGradient>
                    <clipPath id={mainClipId}>
                      <rect
                        x={chartGeom.padL - 2}
                        y={chartGeom.padT - 4}
                        width={chartGeom.innerW + 4}
                        height={chartGeom.innerH + 8}
                      />
                    </clipPath>
                  </defs>

                  {chartGeom.yTicks.map((val, i) => {
                    const y = chartGeom.toY(val);
                    return (
                      <g key={i}>
                        <line
                          x1={chartGeom.padL}
                          x2={chartGeom.width - chartGeom.padR}
                          y1={y}
                          y2={y}
                          stroke="rgba(255,255,255,0.06)"
                          strokeWidth="1"
                        />
                        <text
                          x={chartGeom.padL - 8}
                          y={y + 3.5}
                          textAnchor="end"
                          fill="#94a3b8"
                          fontSize="11"
                          className="font-mono"
                        >
                          {formatAxisValue(val, yUnit)}
                        </text>
                      </g>
                    );
                  })}

                  {chartGeom.zeroRefY !== null && (
                    <line
                      x1={chartGeom.padL}
                      x2={chartGeom.width - chartGeom.padR}
                      y1={chartGeom.zeroRefY}
                      y2={chartGeom.zeroRefY}
                      stroke="rgba(148,163,184,0.35)"
                      strokeDasharray="4 4"
                      strokeWidth="1"
                    />
                  )}

                  <g clipPath={`url(#${mainClipId})`}>
                    {showOverlayLeaders &&
                      leaderList.map((item) => (
                        <path
                          key={item.address}
                          d={chartGeom.overlayPaths[item.address] ?? ''}
                          fill="none"
                          stroke={item.color}
                          strokeWidth="1.5"
                          strokeOpacity="0.75"
                          strokeDasharray="4 2"
                        />
                      ))}

                    <path d={chartGeom.portArea} fill={`url(#${mainGradId})`} />
                    <path
                      d={chartGeom.portPath}
                      fill="none"
                      stroke="#10b981"
                      strokeWidth="2.5"
                      strokeLinejoin="round"
                    />
                  </g>

                  {activeSimIdx !== null && activeSimPoint && (
                    <>
                      <line
                        x1={chartGeom.toX(activeSimIdx)}
                        x2={chartGeom.toX(activeSimIdx)}
                        y1={chartGeom.padT}
                        y2={chartGeom.padT + chartGeom.innerH}
                        stroke="rgba(255,255,255,0.28)"
                        strokeDasharray="3 3"
                        strokeWidth="1"
                      />
                      <circle
                        cx={chartGeom.toX(activeSimIdx)}
                        cy={chartGeom.toY(
                          yUnit === 'usd'
                            ? activeSimPoint.portfolioEquityUsd
                            : activeSimPoint.portfolioReturnPct
                        )}
                        r="5"
                        fill="#10b981"
                        stroke="#090d14"
                        strokeWidth="2"
                      />
                    </>
                  )}

                  {chartGeom.xTicks.map((tk, i) => (
                    <text
                      key={i}
                      x={tk.x}
                      y={chartGeom.mainH - 6}
                      textAnchor={tk.anchor}
                      fill="#64748b"
                      fontSize="11"
                      className="font-mono"
                    >
                      {tk.label}
                    </text>
                  ))}

                  {chartGeom.pts.map((p, idx) => {
                    const currX = chartGeom.toX(idx);
                    const left =
                      idx === 0 ? chartGeom.padL : (chartGeom.toX(idx - 1) + currX) / 2;
                    const right =
                      idx === chartGeom.pts.length - 1
                        ? chartGeom.padL + chartGeom.innerW
                        : (currX + chartGeom.toX(idx + 1)) / 2;
                    return (
                      <rect
                        key={`${p.t}-${idx}`}
                        x={left}
                        y={chartGeom.padT}
                        width={Math.max(2, right - left)}
                        height={chartGeom.innerH}
                        fill="transparent"
                        onMouseEnter={() => setHoverIdx(idx)}
                      />
                    );
                  })}
                </svg>

                {/* Underwater Drawdown Chart */}
                <div className="pt-2 border-t border-white/8">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400 mb-1">
                    <span>
                      合成组合水下回撤走势（从历史最高净值跌落的幅度，0% = 刚创新高）
                    </span>
                    <span className="font-mono tabular-nums text-red-400">
                      最大回撤 -
                      {(isReplaySynthActive && replaySynth
                        ? replaySynth.netMaxDrawdownPct
                        : simResult?.maxDrawdownPct ?? 0
                      ).toFixed(1)}
                      %
                    </span>
                  </div>
                  <svg
                    viewBox={`0 0 ${chartGeom.width} ${chartGeom.ddH}`}
                    className="w-full h-auto overflow-hidden"
                    role="img"
                    aria-label="合成组合回撤曲线"
                  >
                    <defs>
                      <linearGradient id={ddGradId} x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0%" stopColor="#ef4444" stopOpacity="0.06" />
                        <stop offset="100%" stopColor="#ef4444" stopOpacity="0.34" />
                      </linearGradient>
                    </defs>
                    <line
                      x1={chartGeom.padL}
                      x2={chartGeom.width - chartGeom.padR}
                      y1={8}
                      y2={8}
                      stroke="rgba(255,255,255,0.1)"
                      strokeWidth="1"
                    />
                    <text
                      x={chartGeom.padL - 8}
                      y={12}
                      textAnchor="end"
                      fill="#64748b"
                      fontSize="10"
                      className="font-mono"
                    >
                      0%
                    </text>
                    <text
                      x={chartGeom.padL - 8}
                      y={chartGeom.ddH - 12}
                      textAnchor="end"
                      fill="#f87171"
                      fontSize="10"
                      className="font-mono"
                    >
                      {chartGeom.ddMin.toFixed(0)}%
                    </text>
                    <path d={chartGeom.ddArea} fill={`url(#${ddGradId})`} />
                    <path d={chartGeom.ddPath} fill="none" stroke="#ef4444" strokeWidth="1.5" />
                    {activeSimIdx !== null && (
                      <line
                        x1={chartGeom.toX(activeSimIdx)}
                        x2={chartGeom.toX(activeSimIdx)}
                        y1={8}
                        y2={chartGeom.ddH - 14}
                        stroke="rgba(255,255,255,0.22)"
                        strokeDasharray="2 2"
                      />
                    )}
                  </svg>
                </div>
              </div>

              {/* Legend & Methodology Footnote */}
              <div className="pt-3 border-t border-white/8 flex flex-wrap items-center justify-between gap-3 text-xs text-slate-400">
                <div className="flex flex-wrap items-center gap-4">
                  <span className="inline-flex items-center gap-1.5 text-slate-200">
                    <span className="w-3 h-0.5 bg-emerald-400 inline-block" aria-hidden="true" />
                    合成跟仓曲线
                  </span>
                  {showOverlayLeaders &&
                    leaderList.map((item) => (
                      <span key={item.address} className="inline-flex items-center gap-1.5">
                        <span
                          className="w-3 h-0.5 inline-block"
                          style={{ backgroundColor: item.color }}
                          aria-hidden="true"
                        />
                        {item.name}
                      </span>
                    ))}
                </div>
                <div className="text-[11px] font-mono tabular-nums">
                  {reached3000Date
                    ? `达成 $3,000 里程碑日期: ${reached3000Date}`
                    : '未达 $3,000 线'}
                  {' · '}
                  {reached4000Date
                    ? `达成 $4,000 里程碑日期: ${reached4000Date}`
                    : '未达 $4,000 线'}
                </div>
              </div>
              <p className="text-[11px] text-slate-500 leading-relaxed">
                {isReplaySynthActive
                  ? `说明：「逐笔真实回放引擎」通过 Hyperliquid userFillsByTime(startTime=0, aggregateByTime=false) 分页拉取全量成交并按 oid 归并订单，结合实时资产净值比与本引擎 $10.5 最小下单门槛跳过、持仓闭环比例缩放，并在每笔模拟跟单成交上扣减零售端 Taker 手续费（Crypto 4.5 bps / XYZ 7.0 bps）与 2.0 bps 滑点磨损。历史回放不代表未来实盘收益。`
                  : `说明：依据 Hyperliquid 主网公开 portfolio.allTime、近 30 天 month 与 userNonFundingLedgerUpdates ${getRangeLabel(activeRange)}充提流水，按精确时间加权 Modified Dietz 算法剥离充提干扰；开启 initEquity / 1.5 分母保护以对冲大额提盈放大偏差，历史回测不代表未来实盘收益。`}
              </p>
            </section>
          )}
        </>
      ) : null}
    </div>
  );
}

import { ANCHOR_ADDR, ENGINE_CONSTANTS, LEADERS, type LedgerUpdateEvent } from './copyLogic';

const DAY_MS = 24 * 3600 * 1000;

export interface LeaderRawPoint {
  t: number;
  av: number;
  pnl: number;
}

export interface LedgerCashflow {
  t: number;
  amt: number;
}

export interface LeaderCashflowEvent {
  id: string;
  t: number;
  date: string;
  dateTimeStr: string;
  direction: 'in' | 'out';
  type: string;
  label: string;
  token: string;
  amountUsd: number;
  signedUsd: number;
}

export interface MonthlyLeaderSummary {
  month: string; // YYYY-MM
  label: string; // YY/MM
  pnlUsd: number;
  flowUsd: number;
  inflowUsd: number;
  outflowUsd: number;
  endAvUsd: number;
  pointCount: number;
}

export interface Leader1yPoint {
  t: number;
  date: string;
  av: number;
  pnl: number;
  dpnl: number;
  flow: number;
  returnPct: number;
  drawdownPct: number;
  botReturnPct: number;
  botDrawdownPct: number;
  pnlDrawdownUsd: number;
  pnlDrawdownPct: number;
}

export interface Leader1yStats {
  address: string;
  name: string;
  return1yPct: number;
  finalNav: number;
  maxDrawdownPct: number;
  winRatePct: number;
  positivePeriods: number;
  totalPeriods: number;
  botReturn1yPct: number;
  botFinalNav: number;
  botMaxDrawdownPct: number;
  botWinRatePct: number;
  botPositivePeriods: number;
  maxPnlDrawdownUsd: number;
  maxPnlDrawdownPct: number;
  netPnl1yUsd: number;
  startEquityUsd: number;
  endEquityUsd: number;
  floorEquityUsd: number;
  startDate: string;
  endDate: string;
  allTimeVolumeUsd: number;
  totalInflow1yUsd: number;
  totalOutflow1yUsd: number;
  netFlow1yUsd: number;
  ledgerEvents: LeaderCashflowEvent[];
  monthlyStats: MonthlyLeaderSummary[];
  points: Leader1yPoint[];
}

export interface AlignedTimelineRow {
  t: number;
  date: string;
  navByLeader: Record<string, number>;
  returnPctByLeader: Record<string, number>;
}

export interface SimulatedPortfolioPoint {
  t: number;
  date: string;
  portfolioNav: number;
  portfolioReturnPct: number;
  portfolioEquityUsd: number;
  drawdownPct: number;
  tier: 1 | 2 | 3;
  weights: Record<string, number>;
  leaderReturnsPct: Record<string, number>;
}

export interface CopySimulationResult {
  points: SimulatedPortfolioPoint[];
  initialCapitalUsd: number;
  finalEquityUsd: number;
  netProfitUsd: number;
  totalReturnPct: number;
  maxDrawdownPct: number;
  calmarRatio: number;
  winPeriodRatePct: number;
  positivePeriods: number;
  totalPeriods: number;
  bestPeriodPct: number;
  worstPeriodPct: number;
  reached2200Date: string | null;
  reached3000Date: string | null;
  reached4000Date: string | null;
}

export interface CopySimulationOptions {
  initialCapitalUsd: number;
  mode: 'configured' | 'equal' | 'fleet_4core' | 'trio' | 'dual' | 'custom' | 'auto_hysteresis';
  customWeights?: Record<string, number>;
  rebalanceMode: 'dynamic_rebalance' | 'independent_buckets';
  applyFeeDrag: boolean;
  monthlyFeeDragPct?: number;
}

export function formatUtc8Date(tsMs: number): string {
  const d = new Date(tsMs + 8 * 3600 * 1000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function formatUtc8DateTime(tsMs: number): string {
  const d = new Date(tsMs + 8 * 3600 * 1000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${y}-${m}-${day} ${hh}:${mm}`;
}

export function mergePortfolioAllTimeWithMonth(
  allAv: [number, string | number][],
  allPnl: [number, string | number][],
  monthAv: [number, string | number][],
  monthPnl: [number, string | number][]
): {
  avHistory: [number, string | number][];
  pnlHistory: [number, string | number][];
} {
  const toPts = (
    avArr: [number, string | number][],
    pnlArr: [number, string | number][]
  ): LeaderRawPoint[] => {
    const len = Math.min(avArr.length, pnlArr.length);
    const pts: LeaderRawPoint[] = [];
    for (let i = 0; i < len; i++) {
      const t = Number(avArr[i]?.[0] ?? 0);
      const av = Number(avArr[i]?.[1] ?? 0);
      const pnl = Number(pnlArr[i]?.[1] ?? 0);
      if (Number.isFinite(t) && t > 0 && Number.isFinite(av) && Number.isFinite(pnl)) {
        pts.push({ t, av, pnl });
      }
    }
    pts.sort((a, b) => a.t - b.t);
    return pts;
  };

  const allPts = toPts(allAv, allPnl);
  const monthPts = toPts(monthAv, monthPnl);

  if (allPts.length === 0) {
    return {
      avHistory: monthPts.map((p) => [p.t, p.av]),
      pnlHistory: monthPts.map((p) => [p.t, p.pnl]),
    };
  }
  if (monthPts.length < 2) {
    return {
      avHistory: allPts.map((p) => [p.t, p.av]),
      pnlHistory: allPts.map((p) => [p.t, p.pnl]),
    };
  }

  const mStart = monthPts[0].t;
  const allLast = allPts[allPts.length - 1];
  const monthLast = monthPts[monthPts.length - 1];

  let offset = 0;
  if (Math.abs(allLast.t - monthLast.t) <= 6 * 3600 * 1000) {
    offset = allLast.pnl - monthLast.pnl;
  } else {
    const allPnlAtStart = interpolateValueAt(
      allPts.map((p) => ({ t: p.t, val: p.pnl })),
      mStart
    );
    offset = allPnlAtStart - monthPts[0].pnl;
  }

  const combined: LeaderRawPoint[] = [];
  for (const p of allPts) {
    if (p.t < mStart - 60_000) {
      combined.push(p);
    }
  }
  for (const p of monthPts) {
    combined.push({ t: p.t, av: p.av, pnl: p.pnl + offset });
  }

  // Deduplicate timestamps within 1s, preferring the later/higher-res entry
  const deduped: LeaderRawPoint[] = [];
  for (const p of combined) {
    if (deduped.length > 0 && Math.abs(p.t - deduped[deduped.length - 1].t) < 1000) {
      deduped[deduped.length - 1] = p;
    } else {
      deduped.push(p);
    }
  }

  return {
    avHistory: deduped.map((p) => [p.t, p.av]),
    pnlHistory: deduped.map((p) => [p.t, p.pnl]),
  };
}

export function extractDetailedLedgerEvents(
  events: (LedgerUpdateEvent & { time?: number })[],
  leaderAddr: string,
  startMs = 0,
  endMs = Infinity
): LeaderCashflowEvent[] {
  const target = leaderAddr.toLowerCase();
  const stables = new Set(['USDC', 'USDH', 'USDT0']);
  const out: LeaderCashflowEvent[] = [];

  for (let idx = 0; idx < events.length; idx++) {
    const ev = events[idx];
    const t = Number(ev.time ?? 0);
    if (!Number.isFinite(t) || t <= 0 || t < startMs || t > endMs) continue;
    const d = ev.delta ?? {};
    const tp = String(d.type ?? '');
    const token = String(d.token ?? 'USDC');
    let signed = 0;
    let label = '';

    if (tp === 'deposit') {
      signed = Number(d.usdc ?? 0);
      label = '链上充值';
    } else if (tp === 'withdraw') {
      signed = -Number(d.usdc ?? 0);
      label = '账户提现';
    } else if (
      (tp === 'send' || tp === 'internalTransfer' || tp === 'subAccountTransfer') &&
      stables.has(token)
    ) {
      const src = String(d.user ?? '').toLowerCase();
      const dst = String(d.destination ?? '').toLowerCase();
      const rawAmt = Number(d.usdc ?? d.amount ?? 0);
      if (dst === target && src !== target) {
        signed = rawAmt;
        label = tp === 'subAccountTransfer' ? '子账户转入' : '钱包转入';
      } else if (src === target && dst !== target) {
        signed = -rawAmt;
        label = tp === 'subAccountTransfer' ? '子账户转出' : '钱包转出';
      }
    } else if (tp === 'spotTransfer') {
      const src = String(d.user ?? '').toLowerCase();
      const dst = String(d.destination ?? '').toLowerCase();
      const usdVal = Number(d.usdcValue ?? 0);
      if (usdVal >= 10 && dst === target && src !== target) {
        signed = usdVal;
        label = `现货转入(${token})`;
      } else if (usdVal >= 10 && src === target && dst !== target) {
        signed = -usdVal;
        label = `现货转出(${token})`;
      }
    } else if (tp === 'rewardsClaim') {
      signed = Number(d.amount ?? d.usdc ?? 0);
      label = '奖励领取';
    }

    const amountUsd = Math.abs(signed);
    if (Number.isFinite(signed) && amountUsd >= 10) {
      out.push({
        id: `${t}-${tp}-${idx}`,
        t,
        date: formatUtc8Date(t),
        dateTimeStr: formatUtc8DateTime(t),
        direction: signed >= 0 ? 'in' : 'out',
        type: tp,
        label,
        token,
        amountUsd: Number(amountUsd.toFixed(2)),
        signedUsd: Number(signed.toFixed(2)),
      });
    }
  }

  out.sort((a, b) => a.t - b.t);
  return out;
}

export function parseLedgerCashflows(
  events: (LedgerUpdateEvent & { time?: number })[],
  leaderAddr: string
): LedgerCashflow[] {
  const target = leaderAddr.toLowerCase();
  const out: LedgerCashflow[] = [];
  for (const ev of events) {
    const t = Number(ev.time ?? 0);
    if (!Number.isFinite(t) || t <= 0) continue;
    const d = ev.delta ?? {};
    const tp = d.type ?? '';
    let amt = 0;
    if (tp === 'deposit') {
      amt = Number(d.usdc ?? 0);
    } else if (tp === 'withdraw') {
      amt = -Number(d.usdc ?? 0);
    } else if (
      (tp === 'send' || tp === 'internalTransfer' || tp === 'subAccountTransfer') &&
      new Set(['USDC', 'USDH', 'USDT0']).has(d.token ?? 'USDC')
    ) {
      const src = String(d.user ?? '').toLowerCase();
      const dst = String(d.destination ?? '').toLowerCase();
      const rawAmt = Number(d.usdc ?? d.amount ?? 0);
      if (dst === target && src !== target) {
        amt = rawAmt;
      } else if (src === target && dst !== target) {
        amt = -rawAmt;
      }
    } else if (tp === 'spotTransfer') {
      const src = String(d.user ?? '').toLowerCase();
      const dst = String(d.destination ?? '').toLowerCase();
      const usdVal = Number(d.usdcValue ?? 0);
      if (dst === target && src !== target) amt = usdVal;
      else if (src === target && dst !== target) amt = -usdVal;
    }
    if (Number.isFinite(amt) && Math.abs(amt) > 0.01) {
      out.push({ t, amt });
    }
  }
  out.sort((a, b) => a.t - b.t);
  return out;
}

export interface RawNavPoint {
  t: number;
  nav: number;
  botNav: number;
  av: number;
  pnl: number;
  dpnl: number;
  flow: number;
}

export function buildRawNavSeries(
  avHistory: [number, string | number][],
  pnlHistory: [number, string | number][],
  options?: {
    ledgerCashflows?: LedgerCashflow[];
    floorEquityUsd?: number;
  }
): RawNavPoint[] {
  const len = Math.min(avHistory.length, pnlHistory.length);
  if (len === 0) return [];

  const pts: LeaderRawPoint[] = [];
  for (let i = 0; i < len; i++) {
    const t = Number(avHistory[i]?.[0] ?? 0);
    const av = Number(avHistory[i]?.[1] ?? 0);
    const pnl = Number(pnlHistory[i]?.[1] ?? 0);
    if (Number.isFinite(t) && t > 0 && Number.isFinite(av) && Number.isFinite(pnl)) {
      pts.push({ t, av, pnl });
    }
  }
  pts.sort((a, b) => a.t - b.t);
  if (pts.length === 0) return [];

  const cashflows = options?.ledgerCashflows ?? [];
  const floorEq = Math.max(0, Number(options?.floorEquityUsd ?? 0));

  let nav = 1.0;
  let botNav = 1.0;
  const out: RawNavPoint[] = [
    {
      t: pts[0].t,
      nav: 1.0,
      botNav: 1.0,
      av: pts[0].av,
      pnl: pts[0].pnl,
      dpnl: 0,
      flow: 0,
    },
  ];

  for (let i = 1; i < pts.length; i++) {
    const prev = pts[i - 1];
    const curr = pts[i];
    const dt = Math.max(1, curr.t - prev.t);
    const dpnl = curr.pnl - prev.pnl;
    const flow = curr.av - prev.av - dpnl;

    let weightedFlow = 0.5 * flow;
    if (cashflows.length > 0) {
      const evs = cashflows.filter((c) => c.t > prev.t && c.t <= curr.t);
      if (evs.length > 0) {
        let ledgerSum = 0;
        let twSum = 0;
        for (const c of evs) {
          const w = Math.min(1, Math.max(0, (curr.t - c.t) / dt));
          twSum += w * c.amt;
          ledgerSum += c.amt;
        }
        const unattributed = flow - ledgerSum;
        weightedFlow = twSum + 0.5 * unattributed;
      }
    }

    let rawBase = prev.av + weightedFlow;
    // Empty-out withdrawal at end of interval (e.g. withdrew nearly entire wallet after trading loss)
    if (curr.av < 500 && flow < -prev.av * 0.5) {
      rawBase = Math.max(rawBase, prev.av);
    } else if (prev.av < 500 && flow > 5000) {
      // Fresh capital funded into an empty/dust wallet
      rawBase = Math.max(rawBase, curr.av - dpnl);
    }

    let r = 0;
    if ((prev.av >= 100 || flow > 5000) && rawBase >= 200) {
      r = dpnl / rawBase;
      if (r <= -0.99) r = -0.99;
      if (!Number.isFinite(r)) r = 0;
    }

    const botBase = Math.max(rawBase, floorEq > 0 ? floorEq : 200);
    let rBot = 0;
    if (botBase > 0) {
      rBot = dpnl / botBase;
      if (rBot <= -0.99) rBot = -0.99;
      if (!Number.isFinite(rBot)) rBot = 0;
    }

    nav = nav * (1 + r);
    botNav = botNav * (1 + rBot);
    out.push({
      t: curr.t,
      nav,
      botNav,
      av: curr.av,
      pnl: curr.pnl,
      dpnl,
      flow,
    });
  }

  return out;
}

export function interpolateValueAt(
  series: { t: number; val: number }[],
  ts: number
): number {
  if (series.length === 0) return 0;
  if (ts <= series[0].t) return series[0].val;
  if (ts >= series[series.length - 1].t) return series[series.length - 1].val;
  for (let i = 1; i < series.length; i++) {
    if (ts <= series[i].t) {
      const span = series[i].t - series[i - 1].t;
      if (span <= 0) return series[i].val;
      const alpha = (ts - series[i - 1].t) / span;
      return series[i - 1].val + alpha * (series[i].val - series[i - 1].val);
    }
  }
  return series[series.length - 1].val;
}

/**
 * Point-in-time lookup for backtests: return only the latest observation at or
 * before `ts`. Never use the next (future) snapshot. Before the first
 * observation, the first value is used only as a normalization anchor, so the
 * aligned return stays flat until an actual observation becomes available.
 */
export function asOfValueAt(
  series: { t: number; val: number }[],
  ts: number
): number {
  if (series.length === 0) return 0;
  if (ts <= series[0].t) return series[0].val;
  if (ts >= series[series.length - 1].t) return series[series.length - 1].val;

  let lo = 0;
  let hi = series.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (series[mid].t <= ts) lo = mid;
    else hi = mid;
  }
  return series[lo].val;
}

export function computeLeader1yStats(params: {
  address: string;
  name: string;
  avHistory: [number, string | number][];
  pnlHistory: [number, string | number][];
  startMs: number;
  endMs: number;
  allTimeVolumeUsd?: number;
  ledgerCashflows?: LedgerCashflow[];
  ledgerEvents?: LeaderCashflowEvent[];
  floorEquityUsd?: number;
}): Leader1yStats {
  const firstAvVal = Number(params.avHistory[0]?.[1] ?? 0);
  const inferredCustomFloor =
    Number.isFinite(firstAvVal) && firstAvVal > 0 ? Math.max(1000, firstAvVal * 0.5) : 10000;
  const defaultFloor =
    params.floorEquityUsd && params.floorEquityUsd > 0
      ? params.floorEquityUsd
      : LEADERS[params.address]
        ? LEADERS[params.address].initEquity / ENGINE_CONSTANTS.MAX_RATIO_MULT
        : inferredCustomFloor;

  const rawSeries = buildRawNavSeries(params.avHistory, params.pnlHistory, {
    ledgerCashflows: params.ledgerCashflows,
    floorEquityUsd: defaultFloor,
  });
  const winPts = rawSeries.filter((p) => p.t >= params.startMs && p.t <= params.endMs);
  const winLedgerEvents = (params.ledgerEvents ?? [])
    .filter((ev) => ev.t >= params.startMs && ev.t <= params.endMs)
    .sort((a, b) => a.t - b.t);

  if (winPts.length === 0) {
    const fallbackAv = Number(params.avHistory[params.avHistory.length - 1]?.[1] ?? '10000');
    return {
      address: params.address,
      name: params.name,
      return1yPct: 0,
      finalNav: 1.0,
      maxDrawdownPct: 0,
      winRatePct: 0,
      positivePeriods: 0,
      totalPeriods: 0,
      botReturn1yPct: 0,
      botFinalNav: 1.0,
      botMaxDrawdownPct: 0,
      botWinRatePct: 0,
      botPositivePeriods: 0,
      maxPnlDrawdownUsd: 0,
      maxPnlDrawdownPct: 0,
      netPnl1yUsd: 0,
      startEquityUsd: fallbackAv,
      endEquityUsd: fallbackAv,
      floorEquityUsd: Number(defaultFloor.toFixed(2)),
      startDate: formatUtc8Date(params.startMs),
      endDate: formatUtc8Date(params.endMs),
      allTimeVolumeUsd: params.allTimeVolumeUsd ?? 0,
      totalInflow1yUsd: 0,
      totalOutflow1yUsd: 0,
      netFlow1yUsd: 0,
      ledgerEvents: winLedgerEvents,
      monthlyStats: [],
      points: [
        {
          t: params.startMs,
          date: formatUtc8Date(params.startMs),
          av: fallbackAv,
          pnl: 0,
          dpnl: 0,
          flow: 0,
          returnPct: 0,
          drawdownPct: 0,
          botReturnPct: 0,
          botDrawdownPct: 0,
          pnlDrawdownUsd: 0,
          pnlDrawdownPct: 0,
        },
      ],
    };
  }

  const baseNav = winPts[0].nav > 0 ? winPts[0].nav : 1.0;
  const baseBotNav = winPts[0].botNav > 0 ? winPts[0].botNav : 1.0;
  const startAv = winPts[0].av;
  const startPnl = winPts[0].pnl;
  const lastAv = winPts[winPts.length - 1].av;
  const lastPnl = winPts[winPts.length - 1].pnl;
  const totalPeriods = Math.max(0, winPts.length - 1);

  let peakNav = 1.0;
  let maxDd = 0;
  let posCount = 0;

  let peakBotNav = 1.0;
  let maxBotDd = 0;
  let botPosCount = 0;

  let peakCumPnl = 0;
  let peakRefCapital = Math.max(startAv, defaultFloor, 100);
  let maxPnlDdUsd = 0;
  let maxPnlDdPct = 0;

  const points: Leader1yPoint[] = winPts.map((p, idx, arr) => {
    const rebasedNav = p.nav / baseNav;
    const returnPct = Number(((rebasedNav - 1) * 100).toFixed(2));
    if (rebasedNav > peakNav) peakNav = rebasedNav;
    const dd = peakNav > 0 ? ((peakNav - rebasedNav) / peakNav) * 100 : 0;
    if (dd > maxDd) maxDd = dd;

    const rebasedBotNav = p.botNav / baseBotNav;
    const botReturnPct = Number(((rebasedBotNav - 1) * 100).toFixed(2));
    if (rebasedBotNav > peakBotNav) peakBotNav = rebasedBotNav;
    const botDd = peakBotNav > 0 ? ((peakBotNav - rebasedBotNav) / peakBotNav) * 100 : 0;
    if (botDd > maxBotDd) maxBotDd = botDd;

    const cumPnl = p.pnl - startPnl;
    if (p.av > peakRefCapital) peakRefCapital = p.av;
    if (cumPnl > peakCumPnl) peakCumPnl = cumPnl;
    const pnlDdUsd = Math.max(0, peakCumPnl - cumPnl);
    if (pnlDdUsd > maxPnlDdUsd) maxPnlDdUsd = pnlDdUsd;
    const pnlDdPct =
      peakRefCapital > 0 ? (pnlDdUsd / Math.max(peakRefCapital, startAv + Math.max(0, peakCumPnl))) * 100 : 0;
    if (pnlDdPct > maxPnlDdPct) maxPnlDdPct = pnlDdPct;

    if (idx > 0) {
      const prevRet = arr[idx - 1].nav / baseNav - 1;
      if (rebasedNav - 1 >= prevRet) posCount++;

      const prevBotRet = arr[idx - 1].botNav / baseBotNav - 1;
      if (rebasedBotNav - 1 >= prevBotRet) botPosCount++;
    }

    return {
      t: p.t,
      date: formatUtc8Date(p.t),
      av: p.av,
      pnl: cumPnl,
      dpnl: idx === 0 ? 0 : Number(p.dpnl.toFixed(2)),
      flow: idx === 0 ? 0 : Number(p.flow.toFixed(2)),
      returnPct,
      drawdownPct: Number(dd.toFixed(2)),
      botReturnPct,
      botDrawdownPct: Number(botDd.toFixed(2)),
      pnlDrawdownUsd: Number(pnlDdUsd.toFixed(2)),
      pnlDrawdownPct: Number(pnlDdPct.toFixed(2)),
    };
  });

  // Include Day-0 initial funding deposit arriving right before first allTime point when querying from genesis
  const eventFloorMs =
    params.startMs < points[0].t
      ? Math.max(params.startMs, points[0].t - 10 * DAY_MS)
      : points[0].t;
  const scopedLedgerEvents = winLedgerEvents.filter(
    (ev) => ev.t >= eventFloorMs && ev.t <= points[points.length - 1].t
  );

  // Aggregate monthly trading PnL & cashflows
  const monthMap = new Map<
    string,
    {
      pnlUsd: number;
      flowUsd: number;
      inflowUsd: number;
      outflowUsd: number;
      endAvUsd: number;
      pointCount: number;
    }
  >();

  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    const ym = p.date.slice(0, 7);
    const cur = monthMap.get(ym) ?? {
      pnlUsd: 0,
      flowUsd: 0,
      inflowUsd: 0,
      outflowUsd: 0,
      endAvUsd: p.av,
      pointCount: 0,
    };
    if (i > 0) {
      cur.pnlUsd += p.dpnl;
      cur.flowUsd += p.flow;
      if (scopedLedgerEvents.length === 0) {
        if (p.flow > 0) cur.inflowUsd += p.flow;
        else if (p.flow < 0) cur.outflowUsd += Math.abs(p.flow);
      }
    }
    cur.endAvUsd = p.av;
    cur.pointCount += 1;
    monthMap.set(ym, cur);
  }

  for (const ev of scopedLedgerEvents) {
    const ym = ev.date.slice(0, 7);
    const cur = monthMap.get(ym) ?? {
      pnlUsd: 0,
      flowUsd: 0,
      inflowUsd: 0,
      outflowUsd: 0,
      endAvUsd: lastAv,
      pointCount: 0,
    };
    if (ev.direction === 'in') cur.inflowUsd += ev.amountUsd;
    else cur.outflowUsd += ev.amountUsd;
    monthMap.set(ym, cur);
  }

  const monthlyStats: MonthlyLeaderSummary[] = Array.from(monthMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([month, v]) => ({
      month,
      label: `${month.slice(2, 4)}/${month.slice(5, 7)}`,
      pnlUsd: Number(v.pnlUsd.toFixed(2)),
      flowUsd: Number(v.flowUsd.toFixed(2)),
      inflowUsd: Number(v.inflowUsd.toFixed(2)),
      outflowUsd: Number(v.outflowUsd.toFixed(2)),
      endAvUsd: Number(v.endAvUsd.toFixed(2)),
      pointCount: v.pointCount,
    }));

  const totalInflow1yUsd =
    scopedLedgerEvents.length > 0
      ? scopedLedgerEvents
          .filter((e) => e.direction === 'in')
          .reduce((acc, e) => acc + e.amountUsd, 0)
      : points.reduce((acc, p, idx) => (idx > 0 && p.flow > 0 ? acc + p.flow : acc), 0);

  const totalOutflow1yUsd =
    scopedLedgerEvents.length > 0
      ? scopedLedgerEvents
          .filter((e) => e.direction === 'out')
          .reduce((acc, e) => acc + e.amountUsd, 0)
      : points.reduce((acc, p, idx) => (idx > 0 && p.flow < 0 ? acc + Math.abs(p.flow) : acc), 0);

  const finalPt = points[points.length - 1];
  const finalNav = winPts[winPts.length - 1].nav / baseNav;
  const botFinalNav = winPts[winPts.length - 1].botNav / baseBotNav;

  return {
    address: params.address,
    name: params.name,
    return1yPct: Number(((finalNav - 1) * 100).toFixed(2)),
    finalNav,
    maxDrawdownPct: Number(maxDd.toFixed(2)),
    winRatePct: totalPeriods > 0 ? Number(((posCount / totalPeriods) * 100).toFixed(1)) : 0,
    positivePeriods: posCount,
    totalPeriods,
    botReturn1yPct: Number(((botFinalNav - 1) * 100).toFixed(2)),
    botFinalNav,
    botMaxDrawdownPct: Number(maxBotDd.toFixed(2)),
    botWinRatePct: totalPeriods > 0 ? Number(((botPosCount / totalPeriods) * 100).toFixed(1)) : 0,
    botPositivePeriods: botPosCount,
    maxPnlDrawdownUsd: Number(maxPnlDdUsd.toFixed(2)),
    maxPnlDrawdownPct: Number(maxPnlDdPct.toFixed(2)),
    netPnl1yUsd: Number((lastPnl - startPnl).toFixed(2)),
    startEquityUsd: Number(startAv.toFixed(2)),
    endEquityUsd: Number(lastAv.toFixed(2)),
    floorEquityUsd: Number(defaultFloor.toFixed(2)),
    startDate: points[0].date,
    endDate: finalPt.date,
    allTimeVolumeUsd: Number((params.allTimeVolumeUsd ?? 0).toFixed(2)),
    totalInflow1yUsd: Number(totalInflow1yUsd.toFixed(2)),
    totalOutflow1yUsd: Number(totalOutflow1yUsd.toFixed(2)),
    netFlow1yUsd: Number((totalInflow1yUsd - totalOutflow1yUsd).toFixed(2)),
    ledgerEvents: scopedLedgerEvents,
    monthlyStats,
    points,
  };
}

export interface ClusteredChartCashflow {
  id: string;
  t: number;
  date: string;
  direction: 'in' | 'out';
  netSignedUsd: number;
  totalInUsd: number;
  totalOutUsd: number;
  majorAmountUsd: number;
  events: LeaderCashflowEvent[];
}

export function clusterLedgerEventsForChart(
  events: LeaderCashflowEvent[],
  tMin: number,
  tMax: number,
  options?: {
    minEventUsd?: number;
    minClusterUsd?: number;
    maxLabels?: number;
  }
): ClusteredChartCashflow[] {
  const minEventUsd = options?.minEventUsd ?? 500;
  const minClusterUsd = options?.minClusterUsd ?? 1000;
  const maxLabels = options?.maxLabels ?? 12;
  const tSpan = Math.max(DAY_MS, tMax - tMin);
  const gapMs = Math.max(4 * DAY_MS, tSpan * 0.028);

  const filtered = events
    .filter((ev) => ev.t >= tMin && ev.t <= tMax && ev.amountUsd >= minEventUsd)
    .sort((a, b) => a.t - b.t);

  if (filtered.length === 0) return [];

  const groups: LeaderCashflowEvent[][] = [];
  let current: LeaderCashflowEvent[] = [filtered[0]];
  for (let i = 1; i < filtered.length; i++) {
    const ev = filtered[i];
    if (
      ev.direction === current[0].direction &&
      ev.t - current[current.length - 1].t <= gapMs
    ) {
      current.push(ev);
    } else {
      groups.push(current);
      current = [ev];
    }
  }
  groups.push(current);

  const clusters: ClusteredChartCashflow[] = [];
  for (const grp of groups) {
    let totalInUsd = 0;
    let totalOutUsd = 0;
    let weightSum = 0;
    let weightedTSum = 0;
    for (const ev of grp) {
      if (ev.direction === 'in') totalInUsd += ev.amountUsd;
      else totalOutUsd += ev.amountUsd;
      weightSum += ev.amountUsd;
      weightedTSum += ev.t * ev.amountUsd;
    }
    const majorAmountUsd = Math.max(totalInUsd, totalOutUsd);
    if (majorAmountUsd < minClusterUsd) continue;
    const centerT = weightSum > 0 ? weightedTSum / weightSum : grp[0].t;
    const netSignedUsd = totalInUsd - totalOutUsd;
    clusters.push({
      id: `cluster-${grp[0].id}`,
      t: centerT,
      date: formatUtc8Date(centerT),
      direction: netSignedUsd >= 0 ? 'in' : 'out',
      netSignedUsd: Number(netSignedUsd.toFixed(2)),
      totalInUsd: Number(totalInUsd.toFixed(2)),
      totalOutUsd: Number(totalOutUsd.toFixed(2)),
      majorAmountUsd: Number(majorAmountUsd.toFixed(2)),
      events: grp,
    });
  }

  if (clusters.length <= maxLabels) {
    return clusters;
  }

  // Keep the most material cashflow clusters sorted back chronologically
  return [...clusters]
    .sort((a, b) => Math.abs(b.netSignedUsd) - Math.abs(a.netSignedUsd) || b.majorAmountUsd - a.majorAmountUsd)
    .slice(0, maxLabels)
    .sort((a, b) => a.t - b.t);
}

export function alignLeaderCurves(
  leaderStats: Leader1yStats[],
  startMs: number,
  endMs: number,
  mode: 'raw' | 'bot' = 'raw'
): AlignedTimelineRow[] {
  const rawTimestamps = new Set<number>([startMs, endMs]);
  for (const l of leaderStats) {
    for (const p of l.points) {
      if (p.t >= startMs && p.t <= endMs) {
        rawTimestamps.add(p.t);
      }
    }
  }

  const sorted = Array.from(rawTimestamps).sort((a, b) => a - b);
  const compact: number[] = [];
  for (const t of sorted) {
    if (compact.length === 0 || t - compact[compact.length - 1] > 12 * 3600 * 1000) {
      compact.push(t);
    } else if (t === endMs || compact[compact.length - 1] !== startMs) {
      compact[compact.length - 1] = t;
    }
  }
  if (compact[0] !== startMs) compact.unshift(startMs);
  if (compact[compact.length - 1] !== endMs) compact.push(endMs);

  const navSeriesMap: Record<string, { t: number; val: number }[]> = {};
  const baseNavMap: Record<string, number> = {};
  const t0 = compact[0];
  for (const l of leaderStats) {
    const ser = l.points.map((p) => ({
      t: p.t,
      val: Math.max(0.0001, 1 + (mode === 'bot' ? p.botReturnPct : p.returnPct) / 100),
    }));
    navSeriesMap[l.address] = ser;
    const baseVal = ser.length > 0 ? asOfValueAt(ser, t0) : 1.0;
    baseNavMap[l.address] = baseVal > 0 ? baseVal : 1.0;
  }

  return compact.map((t) => {
    const navByLeader: Record<string, number> = {};
    const returnPctByLeader: Record<string, number> = {};
    for (const l of leaderStats) {
      const ser = navSeriesMap[l.address];
      const rawNav = ser && ser.length > 0 ? asOfValueAt(ser, t) : 1.0;
      const nav = rawNav / (baseNavMap[l.address] || 1.0);
      navByLeader[l.address] = nav;
      returnPctByLeader[l.address] = Number(((nav - 1) * 100).toFixed(2));
    }
    return {
      t,
      date: formatUtc8Date(t),
      navByLeader,
      returnPctByLeader,
    };
  });
}

export interface RecentWindowShareStats {
  totalNetPnlUsd: number;
  priorNetPnlUsd: number;
  recentNetPnlUsd: number;
  recentMonthsCount: number;
  totalMonthsCount: number;
  recentSharePct: number | null;
}

export function computeRecentWindowShare(
  monthlyStats: MonthlyLeaderSummary[],
  recentMonths = 6
): RecentWindowShareStats {
  const sorted = [...monthlyStats].sort((a, b) => a.month.localeCompare(b.month));
  const totalMonthsCount = sorted.length;
  const totalNetPnlUsd = Number(
    sorted.reduce((sum, m) => sum + (Number.isFinite(m.pnlUsd) ? m.pnlUsd : 0), 0).toFixed(2)
  );
  if (totalMonthsCount === 0) {
    return {
      totalNetPnlUsd: 0,
      priorNetPnlUsd: 0,
      recentNetPnlUsd: 0,
      recentMonthsCount: 0,
      totalMonthsCount: 0,
      recentSharePct: null,
    };
  }
  const splitIdx = Math.max(0, totalMonthsCount - Math.max(1, recentMonths));
  const priorSlice = sorted.slice(0, splitIdx);
  const recentSlice = sorted.slice(splitIdx);
  const priorNetPnlUsd = Number(
    priorSlice.reduce((sum, m) => sum + (Number.isFinite(m.pnlUsd) ? m.pnlUsd : 0), 0).toFixed(2)
  );
  const recentNetPnlUsd = Number(
    recentSlice.reduce((sum, m) => sum + (Number.isFinite(m.pnlUsd) ? m.pnlUsd : 0), 0).toFixed(2)
  );
  const recentSharePct =
    totalNetPnlUsd > 0 ? Number(((recentNetPnlUsd / totalNetPnlUsd) * 100).toFixed(1)) : null;

  return {
    totalNetPnlUsd,
    priorNetPnlUsd,
    recentNetPnlUsd,
    recentMonthsCount: recentSlice.length,
    totalMonthsCount,
    recentSharePct,
  };
}

function normalizeWeightsMap(
  rawWeights: Record<string, number>,
  participantKeys: string[]
): Record<string, number> {
  const keys = participantKeys.length > 0 ? participantKeys : Object.keys(LEADERS);
  let sum = 0;
  for (const k of keys) {
    const val = Math.max(0, Number(rawWeights[k] ?? 0));
    sum += val;
  }
  if (sum <= 0) {
    const allKnownInLeaders = keys.every((k) => Boolean(LEADERS[k]));
    if (allKnownInLeaders && keys.length === Object.keys(LEADERS).length) {
      return Object.fromEntries(keys.map((k) => [k, LEADERS[k].triWeight]));
    }
    const eqWeight = keys.length > 0 ? 1 / keys.length : 0;
    return Object.fromEntries(keys.map((k) => [k, eqWeight]));
  }
  return Object.fromEntries(keys.map((k) => [k, Math.max(0, Number(rawWeights[k] ?? 0)) / sum]));
}

export function simulateCopyPortfolioCurve(
  timeline: AlignedTimelineRow[],
  options: CopySimulationOptions
): CopySimulationResult {
  const initialCapital = Math.max(10, Number(options.initialCapitalUsd) || 2000);
  const monthlyFeePct = options.applyFeeDrag ? Math.max(0, options.monthlyFeeDragPct ?? 1.45) : 0;

  if (timeline.length === 0) {
    return {
      points: [],
      initialCapitalUsd: initialCapital,
      finalEquityUsd: initialCapital,
      netProfitUsd: 0,
      totalReturnPct: 0,
      maxDrawdownPct: 0,
      calmarRatio: 0,
      winPeriodRatePct: 0,
      positivePeriods: 0,
      totalPeriods: 0,
      bestPeriodPct: 0,
      worstPeriodPct: 0,
      reached2200Date: null,
      reached3000Date: null,
      reached4000Date: null,
    };
  }

  const timelineKeys = Object.keys(timeline[0]?.navByLeader ?? {});
  const participantKeys =
    (options.mode === 'custom' || options.mode === 'configured') && options.customWeights
      ? Array.from(
          new Set([
            ...timelineKeys,
            ...Object.keys(options.customWeights).filter((k) => timelineKeys.includes(k) || timelineKeys.length === 0),
          ])
        )
      : timelineKeys.length > 0
        ? timelineKeys
        : Object.keys(LEADERS);

  const resolveStaticWeights = (): { weights: Record<string, number>; tier: 1 | 2 | 3 } => {
    if (options.mode === 'equal') {
      const n = participantKeys.length || 1;
      return {
        weights: Object.fromEntries(participantKeys.map((addr) => [addr, 1 / n])),
        tier: 3,
      };
    }
    if (options.mode === 'dual') {
      const keys = Object.keys(LEADERS);
      const w = { [keys[0]]: 0.33, [keys[1]]: 0.34, [keys[2]]: 0.33 };
      return { weights: w, tier: 2 };
    }
    if ((options.mode === 'custom' || options.mode === 'configured') && options.customWeights) {
      return {
        weights: normalizeWeightsMap(options.customWeights, participantKeys),
        tier: 3,
      };
    }
    return {
      weights: Object.fromEntries(Object.entries(LEADERS).map(([addr, cfg]) => [addr, cfg.triWeight])),
      tier: 3,
    };
  };

  const resolveTier = (eq: number, currentTier: 1 | 2 | 3): 1 | 2 | 3 => {
    if (
      eq >= ENGINE_CONSTANTS.ENTER_MULTI_EQUITY ||
      (currentTier === 3 && eq >= ENGINE_CONSTANTS.EXIT_MULTI_EQUITY)
    ) {
      return 3;
    }
    if (
      eq >= ENGINE_CONSTANTS.ENTER_DUAL_EQUITY ||
      (currentTier >= 2 && eq >= ENGINE_CONSTANTS.EXIT_DUAL_EQUITY)
    ) {
      return 2;
    }
    return 1;
  };

  const weightsForTier = (tier: 1 | 2 | 3): Record<string, number> => {
    if (tier === 3) {
      return Object.fromEntries(Object.entries(LEADERS).map(([addr, cfg]) => [addr, cfg.triWeight]));
    }
    if (tier === 2) {
      return Object.fromEntries(Object.entries(LEADERS).map(([addr, cfg]) => [addr, cfg.dualWeight]));
    }
    return Object.fromEntries(
      Object.keys(LEADERS).map((addr) => [addr, addr === ANCHOR_ADDR ? 1.0 : 0.0])
    );
  };

  let simEquity = initialCapital;
  let prevTier: 1 | 2 | 3 = resolveTier(initialCapital, 1);
  const staticResolved = resolveStaticWeights();

  const resolveStepWeights = (
    eq: number
  ): { weights: Record<string, number>; tier: 1 | 2 | 3 } => {
    if (options.mode === 'auto_hysteresis') {
      const nextTier = resolveTier(eq, prevTier);
      prevTier = nextTier;
      return { weights: weightsForTier(nextTier), tier: nextTier };
    }
    return staticResolved;
  };

  const bucketEquity: Record<string, number> = {};
  const initStep = resolveStepWeights(simEquity);
  let lastTier: 1 | 2 | 3 = initStep.tier;
  const activeAddrList =
    options.mode === 'custom' || options.mode === 'configured' || options.mode === 'equal'
      ? participantKeys
      : Object.keys(LEADERS);
  for (const addr of activeAddrList) {
    bucketEquity[addr] = initialCapital * (initStep.weights[addr] ?? 0);
  }

  let peakEquity = simEquity;
  let maxDd = 0;
  let posCount = 0;
  let totalCount = 0;
  let bestPeriod = -Infinity;
  let worstPeriod = Infinity;
  let reached2200Date: string | null = simEquity >= 2200 ? timeline[0].date : null;
  let reached3000Date: string | null = simEquity >= 3000 ? timeline[0].date : null;
  let reached4000Date: string | null = simEquity >= 4000 ? timeline[0].date : null;

  const points: SimulatedPortfolioPoint[] = [
    {
      t: timeline[0].t,
      date: timeline[0].date,
      portfolioNav: 1.0,
      portfolioReturnPct: 0,
      portfolioEquityUsd: Number(simEquity.toFixed(2)),
      drawdownPct: 0,
      tier: initStep.tier,
      weights: { ...initStep.weights },
      leaderReturnsPct: { ...timeline[0].returnPctByLeader },
    },
  ];

  for (let i = 1; i < timeline.length; i++) {
    const prevRow = timeline[i - 1];
    const currRow = timeline[i];
    const dtDays = Math.max(0, (currRow.t - prevRow.t) / DAY_MS);
    const feeFactor =
      monthlyFeePct > 0 ? Math.max(0, 1 - (monthlyFeePct / 100) * (dtDays / 30)) : 1;

    const prevEquity = simEquity;
    const stepCfg = resolveStepWeights(prevEquity);
    const activeWeights = stepCfg.weights;

    if (options.rebalanceMode === 'independent_buckets' && stepCfg.tier !== lastTier) {
      for (const addr of activeAddrList) {
        bucketEquity[addr] = prevEquity * (activeWeights[addr] ?? 0);
      }
    }
    lastTier = stepCfg.tier;

    let periodReturn = 0;
    if (options.rebalanceMode === 'independent_buckets') {
      let nextTotalEq = 0;
      for (const addr of activeAddrList) {
        const prevNav = prevRow.navByLeader[addr] ?? 1.0;
        const currNav = currRow.navByLeader[addr] ?? prevNav;
        const ratio = prevNav > 0 ? currNav / prevNav : 1.0;
        const oldB = bucketEquity[addr] ?? prevEquity * (activeWeights[addr] ?? 0);
        const newB = oldB * ratio * feeFactor;
        bucketEquity[addr] = newB;
        nextTotalEq += newB;
      }
      periodReturn = prevEquity > 0 ? (nextTotalEq - prevEquity) / prevEquity : 0;
      simEquity = nextTotalEq;
    } else {
      for (const addr of activeAddrList) {
        const prevNav = prevRow.navByLeader[addr] ?? 1.0;
        const currNav = currRow.navByLeader[addr] ?? prevNav;
        const ratio = prevNav > 0 ? currNav / prevNav : 1.0;
        const w = activeWeights[addr] ?? 0;
        periodReturn += w * (ratio - 1);
      }
      simEquity = prevEquity * (1 + periodReturn) * feeFactor;
    }

    const netStepRetPct = prevEquity > 0 ? ((simEquity - prevEquity) / prevEquity) * 100 : 0;
    totalCount++;
    if (netStepRetPct >= 0) posCount++;
    if (netStepRetPct > bestPeriod) bestPeriod = netStepRetPct;
    if (netStepRetPct < worstPeriod) worstPeriod = netStepRetPct;

    if (simEquity > peakEquity) peakEquity = simEquity;
    const dd = peakEquity > 0 ? ((peakEquity - simEquity) / peakEquity) * 100 : 0;
    if (dd > maxDd) maxDd = dd;

    if (!reached2200Date && simEquity >= 2200) reached2200Date = currRow.date;
    if (!reached3000Date && simEquity >= 3000) reached3000Date = currRow.date;
    if (!reached4000Date && simEquity >= 4000) reached4000Date = currRow.date;

    points.push({
      t: currRow.t,
      date: currRow.date,
      portfolioNav: simEquity / initialCapital,
      portfolioReturnPct: Number((((simEquity / initialCapital) - 1) * 100).toFixed(2)),
      portfolioEquityUsd: Number(simEquity.toFixed(2)),
      drawdownPct: Number(dd.toFixed(2)),
      tier: stepCfg.tier,
      weights: { ...activeWeights },
      leaderReturnsPct: { ...currRow.returnPctByLeader },
    });
  }

  const finalEq = simEquity;
  const netProfit = finalEq - initialCapital;
  const totalReturn = ((finalEq / initialCapital) - 1) * 100;
  const calmar = maxDd > 0 ? Math.abs(totalReturn / maxDd) : totalReturn > 0 ? 99.9 : 0;

  return {
    points,
    initialCapitalUsd: initialCapital,
    finalEquityUsd: Number(finalEq.toFixed(2)),
    netProfitUsd: Number(netProfit.toFixed(2)),
    totalReturnPct: Number(totalReturn.toFixed(2)),
    maxDrawdownPct: Number(maxDd.toFixed(2)),
    calmarRatio: Number(calmar.toFixed(2)),
    winPeriodRatePct: totalCount > 0 ? Number(((posCount / totalCount) * 100).toFixed(1)) : 0,
    positivePeriods: posCount,
    totalPeriods: totalCount,
    bestPeriodPct: totalCount > 0 ? Number(bestPeriod.toFixed(2)) : 0,
    worstPeriodPct: totalCount > 0 ? Number(worstPeriod.toFixed(2)) : 0,
    reached2200Date,
    reached3000Date,
    reached4000Date,
  };
}

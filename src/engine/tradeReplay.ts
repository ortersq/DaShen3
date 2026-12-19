import { ENGINE_CONSTANTS, LEADERS } from './copyLogic';
import { formatUtc8Date } from './performanceCurve';

const DAY_MS = 24 * 3600 * 1000;

export interface RawFillInput {
  time: number;
  coin: string;
  side: string; // 'B' | 'A'
  dir: string; // 'Open Long' | 'Close Long' | 'Open Short' | 'Close Short' | ...
  px: number;
  sz: number;
  closedPnl: number;
  fee: number;
  crossed: boolean; // true = Taker, false = Maker
  oid: number | string;
  tid: number | string;
  startPosition?: number;
  hash?: string;
}

export interface ReplayOrderGroup {
  key: string;
  time: number;
  date: string;
  coin: string;
  isXyz: boolean;
  action: 'open' | 'close' | 'flip' | 'other';
  dir: string;
  side: 'B' | 'A';
  signedDeltaSz: number; // + for Buy, - for Sell
  notionalUsd: number;
  avgPx: number;
  closedPnlUsd: number;
  leaderFeeUsd: number;
  takerUsd: number;
  makerUsd: number;
  crossedPct: number;
  fillsCount: number;
  startPosition: number;
}

export interface ReplayDailyPoint {
  t: number;
  date: string;
  leaderEquityUsd: number;
  fillsCount: number;
  ordersCount: number;
  skippedSmallCount: number;
  leaderVolumeUsd: number;
  copyVolumeUsd: number;
  grossScaledPnlUsd: number; // scaled closedPnl without $10.5 skip or retail fees
  netCopyPnlUsd: number; // actual copied closedPnl - copyFee - copySlippage
  copyFeeUsd: number;
  copySlippageUsd: number;
  cumGrossPnlUsd: number;
  cumNetCopyPnlUsd: number;
  cumCopyFeeUsd: number;
  cumCopySlippageUsd: number;
  grossReturnPct: number;
  netCopyReturnPct: number;
  grossDrawdownPct: number;
  netCopyDrawdownPct: number;
}

export interface ReplayMonthlyRow {
  month: string;
  label: string;
  fillsCount: number;
  ordersCount: number;
  skippedSmallCount: number;
  leaderVolumeUsd: number;
  copyVolumeUsd: number;
  grossScaledPnlUsd: number;
  copyFeeUsd: number;
  copySlippageUsd: number;
  netCopyPnlUsd: number;
  takerVolumePct: number;
  passRateOrderPct: number;
}

export interface LeaderTradeReplayStats {
  address: string;
  name: string;
  allocatedUsd: number;
  totalFills: number;
  totalOrders: number;
  firstFillMs: number | null;
  lastFillMs: number | null;
  firstFillDate: string;
  lastFillDate: string;
  activeDays: number;
  leaderTotalVolumeUsd: number;
  leaderGrossClosedPnlUsd: number;
  leaderTotalFeesUsd: number;
  copyTotalVolumeUsd: number;
  grossScaledPnlUsd: number;
  copyFeesUsd: number;
  copySlippageUsd: number;
  netCopyPnlUsd: number;
  grossReturnPct: number;
  netCopyReturnPct: number;
  grossMaxDrawdownPct: number;
  netCopyMaxDrawdownPct: number;
  takerVolumePct: number;
  openTakerVolumePct: number;
  closeTakerVolumePct: number;
  skippedSmallOrders: number;
  skippedSmallVolumeUsd: number;
  /** Closes of positions that existed before the replay window and were not copied. */
  skippedInheritedOrders: number;
  skippedInheritedVolumeUsd: number;
  passRateOrderPct: number;
  passRateVolumePct: number;
  dailyPoints: ReplayDailyPoint[];
  monthlyRows: ReplayMonthlyRow[];
}

export interface ReplayOptions {
  allocatedUsd: number;
  avHistory?: [number, string | number][];
  floorEquityUsd?: number;
  minOrderUsd?: number;
  cryptoTakerBps?: number;
  xyzTakerBps?: number;
  slippageBps?: number;
  applyFeeAndSlippage?: boolean;
  /**
   * Default false to match the live engine, which starts with an empty virtual
   * ledger and does not adopt pre-existing leader positions. Set true only for
   * an explicitly hypothetical backtest that assumes those old positions were
   * already held at the allocated size.
   */
  inheritExistingPositions?: boolean;
  startMs?: number;
  endMs?: number;
}

export interface SynthesizedReplayPoint {
  t: number;
  date: string;
  portfolioEquityUsd: number;
  portfolioNetEquityUsd: number;
  portfolioReturnPct: number;
  portfolioNetReturnPct: number;
  drawdownPct: number;
  netDrawdownPct: number;
  dailyFillsCount: number;
  dailyCopyVolumeUsd: number;
  dailyCopyFeeUsd: number;
  leaderNetReturnPct: Record<string, number>;
  leaderGrossReturnPct: Record<string, number>;
}

export interface SynthesizedTradeReplayResult {
  startDate: string;
  endDate: string;
  jointStartMs: number;
  endMs: number;
  totalFills: number;
  totalOrders: number;
  skippedSmallOrders: number;
  passRateOrderPct: number;
  passRateVolumePct: number;
  initialCapitalUsd: number;
  finalGrossEquityUsd: number;
  finalNetEquityUsd: number;
  grossReturnPct: number;
  netReturnPct: number;
  grossMaxDrawdownPct: number;
  netMaxDrawdownPct: number;
  netCalmarRatio: number;
  totalCopyVolumeUsd: number;
  totalCopyFeesUsd: number;
  totalCopySlippageUsd: number;
  winDayRatePct: number;
  positiveDays: number;
  totalDays: number;
  worstDayNetPct: number;
  bestDayNetPct: number;
  points: SynthesizedReplayPoint[];
}

function resolveAction(dir: string): 'open' | 'close' | 'flip' | 'other' {
  const lower = dir.toLowerCase();
  if (lower.includes('>')) return 'flip';
  if (lower.includes('open')) return 'open';
  if (lower.includes('close') || lower.includes('liquidat')) return 'close';
  return 'other';
}

export function groupFillsIntoOrders(fills: RawFillInput[]): ReplayOrderGroup[] {
  if (!fills || fills.length === 0) return [];

  const sorted = [...fills].sort((a, b) => a.time - b.time);
  const grouped = new Map<string, ReplayOrderGroup>();
  const orderedKeys: string[] = [];

  for (const f of sorted) {
    const px = Number(f.px ?? 0);
    const sz = Math.abs(Number(f.sz ?? 0));
    if (!(px > 0 && sz > 0 && Number.isFinite(f.time))) continue;

    const side: 'B' | 'A' = f.side === 'B' ? 'B' : 'A';
    const dir = String(f.dir ?? '');
    const coin = String(f.coin ?? '');
    const oidPart = f.oid && Number(f.oid) > 0 ? String(f.oid) : `${Math.floor(f.time / 1000)}`;
    const key = `${oidPart}|${coin}|${side}|${dir}`;

    const notional = px * sz;
    const closedPnl = Number(f.closedPnl ?? 0) || 0;
    const fee = Number(f.fee ?? 0) || 0;
    const signedSz = side === 'B' ? sz : -sz;
    const startPos = Number(f.startPosition ?? 0) || 0;

    let g = grouped.get(key);
    if (!g) {
      g = {
        key,
        time: f.time,
        date: formatUtc8Date(f.time),
        coin,
        isXyz: coin.includes(':'),
        action: resolveAction(dir),
        dir,
        side,
        signedDeltaSz: 0,
        notionalUsd: 0,
        avgPx: px,
        closedPnlUsd: 0,
        leaderFeeUsd: 0,
        takerUsd: 0,
        makerUsd: 0,
        crossedPct: 0,
        fillsCount: 0,
        startPosition: startPos,
      };
      grouped.set(key, g);
      orderedKeys.push(key);
    }

    g.signedDeltaSz += signedSz;
    g.notionalUsd += notional;
    g.closedPnlUsd += closedPnl;
    g.leaderFeeUsd += fee;
    if (f.crossed) g.takerUsd += notional;
    else g.makerUsd += notional;
    g.fillsCount += 1;
    // Keep earliest startPosition for chronological wave ordering
    if (f.time < g.time) {
      g.time = f.time;
      g.date = formatUtc8Date(f.time);
      g.startPosition = startPos;
    }
  }

  const out: ReplayOrderGroup[] = [];
  for (const k of orderedKeys) {
    const g = grouped.get(k)!;
    const absSz = Math.abs(g.signedDeltaSz);
    g.avgPx = absSz > 0 ? g.notionalUsd / absSz : g.avgPx;
    g.crossedPct = g.notionalUsd > 0 ? (g.takerUsd / g.notionalUsd) * 100 : 0;
    out.push(g);
  }
  out.sort((a, b) => a.time - b.time);
  return out;
}

export function buildEquityLookup(
  avHistory: [number, string | number][] | undefined,
  fallbackFloor: number
): (ts: number) => number {
  const pts = (avHistory ?? [])
    .map(([t, v]) => ({ t: Number(t), av: Number(v) }))
    .filter((p) => Number.isFinite(p.t) && Number.isFinite(p.av) && p.av > 0)
    .sort((a, b) => a.t - b.t);

  if (pts.length === 0) {
    return () => Math.max(1000, fallbackFloor);
  }

  return (ts: number) => {
    if (ts <= pts[0].t) return Math.max(pts[0].av, fallbackFloor);
    if (ts >= pts[pts.length - 1].t) return Math.max(pts[pts.length - 1].av, fallbackFloor);
    let lo = 0;
    let hi = pts.length - 1;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (pts[mid].t <= ts) lo = mid;
      else hi = mid;
    }
    // Point-in-time / as-of lookup: only the latest snapshot known at `ts` is
    // observable. Interpolating toward pts[hi] would use a future balance to
    // size a historical order and leak look-ahead information into the replay.
    const lastKnown = pts[lo];
    return Math.max(lastKnown.av, fallbackFloor);
  };
}

export function replayLeaderFills(
  address: string,
  name: string,
  rawFills: RawFillInput[],
  options: ReplayOptions
): LeaderTradeReplayStats {
  const allocatedUsd = Math.max(10, Number(options.allocatedUsd) || 500);
  const minOrderUsd = options.minOrderUsd ?? ENGINE_CONSTANTS.MIN_ORDER_USD;
  const cryptoTakerRate = (options.cryptoTakerBps ?? 4.5) / 10000;
  const xyzTakerRate = (options.xyzTakerBps ?? 7.0) / 10000;
  const slipRate = (options.slippageBps ?? 2.0) / 10000;
  const applyFriction = options.applyFeeAndSlippage ?? true;
  const inheritExistingPositions = options.inheritExistingPositions === true;

  const defaultFloor =
    options.floorEquityUsd && options.floorEquityUsd > 0
      ? options.floorEquityUsd
      : LEADERS[address]?.initEquity
        ? LEADERS[address].initEquity / ENGINE_CONSTANTS.MAX_RATIO_MULT
        : 10000;

  const getLeaderEquityAt = buildEquityLookup(options.avHistory, defaultFloor);

  const startBound = options.startMs ?? 0;
  const endBound = options.endMs ?? Infinity;
  const windowFills = rawFills
    .filter((f) => Number.isFinite(f.time) && f.time >= startBound && f.time <= endBound)
    .sort((a, b) => a.time - b.time);

  const orders = groupFillsIntoOrders(windowFills);

  if (orders.length === 0) {
    return {
      address,
      name,
      allocatedUsd,
      totalFills: 0,
      totalOrders: 0,
      firstFillMs: null,
      lastFillMs: null,
      firstFillDate: '--',
      lastFillDate: '--',
      activeDays: 0,
      leaderTotalVolumeUsd: 0,
      leaderGrossClosedPnlUsd: 0,
      leaderTotalFeesUsd: 0,
      copyTotalVolumeUsd: 0,
      grossScaledPnlUsd: 0,
      copyFeesUsd: 0,
      copySlippageUsd: 0,
      netCopyPnlUsd: 0,
      grossReturnPct: 0,
      netCopyReturnPct: 0,
      grossMaxDrawdownPct: 0,
      netCopyMaxDrawdownPct: 0,
      takerVolumePct: 0,
      openTakerVolumePct: 0,
      closeTakerVolumePct: 0,
      skippedSmallOrders: 0,
      skippedSmallVolumeUsd: 0,
      skippedInheritedOrders: 0,
      skippedInheritedVolumeUsd: 0,
      passRateOrderPct: 0,
      passRateVolumePct: 0,
      dailyPoints: [],
      monthlyRows: [],
    };
  }

  // Track copied position state per coin so skipped small opens accurately shrink subsequent closes
  interface CoinBook {
    leaderPos: number;
    copiedPos: number;
    copiedAvgEntry: number;
    initialized: boolean;
  }
  const books = new Map<string, CoinBook>();

  let leaderTotalVolumeUsd = 0;
  let leaderGrossClosedPnlUsd = 0;
  let leaderTotalFeesUsd = 0;
  let totalTakerUsd = 0;
  let openTakerUsd = 0;
  let openTotalUsd = 0;
  let closeTakerUsd = 0;
  let closeTotalUsd = 0;

  let copyTotalVolumeUsd = 0;
  let grossScaledPnlUsd = 0;
  let copyFeesUsd = 0;
  let copySlippageUsd = 0;
  let netCopyPnlUsd = 0;
  let skippedSmallOrders = 0;
  let skippedSmallVolumeUsd = 0;
  let skippedInheritedOrders = 0;
  let skippedInheritedVolumeUsd = 0;
  let passedOrders = 0;
  let passedLeaderVolumeUsd = 0;

  // Dynamic daily copy capital tracking (scales position proportionally to current simulated allocation equity)
  let simCopyGrossEquity = allocatedUsd;
  let simCopyNetEquity = allocatedUsd;

  interface DailyAcc {
    date: string;
    t: number;
    leaderEquityUsd: number;
    fillsCount: number;
    ordersCount: number;
    skippedSmallCount: number;
    leaderVolumeUsd: number;
    copyVolumeUsd: number;
    grossScaledPnlUsd: number;
    copyFeeUsd: number;
    copySlippageUsd: number;
    netCopyPnlUsd: number;
    takerUsd: number;
  }
  const dailyMap = new Map<string, DailyAcc>();

  for (const ord of orders) {
    const leaderEq = getLeaderEquityAt(ord.time);
    const grossRatio = Math.max(0, simCopyGrossEquity) / leaderEq;
    const netRatio = Math.max(0, simCopyNetEquity) / leaderEq;
    const copyNotionalEstimate = ord.notionalUsd * netRatio;

    leaderTotalVolumeUsd += ord.notionalUsd;
    leaderGrossClosedPnlUsd += ord.closedPnlUsd;
    leaderTotalFeesUsd += ord.leaderFeeUsd;
    totalTakerUsd += ord.takerUsd;

    if (ord.action === 'open') {
      openTotalUsd += ord.notionalUsd;
      openTakerUsd += ord.takerUsd;
    } else if (ord.action === 'close') {
      closeTotalUsd += ord.notionalUsd;
      closeTakerUsd += ord.takerUsd;
    }

    let book = books.get(ord.coin);
    if (!book) {
      book = {
        leaderPos: ord.startPosition,
        copiedPos:
          inheritExistingPositions && ord.startPosition !== 0
            ? ord.startPosition * netRatio
            : 0,
        copiedAvgEntry: ord.avgPx,
        initialized: true,
      };
      books.set(ord.coin, book);
    }

    const deltaSz = ord.signedDeltaSz;
    const prevLeaderPos = book.leaderPos;
    const nextLeaderPos = prevLeaderPos + deltaSz;
    const isReducing =
      prevLeaderPos !== 0 && Math.sign(deltaSz) !== Math.sign(prevLeaderPos);

    let ordGrossScaledPnl = 0;
    let ordCopyNotional = 0;
    let ordCopyFee = 0;
    let ordCopySlip = 0;
    let ordNetCopyPnl = 0;
    let skipped = false;

    const feeRate = ord.isXyz ? xyzTakerRate : cryptoTakerRate;

    if (!isReducing) {
      // Pure open / add
      if (copyNotionalEstimate < minOrderUsd) {
        skipped = true;
        skippedSmallOrders += 1;
        skippedSmallVolumeUsd += ord.notionalUsd;
      } else {
        passedOrders += 1;
        passedLeaderVolumeUsd += ord.notionalUsd;
        const addCopiedSz = deltaSz * netRatio;
        const prevAbs = Math.abs(book.copiedPos);
        const addAbs = Math.abs(addCopiedSz);
        if (prevAbs + addAbs > 0) {
          book.copiedAvgEntry =
            (prevAbs * book.copiedAvgEntry + addAbs * ord.avgPx) / (prevAbs + addAbs);
        }
        book.copiedPos += addCopiedSz;
        ordCopyNotional = Math.abs(addCopiedSz) * ord.avgPx;
        if (applyFriction) {
          ordCopyFee = ordCopyNotional * feeRate;
          ordCopySlip = ordCopyNotional * slipRate;
        }
      }
      // Gross benchmark still scales closedPnl (0 for pure open)
      ordGrossScaledPnl = ord.closedPnlUsd * grossRatio;
    } else {
      // Closing or flipping position
      const closingLeaderAbs = Math.min(Math.abs(prevLeaderPos), Math.abs(deltaSz));
      const closeFrac =
        Math.abs(prevLeaderPos) > 1e-12
          ? Math.min(1, closingLeaderAbs / Math.abs(prevLeaderPos))
          : 1;
      const flipRemainLeaderAbs = Math.max(0, Math.abs(deltaSz) - Math.abs(prevLeaderPos));

      // Gross benchmark always scales closedPnl by current grossRatio
      ordGrossScaledPnl = ord.closedPnlUsd * grossRatio;

      // Actual copied close only realizes proportional to copiedPos currently held
      const copiedCloseAbs = Math.abs(book.copiedPos) * closeFrac;
      const copiedCloseUsd = copiedCloseAbs * ord.avgPx;
      const copiedCloseSign = Math.sign(book.copiedPos); // +1 if Long, -1 if Short

      let closeRealizedPnl = 0;
      if (copiedCloseAbs > 1e-12 && book.copiedAvgEntry > 0) {
        // Realize PnL against copiedAvgEntry when tracked, or fallback to proportional closedPnl if inherited before archive
        const trackedDiff =
          copiedCloseSign > 0
            ? (ord.avgPx - book.copiedAvgEntry) * copiedCloseAbs
            : (book.copiedAvgEntry - ord.avgPx) * copiedCloseAbs;
        // Prefer exact HL closedPnl scaled by actual copied coverage ratio so funding/price nuances match exchange settlement
        const actualCoverRatio =
          closingLeaderAbs > 1e-12 ? copiedCloseAbs / closingLeaderAbs : netRatio;
        closeRealizedPnl =
          Math.abs(ord.closedPnlUsd) > 1e-9 ? ord.closedPnlUsd * actualCoverRatio : trackedDiff;
      }

      const flipCopyUsd = flipRemainLeaderAbs * netRatio * ord.avgPx;
      const totalIntendedCloseAndFlipUsd = copiedCloseUsd + flipCopyUsd;

      if (copiedCloseUsd <= 1e-12 && flipCopyUsd < minOrderUsd) {
        // This is a close of a position that predates our copied book. The live
        // engine starts flat, so there is nothing to realize and no order to
        // count as passed. Exclude it from both gross and net benchmarks.
        skipped = true;
        skippedInheritedOrders += 1;
        skippedInheritedVolumeUsd += ord.notionalUsd;
        ordGrossScaledPnl = 0;
      } else if (copiedCloseUsd > 0 && copiedCloseUsd < minOrderUsd && flipCopyUsd < minOrderUsd) {
        // Hyperliquid still allows reduce-only close above dust, or if totally dust (<$10.5 and not full close), mark tiny-order warning only when remaining != full close
        if (closeFrac < 0.999) {
          skipped = true;
          skippedSmallOrders += 1;
          skippedSmallVolumeUsd += ord.notionalUsd;
          closeRealizedPnl = 0;
        } else {
          passedOrders += 1;
          passedLeaderVolumeUsd += ord.notionalUsd;
        }
      } else {
        passedOrders += 1;
        passedLeaderVolumeUsd += ord.notionalUsd;
      }

      if (!skipped) {
        ordCopyNotional = copiedCloseUsd;
        if (applyFriction) {
          ordCopyFee += copiedCloseUsd * feeRate;
          ordCopySlip += copiedCloseUsd * slipRate;
        }
        book.copiedPos -= copiedCloseSign * copiedCloseAbs;
        if (Math.abs(book.copiedPos) < 1e-12) book.copiedPos = 0;

        if (flipRemainLeaderAbs > 1e-12 && flipCopyUsd >= minOrderUsd) {
          const flipDir = Math.sign(deltaSz);
          const flipCopiedSz = flipDir * flipRemainLeaderAbs * netRatio;
          book.copiedPos = flipCopiedSz;
          book.copiedAvgEntry = ord.avgPx;
          ordCopyNotional += flipCopyUsd;
          if (applyFriction) {
            ordCopyFee += flipCopyUsd * feeRate;
            ordCopySlip += flipCopyUsd * slipRate;
          }
        }
        ordNetCopyPnl = closeRealizedPnl - ordCopyFee - ordCopySlip;
      } else {
        ordNetCopyPnl = 0;
        ordCopyNotional = 0;
      }
    }

    if (!isReducing && !skipped) {
      ordNetCopyPnl = -ordCopyFee - ordCopySlip;
    }

    book.leaderPos = Math.abs(nextLeaderPos) < 1e-12 ? 0 : nextLeaderPos;

    copyTotalVolumeUsd += ordCopyNotional;
    grossScaledPnlUsd += ordGrossScaledPnl;
    copyFeesUsd += ordCopyFee;
    copySlippageUsd += ordCopySlip;
    netCopyPnlUsd += ordNetCopyPnl;

    simCopyGrossEquity = Math.max(1, simCopyGrossEquity + ordGrossScaledPnl);
    simCopyNetEquity = Math.max(1, simCopyNetEquity + ordNetCopyPnl);

    // Bucket into UTC+8 calendar day
    let dAcc = dailyMap.get(ord.date);
    if (!dAcc) {
      // Canonical midnight UTC+8 timestamp for sorting & alignment
      const dayMidnightUtc8Ms = Date.parse(`${ord.date}T00:00:00+08:00`) + 23 * 3600 * 1000;
      dAcc = {
        date: ord.date,
        t: dayMidnightUtc8Ms,
        leaderEquityUsd: leaderEq,
        fillsCount: 0,
        ordersCount: 0,
        skippedSmallCount: 0,
        leaderVolumeUsd: 0,
        copyVolumeUsd: 0,
        grossScaledPnlUsd: 0,
        copyFeeUsd: 0,
        copySlippageUsd: 0,
        netCopyPnlUsd: 0,
        takerUsd: 0,
      };
      dailyMap.set(ord.date, dAcc);
    }
    dAcc.leaderEquityUsd = leaderEq;
    dAcc.fillsCount += ord.fillsCount;
    dAcc.ordersCount += 1;
    if (skipped) dAcc.skippedSmallCount += 1;
    dAcc.leaderVolumeUsd += ord.notionalUsd;
    dAcc.copyVolumeUsd += ordCopyNotional;
    dAcc.grossScaledPnlUsd += ordGrossScaledPnl;
    dAcc.copyFeeUsd += ordCopyFee;
    dAcc.copySlippageUsd += ordCopySlip;
    dAcc.netCopyPnlUsd += ordNetCopyPnl;
    dAcc.takerUsd += ord.takerUsd;
  }

  // Convert sparse trading days into continuous daily series with cumulative NAV/DD
  const sortedDays = Array.from(dailyMap.values()).sort((a, b) => a.t - b.t);
  const dailyPoints: ReplayDailyPoint[] = [];
  let cumGross = 0;
  let cumNet = 0;
  let cumFee = 0;
  let cumSlip = 0;
  let peakGrossEq = allocatedUsd;
  let peakNetEq = allocatedUsd;
  let maxGrossDd = 0;
  let maxNetDd = 0;

  // Baseline day-0 anchor right before first fill day
  if (sortedDays.length > 0) {
    dailyPoints.push({
      t: sortedDays[0].t - DAY_MS,
      date: formatUtc8Date(sortedDays[0].t - DAY_MS),
      leaderEquityUsd: sortedDays[0].leaderEquityUsd,
      fillsCount: 0,
      ordersCount: 0,
      skippedSmallCount: 0,
      leaderVolumeUsd: 0,
      copyVolumeUsd: 0,
      grossScaledPnlUsd: 0,
      netCopyPnlUsd: 0,
      copyFeeUsd: 0,
      copySlippageUsd: 0,
      cumGrossPnlUsd: 0,
      cumNetCopyPnlUsd: 0,
      cumCopyFeeUsd: 0,
      cumCopySlippageUsd: 0,
      grossReturnPct: 0,
      netCopyReturnPct: 0,
      grossDrawdownPct: 0,
      netCopyDrawdownPct: 0,
    });
  }

  const monthMap = new Map<
    string,
    {
      fillsCount: number;
      ordersCount: number;
      skippedSmallCount: number;
      leaderVolumeUsd: number;
      copyVolumeUsd: number;
      grossScaledPnlUsd: number;
      copyFeeUsd: number;
      copySlippageUsd: number;
      netCopyPnlUsd: number;
      takerUsd: number;
    }
  >();

  for (const d of sortedDays) {
    cumGross += d.grossScaledPnlUsd;
    cumNet += d.netCopyPnlUsd;
    cumFee += d.copyFeeUsd;
    cumSlip += d.copySlippageUsd;

    const grossEq = Math.max(1, allocatedUsd + cumGross);
    const netEq = Math.max(1, allocatedUsd + cumNet);
    if (grossEq > peakGrossEq) peakGrossEq = grossEq;
    if (netEq > peakNetEq) peakNetEq = netEq;
    const gDd = peakGrossEq > 0 ? ((peakGrossEq - grossEq) / peakGrossEq) * 100 : 0;
    const nDd = peakNetEq > 0 ? ((peakNetEq - netEq) / peakNetEq) * 100 : 0;
    if (gDd > maxGrossDd) maxGrossDd = gDd;
    if (nDd > maxNetDd) maxNetDd = nDd;

    dailyPoints.push({
      t: d.t,
      date: d.date,
      leaderEquityUsd: Number(d.leaderEquityUsd.toFixed(2)),
      fillsCount: d.fillsCount,
      ordersCount: d.ordersCount,
      skippedSmallCount: d.skippedSmallCount,
      leaderVolumeUsd: Number(d.leaderVolumeUsd.toFixed(2)),
      copyVolumeUsd: Number(d.copyVolumeUsd.toFixed(2)),
      grossScaledPnlUsd: Number(d.grossScaledPnlUsd.toFixed(2)),
      netCopyPnlUsd: Number(d.netCopyPnlUsd.toFixed(2)),
      copyFeeUsd: Number(d.copyFeeUsd.toFixed(2)),
      copySlippageUsd: Number(d.copySlippageUsd.toFixed(2)),
      cumGrossPnlUsd: Number(cumGross.toFixed(2)),
      cumNetCopyPnlUsd: Number(cumNet.toFixed(2)),
      cumCopyFeeUsd: Number(cumFee.toFixed(2)),
      cumCopySlippageUsd: Number(cumSlip.toFixed(2)),
      grossReturnPct: Number((((grossEq / allocatedUsd) - 1) * 100).toFixed(2)),
      netCopyReturnPct: Number((((netEq / allocatedUsd) - 1) * 100).toFixed(2)),
      grossDrawdownPct: Number(gDd.toFixed(2)),
      netCopyDrawdownPct: Number(nDd.toFixed(2)),
    });

    const ym = d.date.slice(0, 7);
    const m = monthMap.get(ym) ?? {
      fillsCount: 0,
      ordersCount: 0,
      skippedSmallCount: 0,
      leaderVolumeUsd: 0,
      copyVolumeUsd: 0,
      grossScaledPnlUsd: 0,
      copyFeeUsd: 0,
      copySlippageUsd: 0,
      netCopyPnlUsd: 0,
      takerUsd: 0,
    };
    m.fillsCount += d.fillsCount;
    m.ordersCount += d.ordersCount;
    m.skippedSmallCount += d.skippedSmallCount;
    m.leaderVolumeUsd += d.leaderVolumeUsd;
    m.copyVolumeUsd += d.copyVolumeUsd;
    m.grossScaledPnlUsd += d.grossScaledPnlUsd;
    m.copyFeeUsd += d.copyFeeUsd;
    m.copySlippageUsd += d.copySlippageUsd;
    m.netCopyPnlUsd += d.netCopyPnlUsd;
    m.takerUsd += d.takerUsd;
    monthMap.set(ym, m);
  }

  const monthlyRows: ReplayMonthlyRow[] = Array.from(monthMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([month, m]) => ({
      month,
      label: `${month.slice(2, 4)}/${month.slice(5, 7)}`,
      fillsCount: m.fillsCount,
      ordersCount: m.ordersCount,
      skippedSmallCount: m.skippedSmallCount,
      leaderVolumeUsd: Number(m.leaderVolumeUsd.toFixed(2)),
      copyVolumeUsd: Number(m.copyVolumeUsd.toFixed(2)),
      grossScaledPnlUsd: Number(m.grossScaledPnlUsd.toFixed(2)),
      copyFeeUsd: Number(m.copyFeeUsd.toFixed(2)),
      copySlippageUsd: Number(m.copySlippageUsd.toFixed(2)),
      netCopyPnlUsd: Number(m.netCopyPnlUsd.toFixed(2)),
      takerVolumePct:
        m.leaderVolumeUsd > 0 ? Number(((m.takerUsd / m.leaderVolumeUsd) * 100).toFixed(1)) : 0,
      passRateOrderPct:
        m.ordersCount > 0
          ? Number((((m.ordersCount - m.skippedSmallCount) / m.ordersCount) * 100).toFixed(1))
          : 100,
    }));

  const firstFillMs = orders[0].time;
  const lastFillMs = orders[orders.length - 1].time;

  return {
    address,
    name,
    allocatedUsd: Number(allocatedUsd.toFixed(2)),
    totalFills: windowFills.length,
    totalOrders: orders.length,
    firstFillMs,
    lastFillMs,
    firstFillDate: formatUtc8Date(firstFillMs),
    lastFillDate: formatUtc8Date(lastFillMs),
    activeDays: sortedDays.length,
    leaderTotalVolumeUsd: Number(leaderTotalVolumeUsd.toFixed(2)),
    leaderGrossClosedPnlUsd: Number(leaderGrossClosedPnlUsd.toFixed(2)),
    leaderTotalFeesUsd: Number(leaderTotalFeesUsd.toFixed(2)),
    copyTotalVolumeUsd: Number(copyTotalVolumeUsd.toFixed(2)),
    grossScaledPnlUsd: Number(grossScaledPnlUsd.toFixed(2)),
    copyFeesUsd: Number(copyFeesUsd.toFixed(2)),
    copySlippageUsd: Number(copySlippageUsd.toFixed(2)),
    netCopyPnlUsd: Number(netCopyPnlUsd.toFixed(2)),
    grossReturnPct: Number((((allocatedUsd + grossScaledPnlUsd) / allocatedUsd - 1) * 100).toFixed(2)),
    netCopyReturnPct: Number((((allocatedUsd + netCopyPnlUsd) / allocatedUsd - 1) * 100).toFixed(2)),
    grossMaxDrawdownPct: Number(maxGrossDd.toFixed(2)),
    netCopyMaxDrawdownPct: Number(maxNetDd.toFixed(2)),
    takerVolumePct:
      leaderTotalVolumeUsd > 0
        ? Number(((totalTakerUsd / leaderTotalVolumeUsd) * 100).toFixed(1))
        : 0,
    openTakerVolumePct:
      openTotalUsd > 0 ? Number(((openTakerUsd / openTotalUsd) * 100).toFixed(1)) : 0,
    closeTakerVolumePct:
      closeTotalUsd > 0 ? Number(((closeTakerUsd / closeTotalUsd) * 100).toFixed(1)) : 0,
    skippedSmallOrders,
    skippedSmallVolumeUsd: Number(skippedSmallVolumeUsd.toFixed(2)),
    skippedInheritedOrders,
    skippedInheritedVolumeUsd: Number(skippedInheritedVolumeUsd.toFixed(2)),
    passRateOrderPct:
      orders.length - skippedInheritedOrders > 0
        ? Number(
            ((passedOrders / (orders.length - skippedInheritedOrders)) * 100).toFixed(1)
          )
        : 100,
    passRateVolumePct:
      leaderTotalVolumeUsd - skippedInheritedVolumeUsd > 0
        ? Number(
            (
              (passedLeaderVolumeUsd /
                (leaderTotalVolumeUsd - skippedInheritedVolumeUsd)) *
              100
            ).toFixed(1)
          )
        : 100,
    dailyPoints,
    monthlyRows,
  };
}

export function synthesizeTradeReplays(
  replays: LeaderTradeReplayStats[],
  options: {
    initialCapitalUsd: number;
    weights: Record<string, number>;
    rebalanceMode?: 'dynamic_rebalance' | 'independent_buckets';
    jointWindow?: boolean;
  }
): SynthesizedTradeReplayResult {
  const initialCapitalUsd = Math.max(10, Number(options.initialCapitalUsd) || 2000);
  const active = replays.filter((r) => r.dailyPoints.length > 1);
  if (active.length === 0) {
    return {
      startDate: '--',
      endDate: '--',
      jointStartMs: 0,
      endMs: 0,
      totalFills: 0,
      totalOrders: 0,
      skippedSmallOrders: 0,
      passRateOrderPct: 100,
      passRateVolumePct: 100,
      initialCapitalUsd,
      finalGrossEquityUsd: initialCapitalUsd,
      finalNetEquityUsd: initialCapitalUsd,
      grossReturnPct: 0,
      netReturnPct: 0,
      grossMaxDrawdownPct: 0,
      netMaxDrawdownPct: 0,
      netCalmarRatio: 0,
      totalCopyVolumeUsd: 0,
      totalCopyFeesUsd: 0,
      totalCopySlippageUsd: 0,
      winDayRatePct: 0,
      positiveDays: 0,
      totalDays: 0,
      worstDayNetPct: 0,
      bestDayNetPct: 0,
      points: [],
    };
  }

  // Normalize weights across active leaders
  let wSum = 0;
  for (const r of active) wSum += Math.max(0, options.weights[r.address] ?? 0);
  const normW: Record<string, number> = {};
  for (const r of active) {
    normW[r.address] = wSum > 0 ? Math.max(0, options.weights[r.address] ?? 0) / wSum : 1 / active.length;
  }

  const jointStartMs = options.jointWindow === false
    ? Math.min(...active.map((r) => r.dailyPoints[0].t))
    : Math.max(...active.map((r) => r.dailyPoints[0].t));
  const endMs = Math.max(...active.map((r) => r.dailyPoints[r.dailyPoints.length - 1].t));

  // Build sorted list of all calendar dates in [jointStartMs, endMs] present across any leader
  const dateSet = new Map<string, number>();
  for (const r of active) {
    for (const dp of r.dailyPoints) {
      if (dp.t >= jointStartMs && dp.t <= endMs) {
        dateSet.set(dp.date, dp.t);
      }
    }
  }
  const sortedDates = Array.from(dateSet.entries())
    .map(([date, t]) => ({ date, t }))
    .sort((a, b) => a.t - b.t);

  if (sortedDates.length === 0) {
    return {
      startDate: formatUtc8Date(jointStartMs),
      endDate: formatUtc8Date(endMs),
      jointStartMs,
      endMs,
      totalFills: 0,
      totalOrders: 0,
      skippedSmallOrders: 0,
      passRateOrderPct: 100,
      passRateVolumePct: 100,
      initialCapitalUsd,
      finalGrossEquityUsd: initialCapitalUsd,
      finalNetEquityUsd: initialCapitalUsd,
      grossReturnPct: 0,
      netReturnPct: 0,
      grossMaxDrawdownPct: 0,
      netMaxDrawdownPct: 0,
      netCalmarRatio: 0,
      totalCopyVolumeUsd: 0,
      totalCopyFeesUsd: 0,
      totalCopySlippageUsd: 0,
      winDayRatePct: 0,
      positiveDays: 0,
      totalDays: 0,
      worstDayNetPct: 0,
      bestDayNetPct: 0,
      points: [],
    };
  }

  // Index each leader's daily points by date & precompute carried-forward cumulative return at each date
  const byLeaderDate = new Map<string, Map<string, ReplayDailyPoint>>();
  const baselineGrossPct: Record<string, number> = {};
  const baselineNetPct: Record<string, number> = {};

  for (const r of active) {
    const m = new Map<string, ReplayDailyPoint>();
    for (const dp of r.dailyPoints) m.set(dp.date, dp);
    byLeaderDate.set(r.address, m);

    const anchorPt =
      [...r.dailyPoints].reverse().find((dp) => dp.t <= sortedDates[0].t) ?? r.dailyPoints[0];
    baselineGrossPct[r.address] = anchorPt?.grossReturnPct ?? 0;
    baselineNetPct[r.address] = anchorPt?.netCopyReturnPct ?? 0;
  }

  let simGrossEq = initialCapitalUsd;
  let simNetEq = initialCapitalUsd;
  let peakGrossEq = simGrossEq;
  let peakNetEq = simNetEq;
  let maxGrossDd = 0;
  let maxNetDd = 0;

  const bucketGrossEq: Record<string, number> = {};
  const bucketNetEq: Record<string, number> = {};
  const lastLeaderGrossFactor: Record<string, number> = {};
  const lastLeaderNetFactor: Record<string, number> = {};

  for (const r of active) {
    bucketGrossEq[r.address] = initialCapitalUsd * normW[r.address];
    bucketNetEq[r.address] = initialCapitalUsd * normW[r.address];
    lastLeaderGrossFactor[r.address] = Math.max(0.01, 1 + baselineGrossPct[r.address] / 100);
    lastLeaderNetFactor[r.address] = Math.max(0.01, 1 + baselineNetPct[r.address] / 100);
  }

  let totalFills = 0;
  let totalOrders = 0;
  let skippedSmallOrders = 0;
  let totalCopyVolumeUsd = 0;
  let totalCopyFeesUsd = 0;
  let totalCopySlippageUsd = 0;
  let positiveDays = 0;
  let activeDaysCount = 0;
  let worstDayNetPct = Infinity;
  let bestDayNetPct = -Infinity;

  const points: SynthesizedReplayPoint[] = [];

  for (let i = 0; i < sortedDates.length; i++) {
    const { date, t } = sortedDates[i];
    let dayFills = 0;
    let dayCopyVol = 0;
    let dayCopyFee = 0;

    const currLeaderNetRetPct: Record<string, number> = {};
    const currLeaderGrossRetPct: Record<string, number> = {};

    const stepGrossReturns: Record<string, number> = {};
    const stepNetReturns: Record<string, number> = {};

    for (const r of active) {
      const dp = byLeaderDate.get(r.address)?.get(date);
      if (dp && (i > 0 || dp.fillsCount > 0)) {
        dayFills += dp.fillsCount;
        dayCopyVol += dp.copyVolumeUsd;
        dayCopyFee += dp.copyFeeUsd ?? 0;
        totalFills += dp.fillsCount;
        totalOrders += dp.ordersCount;
        skippedSmallOrders += dp.skippedSmallCount;
        totalCopyVolumeUsd += dp.copyVolumeUsd;
        totalCopyFeesUsd += Math.max(0, dp.grossScaledPnlUsd - dp.netCopyPnlUsd); // approximate daily diff when skipped=0
      }

      const nextGrossFactor = dp
        ? Math.max(0.01, 1 + dp.grossReturnPct / 100)
        : lastLeaderGrossFactor[r.address];
      const nextNetFactor = dp
        ? Math.max(0.01, 1 + dp.netCopyReturnPct / 100)
        : lastLeaderNetFactor[r.address];

      stepGrossReturns[r.address] =
        lastLeaderGrossFactor[r.address] > 0
          ? nextGrossFactor / lastLeaderGrossFactor[r.address] - 1
          : 0;
      stepNetReturns[r.address] =
        lastLeaderNetFactor[r.address] > 0
          ? nextNetFactor / lastLeaderNetFactor[r.address] - 1
          : 0;

      lastLeaderGrossFactor[r.address] = nextGrossFactor;
      lastLeaderNetFactor[r.address] = nextNetFactor;

      const baseGF = Math.max(0.01, 1 + baselineGrossPct[r.address] / 100);
      const baseNF = Math.max(0.01, 1 + baselineNetPct[r.address] / 100);
      currLeaderGrossRetPct[r.address] = Number(((nextGrossFactor / baseGF - 1) * 100).toFixed(2));
      currLeaderNetRetPct[r.address] = Number(((nextNetFactor / baseNF - 1) * 100).toFixed(2));
    }

    if (i > 0) {
      const prevNetEq = simNetEq;
      if (options.rebalanceMode === 'independent_buckets') {
        let nextG = 0;
        let nextN = 0;
        for (const r of active) {
          bucketGrossEq[r.address] *= 1 + stepGrossReturns[r.address];
          bucketNetEq[r.address] *= 1 + stepNetReturns[r.address];
          nextG += bucketGrossEq[r.address];
          nextN += bucketNetEq[r.address];
        }
        simGrossEq = Math.max(1, nextG);
        simNetEq = Math.max(1, nextN);
      } else {
        let portGRet = 0;
        let portNRet = 0;
        for (const r of active) {
          const w = normW[r.address];
          portGRet += w * stepGrossReturns[r.address];
          portNRet += w * stepNetReturns[r.address];
        }
        simGrossEq = Math.max(1, simGrossEq * (1 + portGRet));
        simNetEq = Math.max(1, simNetEq * (1 + portNRet));
      }

      const dayNetPct = prevNetEq > 0 ? ((simNetEq - prevNetEq) / prevNetEq) * 100 : 0;
      activeDaysCount += 1;
      if (dayNetPct >= 0) positiveDays += 1;
      if (dayNetPct < worstDayNetPct) worstDayNetPct = dayNetPct;
      if (dayNetPct > bestDayNetPct) bestDayNetPct = dayNetPct;
    }

    if (simGrossEq > peakGrossEq) peakGrossEq = simGrossEq;
    if (simNetEq > peakNetEq) peakNetEq = simNetEq;
    const gDd = peakGrossEq > 0 ? ((peakGrossEq - simGrossEq) / peakGrossEq) * 100 : 0;
    const nDd = peakNetEq > 0 ? ((peakNetEq - simNetEq) / peakNetEq) * 100 : 0;
    if (gDd > maxGrossDd) maxGrossDd = gDd;
    if (nDd > maxNetDd) maxNetDd = nDd;

    points.push({
      t,
      date,
      portfolioEquityUsd: Number(simGrossEq.toFixed(2)),
      portfolioNetEquityUsd: Number(simNetEq.toFixed(2)),
      portfolioReturnPct: Number((((simGrossEq / initialCapitalUsd) - 1) * 100).toFixed(2)),
      portfolioNetReturnPct: Number((((simNetEq / initialCapitalUsd) - 1) * 100).toFixed(2)),
      drawdownPct: Number(gDd.toFixed(2)),
      netDrawdownPct: Number(nDd.toFixed(2)),
      dailyFillsCount: dayFills,
      dailyCopyVolumeUsd: Number(dayCopyVol.toFixed(2)),
      dailyCopyFeeUsd: Number(dayCopyFee.toFixed(2)),
      leaderNetReturnPct: currLeaderNetRetPct,
      leaderGrossReturnPct: currLeaderGrossRetPct,
    });
  }

  // Sum exact leader fees & slippage scaled to portfolio
  let exactWeightedFees = 0;
  let exactWeightedSlip = 0;
  let sumPassOrders = 0;
  let sumTotalOrders = 0;
  let sumPassVol = 0;
  let sumTotalVol = 0;
  for (const r of active) {
    const scale = (initialCapitalUsd * normW[r.address]) / Math.max(1, r.allocatedUsd);
    exactWeightedFees += r.copyFeesUsd * scale;
    exactWeightedSlip += r.copySlippageUsd * scale;
    const inheritedOrders = r.skippedInheritedOrders ?? 0;
    const inheritedVol = r.skippedInheritedVolumeUsd ?? 0;
    // Legacy closes are not actionable by a fresh copy account; exclude them
    // from the pass-rate denominator instead of counting them as passes.
    sumTotalOrders += r.totalOrders - inheritedOrders;
    sumPassOrders += r.totalOrders - r.skippedSmallOrders - inheritedOrders;
    sumTotalVol += r.leaderTotalVolumeUsd - inheritedVol;
    sumPassVol += r.leaderTotalVolumeUsd - r.skippedSmallVolumeUsd - inheritedVol;
  }
  totalCopyFeesUsd = exactWeightedFees;
  totalCopySlippageUsd = exactWeightedSlip;

  const grossReturnPct = Number((((simGrossEq / initialCapitalUsd) - 1) * 100).toFixed(2));
  const netReturnPct = Number((((simNetEq / initialCapitalUsd) - 1) * 100).toFixed(2));
  const netCalmarRatio =
    maxNetDd > 0 ? Number((netReturnPct / maxNetDd).toFixed(2)) : netReturnPct > 0 ? 99.9 : 0;

  return {
    startDate: sortedDates[0].date,
    endDate: sortedDates[sortedDates.length - 1].date,
    jointStartMs: sortedDates[0].t,
    endMs: sortedDates[sortedDates.length - 1].t,
    totalFills,
    totalOrders,
    skippedSmallOrders,
    passRateOrderPct:
      sumTotalOrders > 0 ? Number(((sumPassOrders / sumTotalOrders) * 100).toFixed(1)) : 100,
    passRateVolumePct:
      sumTotalVol > 0 ? Number(((sumPassVol / sumTotalVol) * 100).toFixed(1)) : 100,
    initialCapitalUsd,
    finalGrossEquityUsd: Number(simGrossEq.toFixed(2)),
    finalNetEquityUsd: Number(simNetEq.toFixed(2)),
    grossReturnPct,
    netReturnPct,
    grossMaxDrawdownPct: Number(maxGrossDd.toFixed(2)),
    netMaxDrawdownPct: Number(maxNetDd.toFixed(2)),
    netCalmarRatio,
    totalCopyVolumeUsd: Number(totalCopyVolumeUsd.toFixed(2)),
    totalCopyFeesUsd: Number(totalCopyFeesUsd.toFixed(2)),
    totalCopySlippageUsd: Number(totalCopySlippageUsd.toFixed(2)),
    winDayRatePct:
      activeDaysCount > 0 ? Number(((positiveDays / activeDaysCount) * 100).toFixed(1)) : 0,
    positiveDays,
    totalDays: activeDaysCount,
    worstDayNetPct: activeDaysCount > 0 ? Number(worstDayNetPct.toFixed(2)) : 0,
    bestDayNetPct: activeDaysCount > 0 ? Number(bestDayNetPct.toFixed(2)) : 0,
    points,
  };
}

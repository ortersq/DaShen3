import type {
  StudioCoinBreakdown,
  StudioDailyCurvePoint,
  StudioLeaderAnalysis,
  StudioPortfolioItem,
  StudioRecentLog,
} from '../types/console';

export const SPOT_HEDGE_TOKENS = new Set(['UBTC', 'UETH', 'USOL', 'HYPE', 'UZEC', 'UXRP']);
export const STABLECOINS = new Set(['USDC', 'USDH', 'USDT0']);
export const RETAIL_CRYPTO_TAKER = 0.00045;
export const RETAIL_XYZ_TAKER = 0.00070;

export const PRESET_5 = [
  '0x2312171890250347dbf1b082bdf7950504909e92',
  '0x7f1e97d8eb3ddb8659cb59d611becc438f89b7a2',
  '0xd46979f07f5d1e86ae2dcc5e6e0f3af5fe270471',
  '0xd70c9e61ba506a8cf1c25b54d14b25abdc048fd4',
  '0xf04ac903c91a028c9a6de6dcb86875920f02206c',
];

const UTC8_OFFSET_MS = 8 * 3600 * 1000;

export function formatUtc8Day(tsMs: number): string {
  return new Date(tsMs + UTC8_OFFSET_MS).toISOString().slice(0, 10);
}

export function formatUtc8Month(tsMs: number): string {
  return new Date(tsMs + UTC8_OFFSET_MS).toISOString().slice(0, 7);
}

export function formatUtc8DateTime(tsMs: number): string {
  return new Date(tsMs + UTC8_OFFSET_MS).toISOString().slice(0, 19).replace('T', ' ');
}

export function formatUtc8ShortDateTime(tsMs: number): string {
  return new Date(tsMs + UTC8_OFFSET_MS).toISOString().slice(5, 19).replace('T', ' ');
}

export interface Stage1LeaderboardRow {
  address: string;
  av: number;
  w_pnl: number;
  m_pnl: number;
  m_roi: number;
  all_pnl: number;
  all_roi: number;
  turnover: number;
}

export interface RawLeaderboardEntry {
  ethAddress?: string;
  accountValue?: number | string;
  windowPerformances?: [string, { pnl?: number | string; roi?: number | string; vlm?: number | string }][];
}

export function filterStage1Leaderboard(rows: RawLeaderboardEntry[]): Stage1LeaderboardRow[] {
  const stage1: Stage1LeaderboardRow[] = [];
  for (const r of rows) {
    const addr = typeof r.ethAddress === 'string' ? r.ethAddress : '';
    if (!addr) continue;
    const av = Number(r.accountValue ?? 0);
    if (!Number.isFinite(av) || av < 50_000 || av > 2_000_000) continue;

    const wp = new Map(r.windowPerformances ?? []);
    const weekObj = wp.get('week');
    const monthObj = wp.get('month');
    const allObj = wp.get('allTime');
    if (!monthObj || !allObj) continue;

    const wPnl = Number(weekObj?.pnl ?? 0);
    const mPnl = Number(monthObj.pnl);
    const mRoi = Number(monthObj.roi);
    const mVlm = Number(monthObj.vlm);
    const allPnl = Number(allObj.pnl);
    const allRoi = Number(allObj.roi);

    if (
      !Number.isFinite(mPnl) ||
      !Number.isFinite(mRoi) ||
      !Number.isFinite(mVlm) ||
      !Number.isFinite(allPnl) ||
      !Number.isFinite(allRoi)
    ) {
      continue;
    }

    if (allPnl < 30_000 || allRoi < 0.35 || mPnl < -0.08 * av) continue;
    const turnover = mVlm / av;
    if (turnover < 0.5 || turnover > 60.0) continue;

    stage1.push({
      address: addr,
      av,
      w_pnl: Number.isFinite(wPnl) ? wPnl : 0,
      m_pnl: mPnl,
      m_roi: mRoi,
      all_pnl: allPnl,
      all_roi: allRoi,
      turnover,
    });
  }
  return stage1;
}

export function buildFiveTracksPool(
  stage1: Stage1LeaderboardRow[],
  trackTopN: number
): {
  tracksInfo: Record<string, number>;
  pool: (Stage1LeaderboardRow & { tracks: string[] })[];
} {
  const topN = Math.max(1, Math.min(200, Math.round(trackTopN)));
  const tracks: Record<string, Stage1LeaderboardRow[]> = {
    'A_总利润榜': [...stage1].sort((a, b) => b.all_pnl - a.all_pnl).slice(0, topN),
    'B_综合效率榜': [...stage1]
      .sort(
        (a, b) =>
          Math.min(b.all_roi, 15.0) * Math.log10(Math.max(b.all_pnl, 10)) -
          Math.min(a.all_roi, 15.0) * Math.log10(Math.max(a.all_pnl, 10))
      )
      .slice(0, topN),
    'C_近期双正活跃榜': stage1
      .filter((x) => x.w_pnl > 0 && x.m_pnl > 0 && x.m_roi >= 0.03 && x.m_roi <= 1.2)
      .sort(
        (a, b) =>
          b.m_roi * Math.log10(Math.max(b.m_pnl, 10)) -
          a.m_roi * Math.log10(Math.max(a.m_pnl, 10))
      )
      .slice(0, topN),
    'D_中小资金黑马榜': stage1
      .filter((x) => x.av >= 50_000 && x.av <= 300_000)
      .sort(
        (a, b) =>
          Math.min(b.all_roi, 15.0) * Math.log10(Math.max(b.all_pnl, 10)) -
          Math.min(a.all_roi, 15.0) * Math.log10(Math.max(a.all_pnl, 10))
      )
      .slice(0, topN),
    'E_低换手波段榜': stage1
      .filter((x) => x.turnover >= 0.5 && x.turnover <= 15.0)
      .sort((a, b) => b.all_pnl / Math.max(b.av, 1) - a.all_pnl / Math.max(a.av, 1))
      .slice(0, topN),
  };

  const tracksInfo: Record<string, number> = {};
  const merged = new Map<string, Stage1LeaderboardRow & { tracks: string[] }>();

  for (const [tName, items] of Object.entries(tracks)) {
    tracksInfo[tName] = items.length;
    items.forEach((item, idx) => {
      const existing = merged.get(item.address);
      if (existing) {
        existing.tracks.push(`${tName}#${idx + 1}`);
      } else {
        merged.set(item.address, {
          ...item,
          tracks: [`${tName}#${idx + 1}`],
        });
      }
    });
  }

  const pool = [...merged.values()].sort(
    (a, b) => b.tracks.length - a.tracks.length || b.all_pnl - a.all_pnl
  );

  return { tracksInfo, pool };
}

export interface StudioTwrMonthlyResult {
  age_days: number;
  live_eq: number;
  pnl_365: number;
  dd_365: number;
  twr_dd_365: number;
  twr_roi_365: number;
  win_months: number;
  total_months: number;
  monthly_usd: Record<string, number>;
  monthly_pct: Record<string, number>;
  daily_curve: StudioDailyCurvePoint[];
  pnl_pts: [number, number][];
  av_map: Map<number, number>;
  first_ts: number;
}

export interface RawPortfolioWindow {
  pnlHistory?: [number | string, number | string][];
  accountValueHistory?: [number | string, number | string][];
}

export function buildDailyTwrAndMonthly(
  portDict: Record<string, RawPortfolioWindow>,
  fallbackAv: number
): StudioTwrMonthlyResult | null {
  const allD = portDict.allTime ?? {};
  const pnlHist = allD.pnlHistory ?? [];
  const avHist = allD.accountValueHistory ?? [];
  if (pnlHist.length < 5) return null;

  const firstTs = Number(pnlHist[0][0]);
  const nowTs = Number(pnlHist[pnlHist.length - 1][0]);
  const ageDays = (nowTs - firstTs) / 86_400_000;
  const avMap = new Map<number, number>();
  for (const [ts, v] of avHist) {
    avMap.set(Number(ts), Number(v));
  }
  const liveEq = avHist.length > 0 ? Number(avHist[avHist.length - 1][1]) : fallbackAv;

  // 1. 按天聚合 -> 构建近365天无充提污染日线 TWR 曲线
  const dailyPnlEnd = new Map<string, number>();
  const dailyAvEnd = new Map<string, number>();
  for (const [tsRaw, pRaw] of pnlHist) {
    const tsI = Number(tsRaw);
    const dayStr = formatUtc8Day(tsI);
    dailyPnlEnd.set(dayStr, Number(pRaw));
    const avVal = avMap.get(tsI);
    if (avVal !== undefined && avVal > 0) {
      dailyAvEnd.set(dayStr, avVal);
    }
  }

  const cutoffDay = formatUtc8Day(nowTs - 365 * 86_400_000);
  const sortedDays = [...dailyPnlEnd.keys()].sort();

  let nav = 1.0;
  let peakNav = 1.0;
  let maxTwrDd = 0.0;
  let prevP: number | null = null;
  let prevAv: number | null = null;
  const dailyCurve: StudioDailyCurvePoint[] = [];

  for (const day of sortedDays) {
    const p = dailyPnlEnd.get(day)!;
    const av = dailyAvEnd.get(day) ?? liveEq;
    if (prevP === null || prevAv === null) {
      prevP = p;
      prevAv = av;
      if (day >= cutoffDay) {
        dailyCurve.push({ d: day, nav: 1.0, ret: 0.0, dd: 0.0, pnl: Math.round(p * 10) / 10 });
      }
      continue;
    }

    const dp = p - prevP;
    const opAv = Math.max(prevAv, av - dp, 10_000);
    const dRet = Math.max(Math.min(dp / opAv, 1.0), -0.60);
    prevP = p;
    prevAv = av;

    if (day >= cutoffDay) {
      nav *= Math.max(1.0 + dRet, 0.05);
      peakNav = Math.max(peakNav, nav);
      const dd = ((nav - peakNav) / peakNav) * 100.0;
      maxTwrDd = Math.min(maxTwrDd, dd);
      dailyCurve.push({
        d: day,
        nav: Number(nav.toFixed(4)),
        ret: Number(dRet.toFixed(6)),
        dd: Number(dd.toFixed(2)),
        pnl: Math.round(p * 10) / 10,
      });
    }
  }

  // 2. 按自然月分组
  const mEnd = new Map<string, number>();
  const mAvs = new Map<string, number[]>();
  for (const [tsRaw, pRaw] of pnlHist) {
    const tsI = Number(tsRaw);
    const ym = formatUtc8Month(tsI);
    mEnd.set(ym, Number(pRaw));
    const avVal = avMap.get(tsI);
    if (avVal !== undefined && avVal > 0) {
      const arr = mAvs.get(ym) ?? [];
      arr.push(avVal);
      mAvs.set(ym, arr);
    }
  }

  let prevMp = 0.0;
  const monthlyUsd: Record<string, number> = {};
  const monthlyPct: Record<string, number> = {};
  const activeMonths: [string, number][] = [];

  for (const ym of [...mEnd.keys()].sort()) {
    const endP = mEnd.get(ym)!;
    const mp = endP - prevMp;
    prevMp = endP;
    const avArr = mAvs.get(ym);
    const avgAv =
      avArr && avArr.length > 0
        ? Math.max(avArr.reduce((s, v) => s + v, 0) / avArr.length, 10_000)
        : Math.max(liveEq, 10_000);
    if (Math.abs(mp) > 1.0) {
      activeMonths.push([ym, mp]);
    }
    monthlyUsd[ym] = Math.round(mp * 10) / 10;
    monthlyPct[ym] = Number(Math.max(Math.min(mp / avgAv, 2.0), -0.85).toFixed(5));
  }

  const recent12 = activeMonths.slice(-12);
  const winM = recent12.filter(([, v]) => v > 0).length;

  const cutoff365Ms = nowTs - 365 * 86_400_000;
  const pnl365: [number, number][] = [];
  for (const [tsRaw, vRaw] of pnlHist) {
    const ts = Number(tsRaw);
    if (ts >= cutoff365Ms) pnl365.push([ts, Number(vRaw)]);
  }
  const pnlGain365 =
    pnl365.length >= 2 ? pnl365[pnl365.length - 1][1] - pnl365[0][1] : 0.0;

  let peakP = pnl365.length > 0 ? pnl365[0][1] : 0.0;
  let peakAv = Math.max(
    pnl365.length > 0 ? (avMap.get(pnl365[0][0]) ?? liveEq) : liveEq,
    liveEq,
    1.0
  );
  let rawDd365 = 0.0;
  for (const [ts, p] of pnl365) {
    const curAv = avMap.get(ts) ?? liveEq;
    if (p > peakP) {
      peakP = p;
      peakAv = Math.max(curAv, liveEq, 1.0);
    }
    const drop = peakP - p;
    if (drop > 0) {
      rawDd365 = Math.max(rawDd365, (drop / Math.max(peakAv, curAv, 1.0)) * 100.0);
    }
  }

  return {
    age_days: Math.round(ageDays),
    live_eq: Math.round(liveEq * 10) / 10,
    pnl_365: Math.round(pnlGain365),
    dd_365: Number(rawDd365.toFixed(2)),
    twr_dd_365: Number(Math.abs(maxTwrDd).toFixed(2)),
    twr_roi_365: Number(((nav - 1.0) * 100.0).toFixed(1)),
    win_months: winM,
    total_months: recent12.length,
    monthly_usd: monthlyUsd,
    monthly_pct: monthlyPct,
    daily_curve: dailyCurve,
    pnl_pts: pnlHist.map(([ts, v]) => [Number(ts), Number(v)]),
    av_map: avMap,
    first_ts: firstTs,
  };
}

export interface RawLedgerEvent {
  time?: number | string;
  delta?: {
    type?: string;
    usdc?: number | string;
    amount?: number | string;
    token?: string;
    user?: string;
    destination?: string;
  };
}

export function checkRescueDeposits(
  addr: string,
  ledger: RawLedgerEvent[],
  pnlPts: [number, number][],
  avMap: Map<number, number>,
  firstTs: number
): { ok: boolean; reason: string; depTotal: number; wdrTotal: number } {
  const addrLower = addr.toLowerCase();
  let depTotal = 0.0;
  let wdrTotal = 0.0;
  let liqCnt = 0;
  const inflows: [number, number][] = [];

  for (const ev of ledger) {
    const d = ev.delta ?? {};
    const tp = d.type ?? '';
    const tMs = Number(ev.time ?? 0);
    if (tp === 'liquidation') {
      liqCnt += 1;
    } else if (tp === 'deposit') {
      const amt = Number(d.usdc ?? 0);
      depTotal += amt;
      if (amt >= 1000) inflows.push([tMs, amt]);
    } else if (tp === 'withdraw') {
      wdrTotal += Number(d.usdc ?? 0);
    } else if (
      (tp === 'send' || tp === 'internalTransfer') &&
      STABLECOINS.has(d.token ?? 'USDC')
    ) {
      const src = (d.user ?? '').toLowerCase();
      const dst = (d.destination ?? '').toLowerCase();
      const amt = Number(d.usdc ?? d.amount ?? 0);
      if (dst === addrLower && src !== addrLower && amt >= 1000) {
        inflows.push([tMs, amt]);
      }
    }
  }

  if (liqCnt > 0) {
    return {
      ok: false,
      reason: `历史存在${liqCnt}次强平`,
      depTotal: Math.round(depTotal),
      wdrTotal: Math.round(wdrTotal),
    };
  }

  const getPnlBefore = (tTarget: number): [number, number] => {
    let best: [number, number] | null = null;
    for (const pt of pnlPts) {
      if (pt[0] <= tTarget) best = pt;
      else break;
    }
    return best ?? (pnlPts.length > 0 ? pnlPts[0] : [0, 0.0]);
  };

  for (const [tMs] of inflows) {
    if (tMs <= firstTs + 7 * 86_400_000) continue;
    let net24h = 0.0;
    for (const ev of ledger) {
      if (Math.abs(Number(ev.time ?? 0) - tMs) <= 43_200_000) {
        const d = ev.delta ?? {};
        const tp = d.type ?? '';
        if (tp === 'deposit') {
          net24h += Number(d.usdc ?? 0);
        } else if (tp === 'withdraw') {
          net24h -= Number(d.usdc ?? 0);
        } else if (
          (tp === 'send' || tp === 'internalTransfer') &&
          STABLECOINS.has(d.token ?? 'USDC')
        ) {
          const src = (d.user ?? '').toLowerCase();
          const dst = (d.destination ?? '').toLowerCase();
          const a = Number(d.usdc ?? d.amount ?? 0);
          if (dst === addrLower && src !== addrLower) net24h += a;
          else if (src === addrLower && dst !== addrLower) net24h -= a;
        }
      }
    }
    const [tsNow, pNow] = getPnlBefore(tMs);
    const [, p7d] = getPnlBefore(tMs - 7 * 86_400_000);
    const avBefore = avMap.get(tsNow) ?? 0.0;
    if (avBefore >= 5000 && net24h >= 0.15 * avBefore && pNow - p7d < -0.15 * avBefore) {
      return {
        ok: false,
        reason: '疑似浮亏>15%时紧急充钱补仓',
        depTotal: Math.round(depTotal),
        wdrTotal: Math.round(wdrTotal),
      };
    }
  }

  return {
    ok: true,
    reason: '零救命补仓',
    depTotal: Math.round(depTotal),
    wdrTotal: Math.round(wdrTotal),
  };
}

export interface RawStudioFill {
  coin?: string;
  px?: number | string;
  sz?: number | string;
  side?: string;
  dir?: string;
  time?: number | string;
  closedPnl?: number | string;
  fee?: number | string;
  crossed?: boolean;
  startPosition?: number | string;
  tid?: number | string;
}

export function auditMicroFillsForStep1(
  fills: RawStudioFill[],
  allowXyz: boolean
): { ok: boolean; dropReason?: string } {
  if (!fills || fills.length < 30) {
    return { ok: false, dropReason: '6.近期成交过少' };
  }
  const fillsAsc = [...fills].sort((a, b) => Number(a.time ?? 0) - Number(b.time ?? 0));
  const spanDays = Math.max(
    (Number(fillsAsc[fillsAsc.length - 1].time ?? 0) - Number(fillsAsc[0].time ?? 0)) / 86_400_000,
    0.1
  );

  let totV = 0.0;
  let cryV = 0.0;
  let takerC = 0;
  let makerC = 0;
  let wC = 0;
  let lC = 0;
  let wU = 0.0;
  let lU = 0.0;
  let waves = 0;
  const lastW = new Map<string, number>();
  const openTs = new Map<string, number>();
  const holds: number[] = [];

  for (const f of fillsAsc) {
    const cn = f.coin ?? '';
    const px = Number(f.px ?? 0);
    const sz = Number(f.sz ?? 0);
    const v = px * sz;
    totV += v;
    const tMs = Number(f.time ?? 0);
    const d = f.dir ?? '';

    if (!cn.includes(':') && !cn.includes('@') && !cn.includes('/')) {
      cryV += v;
    }
    if (f.crossed === true) takerC += 1;
    else if (f.crossed === false) makerC += 1;

    if ((d.includes('Open') || d.includes('>')) && tMs - (lastW.get(cn) ?? 0) > 180_000) {
      waves += 1;
      lastW.set(cn, tMs);
    }

    const cp = Number(f.closedPnl ?? 0);
    if (cp > 0) {
      wC += 1;
      wU += cp;
    } else if (cp < 0) {
      lC += 1;
      lU += Math.abs(cp);
    }

    const sp = Number(f.startPosition ?? 0);
    const sg = f.side === 'B' ? sz : -sz;
    if (Math.abs(sp) < 1e-8 && Math.abs(sp + sg) >= 1e-8) {
      openTs.set(cn, tMs);
    } else if (
      Math.abs(sp) >= 1e-8 &&
      (Math.abs(sp + sg) < 1e-8 || sp * (sp + sg) < 0) &&
      openTs.has(cn)
    ) {
      const prevT = openTs.get(cn)!;
      openTs.delete(cn);
      holds.push((tMs - prevT) / 3_600_000);
      if (sp * (sp + sg) < 0) {
        openTs.set(cn, tMs);
      }
    }
  }

  const cryPct = (cryV / Math.max(totV, 1.0)) * 100.0;
  if (!allowXyz && cryPct < 80.0) {
    return { ok: false, dropReason: '6.纯加密<80%(美股已关)' };
  }
  const takerPct = (takerC / Math.max(takerC + makerC, 1)) * 100.0;
  if (takerPct < 60.0) {
    return { ok: false, dropReason: '6.Maker挂单过多(Taker<60%)' };
  }
  if (holds.length < 5) {
    return { ok: false, dropReason: '6.完整回合<5' };
  }
  const medH = [...holds].sort((a, b) => a - b)[Math.floor(holds.length / 2)];
  if (medH < 6.0 || medH > 72.0) {
    return { ok: false, dropReason: '6.持仓中位不在6~72h' };
  }
  if (waves / spanDays > 5.0) {
    return { ok: false, dropReason: '6.日均波次>5波' };
  }
  if (wC + lC < 15) {
    return { ok: false, dropReason: '6.已平仓<15' };
  }
  const wr = (wC / (wC + lC)) * 100.0;
  const pf = lU > 0 ? wU / lU : 99.0;
  if (wr < 45.0 || wr > 88.0 || pf < 1.35 || pf > 15.0) {
    return { ok: false, dropReason: '6.胜率/盈亏比不健康' };
  }
  return { ok: true };
}

export interface Studio30dFeatures {
  fills_30d_cnt: number;
  waves_30d: number;
  vlm_30d: number;
  pnl_30d: number;
  crypto_share: number;
  taker_pct: number;
  med_hold: number;
  wr_30d: number;
  pf_30d: number;
  style: '偏多' | '偏空' | '多空均衡';
  pass_quarter_pct: number;
  est_monthly_fee_rate: number;
  last_trade_days: number;
  target_batches: Record<string, number>;
  target_vlm: number;
  coin_breakdown: StudioCoinBreakdown[];
  recent_30_logs: StudioRecentLog[];
}

export function analyzeFills30dFeatures(
  fills30d: RawStudioFill[],
  liveEq: number,
  capital: number,
  allowXyz: boolean,
  nowMs = Date.now()
): Studio30dFeatures {
  let vlmAll = 0.0;
  let pnlAll = 0.0;
  let vlmCry = 0.0;
  let pnlCry = 0.0;
  let feeEst30d = 0.0;
  let takerC = 0;
  let makerC = 0;
  let winsC = 0;
  let lossC = 0;
  let wUsd = 0.0;
  let lUsd = 0.0;
  let longC = 0;
  let shortC = 0;

  const coinStats = new Map<
    string,
    { cnt: number; vlm: number; pnl: number; wins: number; losses: number }
  >();
  const batchesAll = new Map<string, number>();
  const batchesCry = new Map<string, number>();
  const wavesSet = new Set<string>();
  const openTs = new Map<string, number>();
  const holds: number[] = [];
  const recent30Logs: StudioRecentLog[] = [];

  for (const x of fills30d) {
    const c = x.coin ?? '';
    if (c.includes('@') || c.includes('/')) continue;
    const px = Number(x.px ?? 0);
    const sz = Number(x.sz ?? 0);
    const v = px * sz;
    const cp = Number(x.closedPnl ?? 0);
    const d = x.dir ?? '';
    const tMs = Number(x.time ?? 0);
    const isXyz = c.includes(':');

    vlmAll += v;
    pnlAll += cp;
    feeEst30d += v * (isXyz ? RETAIL_XYZ_TAKER : RETAIL_CRYPTO_TAKER);

    const bKey = `${c}|${x.side ?? ''}|${Math.floor(tMs / 3000)}`;
    batchesAll.set(bKey, (batchesAll.get(bKey) ?? 0) + v);
    if (!isXyz) {
      vlmCry += v;
      pnlCry += cp;
      batchesCry.set(bKey, (batchesCry.get(bKey) ?? 0) + v);
    }

    if (d.includes('Open') || d.includes('>')) {
      wavesSet.add(`${c}|${Math.floor(tMs / 180_000)}`);
    }
    if (x.crossed === true) takerC += 1;
    else makerC += 1;

    if (d.includes('Long')) longC += 1;
    else if (d.includes('Short')) shortC += 1;

    if (cp > 0) {
      winsC += 1;
      wUsd += cp;
    } else if (cp < 0) {
      lossC += 1;
      lUsd += Math.abs(cp);
    }

    const cs = coinStats.get(c) ?? { cnt: 0, vlm: 0, pnl: 0, wins: 0, losses: 0 };
    cs.cnt += 1;
    cs.vlm += v;
    cs.pnl += cp;
    if (cp > 0) cs.wins += 1;
    else if (cp < 0) cs.losses += 1;
    coinStats.set(c, cs);

    const sp = Number(x.startPosition ?? 0);
    const sg = x.side === 'B' ? sz : -sz;
    if (Math.abs(sp) < 1e-8 && Math.abs(sp + sg) >= 1e-8) {
      openTs.set(c, tMs);
    } else if (
      Math.abs(sp) >= 1e-8 &&
      (Math.abs(sp + sg) < 1e-8 || sp * (sp + sg) < 0) &&
      openTs.has(c)
    ) {
      const prevT = openTs.get(c)!;
      openTs.delete(c);
      holds.push((tMs - prevT) / 3_600_000);
      if (sp * (sp + sg) < 0) openTs.set(c, tMs);
    }
  }

  for (const x of fills30d.slice(-30).reverse()) {
    const px = Number(x.px ?? 0);
    const sz = Number(x.sz ?? 0);
    recent30Logs.push({
      time: formatUtc8ShortDateTime(Number(x.time ?? 0)),
      coin: x.coin ?? '',
      dir: x.dir ?? '',
      vlm: Number((px * sz).toFixed(1)),
      px,
      pnl: Number(Number(x.closedPnl ?? 0).toFixed(1)),
      mk: x.crossed === true ? 'Taker' : 'Maker',
    });
  }

  const takerPct = Number(((takerC / Math.max(takerC + makerC, 1)) * 100).toFixed(1));
  const sortedHolds = [...holds].sort((a, b) => a - b);
  const medHold =
    sortedHolds.length > 0 ? Number(sortedHolds[Math.floor(sortedHolds.length / 2)].toFixed(1)) : 0.0;
  const wr30d = Number(((winsC / Math.max(winsC + lossC, 1)) * 100).toFixed(1));
  const pf30d = lUsd > 0 ? Number((wUsd / lUsd).toFixed(2)) : 99.0;
  const cryptoShare = Number(((vlmCry / Math.max(vlmAll, 1)) * 100).toFixed(1));
  const style: '偏多' | '偏空' | '多空均衡' =
    longC > shortC * 2 ? '偏多' : shortC > longC * 2 ? '偏空' : '多空均衡';

  const testAlloc = Math.max(capital * 0.25, 250.0);
  const rTest = testAlloc / Math.max(liveEq, 1.0);
  const targetBatches = allowXyz ? batchesAll : batchesCry;
  const targetVlm = allowXyz ? vlmAll : vlmCry;

  let passedBatchVlm = 0;
  const batchesObj: Record<string, number> = {};
  for (const [k, v] of targetBatches.entries()) {
    batchesObj[k] = v;
    if (v * rTest >= 10.5) passedBatchVlm += v;
  }

  const passQuarterPct = Number(((passedBatchVlm / Math.max(targetVlm, 1.0)) * 100.0).toFixed(1));
  const estMonthlyFeeRate =
    (allowXyz ? feeEst30d : vlmCry * RETAIL_CRYPTO_TAKER) / Math.max(liveEq, 1.0);
  const lastTradeDays =
    fills30d.length > 0
      ? (nowMs - Number(fills30d[fills30d.length - 1].time ?? 0)) / 86_400_000
      : 99.0;

  const coinBreakdown: StudioCoinBreakdown[] = [...coinStats.entries()]
    .sort((a, b) => b[1].vlm - a[1].vlm)
    .slice(0, 8)
    .map(([coin, s]) => ({
      coin,
      cnt: s.cnt,
      vlm: Math.round(s.vlm),
      pnl: Number(s.pnl.toFixed(1)),
      wr: Number(((s.wins / Math.max(s.wins + s.losses, 1)) * 100).toFixed(1)),
    }));

  return {
    fills_30d_cnt: fills30d.length,
    waves_30d: wavesSet.size,
    vlm_30d: Math.round(allowXyz ? vlmAll : vlmCry),
    pnl_30d: Number((allowXyz ? pnlAll : pnlCry).toFixed(1)),
    crypto_share: cryptoShare,
    taker_pct: takerPct,
    med_hold: medHold,
    wr_30d: wr30d,
    pf_30d: pf30d,
    style,
    pass_quarter_pct: passQuarterPct,
    est_monthly_fee_rate: estMonthlyFeeRate,
    last_trade_days: lastTradeDays,
    target_batches: batchesObj,
    target_vlm: targetVlm,
    coin_breakdown: coinBreakdown,
    recent_30_logs: recent30Logs,
  };
}

export function computeStudioScoreAndVerdict(input: {
  ageDays: number;
  okLedger: boolean;
  rescueMsg: string;
  hedgeTokens: string[];
  takerPct: number;
  passQuarterPct: number;
  estMonthlyFeeRate: number;
  dd365: number;
  cryptoShare: number;
  allowXyz: boolean;
  lastTradeDays: number;
}): {
  score: number;
  verdict: string;
  checked: boolean;
  reasons: string[];
} {
  let score = 50;
  const reasons: string[] = [];

  if (input.ageDays >= 365) {
    score += 15;
    reasons.push(`✅ 资历深厚(${input.ageDays}天)`);
  } else if (input.ageDays >= 180) {
    score += 8;
    reasons.push(`✅ 存续超半年(${input.ageDays}天)`);
  } else {
    score -= 20;
    reasons.push(`❌ 资历太浅(${input.ageDays}天)`);
  }

  if (input.okLedger) {
    score += 10;
    reasons.push('✅ 零强平且零浮亏救火补仓');
  } else {
    score -= 40;
    reasons.push(`❌ ${input.rescueMsg}`);
  }

  if (input.hedgeTokens.length > 0) {
    score -= 45;
    reasons.push(`❌ 疑似持有现货套利(${input.hedgeTokens.join(',')})`);
  }

  if (input.takerPct >= 75) {
    score += 10;
    reasons.push(`✅ 高Taker(${input.takerPct}%)无挂单返利差`);
  } else if (input.takerPct < 55) {
    score -= 15;
    reasons.push(`⚠️ Maker过多(Taker仅${input.takerPct}%)`);
  }

  if (input.passQuarterPct >= 90) {
    score += 10;
    reasons.push(`✅ 分仓直通率极高(${input.passQuarterPct}%)`);
  } else if (input.passQuarterPct < 80) {
    score -= 15;
    reasons.push(`⚠️ 分仓直通率偏低(${input.passQuarterPct}%)`);
  }

  if (input.estMonthlyFeeRate <= 0.015) {
    score += 10;
    reasons.push(`✅ 极低换手费率(${(input.estMonthlyFeeRate * 100).toFixed(2)}%/月)`);
  } else if (input.estMonthlyFeeRate > 0.04) {
    score -= 10;
    reasons.push(`⚠️ 高换手费磨损(${(input.estMonthlyFeeRate * 100).toFixed(2)}%/月)`);
  }

  if (input.dd365 <= 20) {
    score += 5;
  } else if (input.dd365 > 35) {
    score -= 15;
    reasons.push(`⚠️ 年回撤偏大(${input.dd365}%)`);
  }

  if (!input.allowXyz && input.cryptoShare < 70) {
    score -= 25;
    reasons.push(`⚠️ 主做美股(纯加密仅${input.cryptoShare}%)，未开XYZ将漏单`);
  } else if (input.allowXyz && input.cryptoShare < 50) {
    reasons.push(`ℹ️ 含美股XYZ(${(100 - input.cryptoShare).toFixed(0)}%)，注意跳空与权重控制`);
  }

  if (input.lastTradeDays > 25) {
    score -= 10;
    reasons.push(`⚠️ 近${input.lastTradeDays.toFixed(0)}天未交易`);
  }

  score = Math.max(0, Math.min(100, score));
  if (score >= 80 && input.okLedger && input.hedgeTokens.length === 0) {
    return { score, verdict: '✅ 强烈建议跟单', checked: true, reasons };
  }
  if (score >= 60 && input.okLedger && input.hedgeTokens.length === 0) {
    return { score, verdict: '🟡 可选作组合/卫星仓', checked: true, reasons };
  }
  return { score, verdict: '❌ 不建议跟单', checked: false, reasons };
}

export function buildFillsCsvContent(fills30d: RawStudioFill[]): string {
  const header = ['时间(北京)', '币种', '方向', '价格', '数量', '名义额(USD)', '平仓盈亏', '手续费', 'Taker/Maker', 'Tid'];
  const lines = [header.join(',')];
  for (const x of fills30d) {
    const px = Number(x.px ?? 0);
    const sz = Number(x.sz ?? 0);
    const cols = [
      formatUtc8DateTime(Number(x.time ?? 0)),
      x.coin ?? '',
      x.dir ?? '',
      px,
      sz,
      (px * sz).toFixed(2),
      Number(x.closedPnl ?? 0),
      Number(x.fee ?? 0),
      x.crossed === true ? 'Taker' : 'Maker',
      x.tid ?? '',
    ].map((c) => {
      const s = String(c);
      return s.includes(',') || s.includes('"') ? `"${s.replace(/"/g, '""')}"` : s;
    });
    lines.push(cols.join(','));
  }
  return '\uFEFF' + lines.join('\n');
}

export function pearsonCorr(xs: number[], ys: number[]): number {
  const n = xs.length;
  if (n < 3 || ys.length !== n) return 0.0;
  const mx = xs.reduce((s, v) => s + v, 0) / n;
  const my = ys.reduce((s, v) => s + v, 0) / n;
  let num = 0;
  let sx = 0;
  let sy = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - mx;
    const dy = ys[i] - my;
    num += dx * dy;
    sx += dx * dx;
    sy += dy * dy;
  }
  const den = Math.sqrt(sx) * Math.sqrt(sy);
  return den > 0 ? num / den : 0.0;
}

export function computeCorrelationMatrix(pool: StudioLeaderAnalysis[]): Record<string, number> {
  const corrMatrix: Record<string, number> = {};
  for (let i = 0; i < pool.length; i++) {
    for (let j = i; j < pool.length; j++) {
      const a = pool[i];
      const b = pool[j];
      const aPct = a.monthly_pct ?? {};
      const bPct = b.monthly_pct ?? {};
      const common = Object.keys(aPct)
        .filter((k) => k in bPct)
        .sort();
      const val =
        i === j
          ? 1.0
          : common.length >= 4
            ? pearsonCorr(
                common.map((m) => aPct[m]),
                common.map((m) => bPct[m])
              )
            : 0.0;
      const rounded = Number(val.toFixed(2));
      corrMatrix[`${a.address}|${b.address}`] = rounded;
      corrMatrix[`${b.address}|${a.address}`] = rounded;
    }
  }
  return corrMatrix;
}

function combinations<T>(arr: T[], k: number): T[][] {
  const result: T[][] = [];
  function backtrack(start: number, cur: T[]) {
    if (cur.length === k) {
      result.push([...cur]);
      return;
    }
    for (let i = start; i <= arr.length - (k - cur.length); i++) {
      cur.push(arr[i]);
      backtrack(i + 1, cur);
      cur.pop();
    }
  }
  backtrack(0, []);
  return result;
}

function buildWeightTuples(k: number): number[][] {
  const out: number[][] = [];
  if (k === 1) {
    out.push([1.0]);
  } else if (k === 2) {
    for (let w1 = 25; w1 < 80; w1 += 5) {
      out.push([Number((w1 / 100).toFixed(2)), Number(((100 - w1) / 100).toFixed(2))]);
    }
  } else if (k === 3) {
    for (let w1 = 20; w1 < 65; w1 += 5) {
      for (let w2 = 20; w2 < 100 - w1 - 15; w2 += 5) {
        const w3 = 100 - w1 - w2;
        if (w3 >= 20) {
          out.push([
            Number((w1 / 100).toFixed(2)),
            Number((w2 / 100).toFixed(2)),
            Number((w3 / 100).toFixed(2)),
          ]);
        }
      }
    }
  } else if (k === 4) {
    for (let w1 = 20; w1 < 45; w1 += 5) {
      for (let w2 = 20; w2 < 100 - w1 - 35; w2 += 5) {
        for (let w3 = 20; w3 < 100 - w1 - w2 - 15; w3 += 5) {
          const w4 = 100 - w1 - w2 - w3;
          if (w4 >= 20) {
            out.push([
              Number((w1 / 100).toFixed(2)),
              Number((w2 / 100).toFixed(2)),
              Number((w3 / 100).toFixed(2)),
              Number((w4 / 100).toFixed(2)),
            ]);
          }
        }
      }
    }
  }
  return out;
}

export function optimizeStudioPortfolios(
  pool: StudioLeaderAnalysis[],
  capital: number
): { totalEvaluated: number; merged: StudioPortfolioItem[] } {
  const portfolios: StudioPortfolioItem[] = [];
  const maxK = Math.min(4, pool.length);

  for (let k = 1; k <= maxK; k++) {
    const weightTuples = buildWeightTuples(k);
    for (const subset of combinations(pool, k)) {
      // common months & days
      const commonYms = Object.keys(subset[0].monthly_pct ?? {})
        .filter((ym) => subset.every((L) => L.monthly_pct && ym in L.monthly_pct))
        .sort();

      const dayMaps = subset.map((L) => new Map(L.daily_curve.map((pt) => [pt.d, pt.ret])));
      const commonDays = [...dayMaps[0].keys()]
        .filter((d) => dayMaps.every((dm) => dm.has(d)))
        .sort();

      if (commonYms.length < 4 || commonDays.length < 30) continue;

      for (const ws of weightTuples) {
        let valid = true;
        const prs: number[] = [];

        for (let idx = 0; idx < subset.length; idx++) {
          const L = subset[idx];
          const w = ws[idx];
          const alloc = capital * w;
          if (k > 1 && alloc < 200.0) {
            valid = false;
            break;
          }
          const rAlloc = alloc / Math.max(L.real_equity, 1.0);
          let passVlm = 0;
          const batches = L.batches ?? {};
          for (const v of Object.values(batches)) {
            if (v * rAlloc >= 10.5) passVlm += v;
          }
          const pr = (passVlm / Math.max(L.target_vlm, 1.0)) * 100.0;
          if (pr < 82.0) {
            valid = false;
            break;
          }
          prs.push(Number(pr.toFixed(1)));
        }

        if (!valid) continue;

        // Monthly stats
        const mRets: number[] = [];
        let eqM = 1.0;
        let pkM = 1.0;
        let maxMDd = 0.0;
        for (const ym of commonYms) {
          let r = 0;
          for (let i = 0; i < subset.length; i++) {
            const L = subset[i];
            r += ws[i] * ((L.monthly_pct?.[ym] ?? 0) - L.est_monthly_fee_rate);
          }
          mRets.push(r);
          eqM *= Math.max(1.0 + r, 0.05);
          pkM = Math.max(pkM, eqM);
          maxMDd = Math.max(maxMDd, ((pkM - eqM) / pkM) * 100.0);
        }

        const winM = mRets.filter((r) => r > 0).length;
        const mWr = winM / mRets.length;
        const meanR = mRets.reduce((s, r) => s + r, 0) / mRets.length;
        const variance = mRets.reduce((s, r) => s + (r - meanR) ** 2, 0) / mRets.length;
        const stdR = Math.sqrt(variance) || 0.01;
        const sharpe = meanR / stdR;
        const annRet = (Math.pow(eqM, 12.0 / mRets.length) - 1.0) * 100.0;
        const feeUsd = subset.reduce(
          (s, L, i) => s + capital * ws[i] * L.est_monthly_fee_rate,
          0
        );

        // Daily equity curve starting from capital
        let simEq = capital;
        let pkD = capital;
        let maxDailyDd = 0.0;
        const dailySeries: { d: string; eq: number; dd: number }[] = [];

        for (const day of commonDays) {
          let dR = 0;
          for (let i = 0; i < subset.length; i++) {
            const L = subset[i];
            dR += ws[i] * ((dayMaps[i].get(day) ?? 0) - L.est_monthly_fee_rate / 30.0);
          }
          simEq *= Math.max(1.0 + dR, 0.05);
          pkD = Math.max(pkD, simEq);
          const ddD = ((simEq - pkD) / pkD) * 100.0;
          maxDailyDd = Math.min(maxDailyDd, ddD);
          dailySeries.push({
            d: day,
            eq: Number(simEq.toFixed(2)),
            dd: Number(ddD.toFixed(2)),
          });
        }

        const score = sharpe * 2.0 + mWr * 3.0 - maxMDd / 30.0 + 0.2 * (k - 1);
        const desc = subset
          .map((L, i) => `${L.address.slice(0, 6)}(${(ws[i] * 100).toFixed(0)}%)`)
          .join(' + ');

        portfolios.push({
          k,
          desc,
          addrs: subset.map((L) => L.address),
          weights: [...ws],
          pass_rates: prs,
          common_months: commonYms.length,
          win_months: winM,
          month_wr_pct: Number((mWr * 100).toFixed(1)),
          ann_ret: Number(annRet.toFixed(1)),
          max_m_dd: Number(maxMDd.toFixed(1)),
          max_d_dd: Number(Math.abs(maxDailyDd).toFixed(1)),
          worst_m: Number((Math.min(...mRets) * 100).toFixed(1)),
          end_equity: Number(simEq.toFixed(1)),
          sharpe: Number(sharpe.toFixed(2)),
          fee_usd: Number(feeUsd.toFixed(2)),
          score: Number(score.toFixed(3)),
          daily_series: dailySeries,
        });
      }
    }
  }

  portfolios.sort((a, b) => b.score - a.score);
  const topSmooth = portfolios.slice(0, 6);
  const topRet = [...portfolios]
    .filter((p) => p.max_m_dd <= 28.0)
    .sort((a, b) => b.ann_ret - a.ann_ret)
    .slice(0, 4);

  const merged: StudioPortfolioItem[] = [];
  const seenDesc = new Set<string>();
  for (const p of [...topSmooth, ...topRet]) {
    if (!seenDesc.has(p.desc)) {
      seenDesc.add(p.desc);
      merged.push(p);
    }
  }

  return { totalEvaluated: portfolios.length, merged };
}

export function buildPythonLeadersSnippet(
  portfolio: StudioPortfolioItem,
  leadersByAddr: Record<string, StudioLeaderAnalysis>,
  capital: number,
  allowXyz: boolean
): string {
  const maxW = Math.max(...portfolio.weights);
  const anchorIdx = portfolio.weights.indexOf(maxW);
  const anchor = portfolio.addrs[anchorIdx >= 0 ? anchorIdx : 0];

  let code = `FOLLOW_XYZ = ${allowXyz ? 'True' : 'False'}\nLEADERS = {\n`;
  portfolio.addrs.forEach((addr, i) => {
    const L = leadersByAddr[addr];
    const style = L?.style ?? '均衡';
    const eq = L ? L.real_equity.toFixed(1) : '50000.0';
    code += `    "${addr}": {\n`;
    code += `        "name": "${addr.slice(2, 6)}_${style}",\n`;
    code += `        "tri_weight": ${portfolio.weights[i]},\n`;
    code += `        "dual_weight": ${portfolio.weights[i]},\n`;
    code += `        "init_equity": ${eq}\n`;
    code += `    },\n`;
  });
  code += `}\nANCHOR_ADDR = "${anchor}"\n`;
  code += `ENTER_MULTI_EQUITY = ${Math.round(capital * 0.55)}.0\n`;
  code += `EXIT_MULTI_EQUITY  = ${Math.round(capital * 0.45)}.0`;
  return code;
}

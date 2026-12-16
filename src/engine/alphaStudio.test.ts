import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PRESET_5,
  analyzeFills30dFeatures,
  auditMicroFillsForStep1,
  buildDailyTwrAndMonthly,
  buildFillsCsvContent,
  buildFiveTracksPool,
  buildPythonLeadersSnippet,
  checkRescueDeposits,
  computeCorrelationMatrix,
  computeStudioScoreAndVerdict,
  filterStage1Leaderboard,
  optimizeStudioPortfolios,
  pearsonCorr,
  type RawLedgerEvent,
  type RawStudioFill,
} from './alphaStudio';
import type { StudioLeaderAnalysis } from '../types/console';

test('filterStage1Leaderboard and buildFiveTracksPool rank and merge tracks accurately', () => {
  const rows = [
    {
      ethAddress: PRESET_5[0],
      accountValue: 200_000,
      windowPerformances: [
        ['week', { pnl: 5000, roi: 0.03, vlm: 100_000 }],
        ['month', { pnl: 20_000, roi: 0.12, vlm: 800_000 }],
        ['allTime', { pnl: 150_000, roi: 1.8, vlm: 5_000_000 }],
      ] as [string, { pnl: number; roi: number; vlm: number }][],
    },
    {
      // Filtered out: accountValue too small
      ethAddress: '0x1111111111111111111111111111111111111111',
      accountValue: 10_000,
      windowPerformances: [
        ['week', { pnl: 1000, roi: 0.1, vlm: 20_000 }],
        ['month', { pnl: 3000, roi: 0.3, vlm: 50_000 }],
        ['allTime', { pnl: 50_000, roi: 2.0, vlm: 200_000 }],
      ] as [string, { pnl: number; roi: number; vlm: number }][],
    },
  ];
  const stage1 = filterStage1Leaderboard(rows);
  assert.equal(stage1.length, 1);
  assert.equal(stage1[0].address, PRESET_5[0]);

  const { tracksInfo, pool } = buildFiveTracksPool(stage1, 40);
  assert.equal(tracksInfo['A_总利润榜'], 1);
  assert.equal(pool.length, 1);
  assert.ok(pool[0].tracks.length >= 4);
});

test('buildDailyTwrAndMonthly computes daily TWR curve and monthly returns eliminating cashflow distortion', () => {
  const startMs = Date.UTC(2025, 0, 1);
  const pnlHist: [number, number][] = [];
  const avHist: [number, number][] = [];
  let cumPnl = 0;
  let av = 100_000;
  for (let d = 0; d < 200; d++) {
    const ts = startMs + d * 86_400_000;
    const dp = d % 5 === 0 ? -500 : 1200;
    cumPnl += dp;
    // Simulate a large deposit at day 100 that jumps av without jumping pnl
    if (d === 100) av += 100_000;
    av += dp;
    pnlHist.push([ts, cumPnl]);
    avHist.push([ts, av]);
  }
  const res = buildDailyTwrAndMonthly({ allTime: { pnlHistory: pnlHist, accountValueHistory: avHist } }, 50_000);
  assert.ok(res);
  assert.equal(res.age_days, 199);
  assert.ok(res.daily_curve.length === 200);
  assert.ok(res.twr_roi_365 > 50);
  assert.ok(res.win_months >= 5);
});

test('checkRescueDeposits detects liquidations and panic rescue deposits', () => {
  const startMs = Date.UTC(2025, 5, 1);
  const pnlPts: [number, number][] = [
    [startMs, 0],
    [startMs + 20 * 86_400_000, 10_000],
    [startMs + 27 * 86_400_000, -15_000], // dropped 25k over 7d (>15% of 100k)
  ];
  const avMap = new Map<number, number>([
    [startMs + 27 * 86_400_000, 100_000],
  ]);

  const cleanLedger: RawLedgerEvent[] = [
    { time: startMs, delta: { type: 'deposit', usdc: 100_000 } },
  ];
  assert.equal(
    checkRescueDeposits(PRESET_5[0], cleanLedger, pnlPts, avMap, startMs).ok,
    true
  );

  const liqLedger: RawLedgerEvent[] = [
    { time: startMs + 5 * 86_400_000, delta: { type: 'liquidation' } },
  ];
  assert.equal(
    checkRescueDeposits(PRESET_5[0], liqLedger, pnlPts, avMap, startMs).ok,
    false
  );

  const rescueLedger: RawLedgerEvent[] = [
    { time: startMs + 27 * 86_400_000 + 1000, delta: { type: 'deposit', usdc: 20_000 } },
  ];
  const rescueRes = checkRescueDeposits(PRESET_5[0], rescueLedger, pnlPts, avMap, startMs);
  assert.equal(rescueRes.ok, false);
  assert.match(rescueRes.reason, /浮亏>15%/);
});

test('auditMicroFillsForStep1, analyzeFills30dFeatures, and computeStudioScoreAndVerdict work coherently', () => {
  const baseMs = Date.UTC(2025, 10, 1);
  const fills: RawStudioFill[] = [];
  // Create 20 clean round-trips (40 fills), 12h hold each, 85% win rate, high taker
  for (let i = 0; i < 20; i++) {
    const tOpen = baseMs + i * 24 * 3_600_000;
    const tClose = tOpen + 12 * 3_600_000;
    const isWin = i % 5 !== 0;
    fills.push({
      coin: 'BTC',
      px: 80_000,
      sz: 0.25,
      side: 'B',
      dir: 'Open Long',
      time: tOpen,
      closedPnl: 0,
      fee: 8,
      crossed: true,
      startPosition: 0,
      tid: i * 2 + 1,
    });
    fills.push({
      coin: 'BTC',
      px: 80_000,
      sz: 0.25,
      side: 'A',
      dir: 'Close Long',
      time: tClose,
      closedPnl: isWin ? 500 : -200,
      fee: 8,
      crossed: true,
      startPosition: 0.25,
      tid: i * 2 + 2,
    });
  }

  const audit = auditMicroFillsForStep1(fills, true);
  assert.equal(audit.ok, true);

  const feat = analyzeFills30dFeatures(fills, 100_000, 2000, true, baseMs + 21 * 86_400_000);
  assert.equal(feat.fills_30d_cnt, 40);
  assert.equal(feat.taker_pct, 100);
  assert.equal(feat.med_hold, 12);
  assert.equal(feat.pass_quarter_pct, 100);
  assert.equal(feat.style, '偏多');

  const scoreGood = computeStudioScoreAndVerdict({
    ageDays: 400,
    okLedger: true,
    rescueMsg: '零救命补仓',
    hedgeTokens: [],
    takerPct: feat.taker_pct,
    passQuarterPct: feat.pass_quarter_pct,
    estMonthlyFeeRate: feat.est_monthly_fee_rate,
    dd365: 12,
    cryptoShare: feat.crypto_share,
    allowXyz: true,
    lastTradeDays: 1,
  });
  assert.ok(scoreGood.score >= 80);
  assert.equal(scoreGood.checked, true);
  assert.match(scoreGood.verdict, /强烈建议跟单/);

  const csv = buildFillsCsvContent(fills);
  assert.match(csv, /时间\(北京\),币种/);
  assert.match(csv, /BTC/);
});

test('pearsonCorr, computeCorrelationMatrix, and optimizeStudioPortfolios find optimal portfolio', () => {
  assert.ok(Math.abs(pearsonCorr([1, 2, 3, 4], [2, 4, 6, 8]) - 1) < 1e-6);
  assert.ok(Math.abs(pearsonCorr([1, 2, 3, 4], [-2, -4, -6, -8]) + 1) < 1e-6);

  const days = Array.from({ length: 45 }, (_, i) => {
    const d = new Date(Date.UTC(2025, 9, 1 + i)).toISOString().slice(0, 10);
    return d;
  });

  const makeLeader = (idx: number, signPattern: number): StudioLeaderAnalysis => ({
    address: PRESET_5[idx],
    tracks: ['预设'],
    real_equity: 80_000,
    age_days: 400,
    pnl_365: 80_000,
    dd_365: 10,
    twr_dd_365: 8,
    twr_roi_365: 90,
    win_months: '5/6',
    dep_usd: 50_000,
    wdr_usd: 10_000,
    eff_lev: 1.5,
    fills_30d_cnt: 40,
    waves_30d: 15,
    vlm_30d: 300_000,
    pnl_30d: 8_000,
    crypto_share: 100,
    taker_pct: 90,
    med_hold: 16,
    wr_30d: 75,
    pf_30d: 2.5,
    style: '多空均衡',
    pass_quarter_pct: 99,
    est_monthly_fee_rate: 0.005,
    live_pos: 'BTC(多 $20,000)',
    score: 90,
    verdict: '✅ 强烈建议跟单',
    checked: true,
    reasons: [],
    has_csv: true,
    monthly_usd: { '2025-05': 4000, '2025-06': 5000, '2025-07': 3000, '2025-08': 6000, '2025-09': 4500 },
    monthly_pct: {
      '2025-05': 0.06 + signPattern * 0.01,
      '2025-06': 0.08 - signPattern * 0.02,
      '2025-07': 0.05 + signPattern * 0.015,
      '2025-08': 0.09 - signPattern * 0.01,
      '2025-09': 0.07 + signPattern * 0.02,
    },
    daily_curve: days.map((d, di) => ({
      d,
      nav: 1 + di * 0.01,
      ret: di % 2 === 0 ? 0.012 + signPattern * 0.004 : 0.004 - signPattern * 0.003,
      dd: -2,
      pnl: di * 500,
    })),
    batches: { 'BTC|B|1': 200_000, 'ETH|A|2': 200_000 },
    target_vlm: 400_000,
    coin_breakdown: [],
    recent_30_logs: [],
  });

  const pool = [makeLeader(0, 1), makeLeader(1, -1)];
  const corr = computeCorrelationMatrix(pool);
  assert.equal(corr[`${pool[0].address}|${pool[0].address}`], 1);
  assert.ok(corr[`${pool[0].address}|${pool[1].address}`] < 0);

  const { totalEvaluated, merged } = optimizeStudioPortfolios(pool, 2000);
  assert.ok(totalEvaluated > 0);
  assert.ok(merged.length > 0);
  assert.ok(merged[0].end_equity > 2000);
  assert.equal(merged[0].daily_series.length, 45);

  const snippet = buildPythonLeadersSnippet(
    merged[0],
    { [pool[0].address]: pool[0], [pool[1].address]: pool[1] },
    2000,
    true
  );
  assert.match(snippet, /FOLLOW_XYZ = True/);
  assert.match(snippet, /ENTER_MULTI_EQUITY = 1100\.0/);
});

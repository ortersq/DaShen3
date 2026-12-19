import test from 'node:test';
import assert from 'node:assert/strict';
import { A_ADDR, B_ADDR, C_ADDR, E_ADDR } from './copyLogic';
import {
  alignLeaderCurves,
  asOfValueAt,
  buildRawNavSeries,
  computeLeader1yStats,
  parseLedgerCashflows,
  simulateCopyPortfolioCurve,
} from './performanceCurve';

const DAY_MS = 24 * 3600 * 1000;

test('asOfValueAt uses the last known observation and never interpolates future values', () => {
  const series = [
    { t: 1000, val: 1.0 },
    { t: 2000, val: 2.0 },
    { t: 3000, val: 1.5 },
  ];
  assert.equal(asOfValueAt(series, 500), 1.0);
  assert.equal(asOfValueAt(series, 1000), 1.0);
  assert.equal(asOfValueAt(series, 1500), 1.0);
  assert.equal(asOfValueAt(series, 2000), 2.0);
  assert.equal(asOfValueAt(series, 2999), 2.0);
  assert.equal(asOfValueAt(series, 3000), 1.5);
  assert.equal(asOfValueAt(series, 5000), 1.5);
  assert.equal(asOfValueAt([], 1000), 0);
});

test('buildRawNavSeries uses Modified Dietz TWR and fixes empty-wallet post-loss withdrawals', () => {
  const t0 = Date.UTC(2026, 0, 1);
  const avHistory: [number, string][] = [
    [t0, '500000'],
    [t0 + 10 * DAY_MS, '50'], // withdrew ~$449,950 AFTER -$50k trading loss
    [t0 + 20 * DAY_MS, '450050'], // deposited $450k back, 0 pnl
    [t0 + 30 * DAY_MS, '495055'], // +10% real profit
  ];
  const pnlHistory: [number, string][] = [
    [t0, '1000000'],
    [t0 + 10 * DAY_MS, '950000'], // -50k pnl
    [t0 + 20 * DAY_MS, '950000'], // 0 pnl
    [t0 + 30 * DAY_MS, '995005'], // +45005 pnl (+10% on ~450050)
  ];

  const series = buildRawNavSeries(avHistory, pnlHistory);
  assert.equal(series.length, 4);
  assert.equal(series[0].nav, 1.0);
  // Empty-out withdrawal guard: loss of -50k on 500k active equity => -10%, nav ≈ 0.90 (not inflated to -18.2%)
  assert.ok(Math.abs(series[1].nav - 0.9) < 0.01);
  // Step 2: 0 pnl -> nav stays stable despite av jumping from 50 to 450,050
  assert.equal(series[2].nav, series[1].nav);
  // Step 3: +10%
  assert.ok(Math.abs(series[3].nav / series[2].nav - 1.1) < 1e-4);
});

test('botNav with initEquity/1.5 floor prevents residual low-balance phantom crashes', () => {
  const startMs = Date.UTC(2026, 8, 1);
  const endMs = startMs + 30 * DAY_MS;

  // Simulate B_7f1e scenario: withdrew $80k down to $5k, then lost only -$4k
  const stats = computeLeader1yStats({
    address: B_ADDR,
    name: 'B',
    avHistory: [
      [startMs, '85000'],
      [startMs + 10 * DAY_MS, '5000'], // withdrew 80k
      [startMs + 20 * DAY_MS, '1000'], // tiny -$4k trading loss
      [endMs, '300000'], // deposited + made profit
    ],
    pnlHistory: [
      [startMs, '250000'],
      [startMs + 10 * DAY_MS, '250000'],
      [startMs + 20 * DAY_MS, '246000'], // -$4k pnl
      [endMs, '446000'], // +$200k pnl
    ],
    startMs,
    endMs,
    floorEquityUsd: 550_000,
    ledgerCashflows: parseLedgerCashflows(
      [
        { time: startMs + 9 * DAY_MS, delta: { type: 'send', token: 'USDC', user: B_ADDR, destination: '0x0', amount: '80000' } },
        { time: startMs + 22 * DAY_MS, delta: { type: 'deposit', usdc: '99000' } },
      ],
      B_ADDR
    ),
  });

  // Raw TWR shows an ~80% crash on $5k shell, while Bot-Mapped floor caps loss at <2%
  assert.ok(stats.maxDrawdownPct > 50);
  assert.ok(stats.botMaxDrawdownPct < 2.0);
  assert.equal(stats.totalPeriods, 3);
  assert.equal(stats.winRatePct, Number(((2 / 3) * 100).toFixed(1)));
});

test('alignLeaderCurves supports bot and raw modes without deposit inflation', () => {
  const startMs = Date.UTC(2026, 0, 1);
  const endMs = startMs + 30 * DAY_MS;

  const leaderA = computeLeader1yStats({
    address: A_ADDR,
    name: 'A',
    avHistory: [
      [startMs, '500000'],
      [startMs + 10 * DAY_MS, '50'],
      [startMs + 20 * DAY_MS, '450000'],
      [endMs, '495000'],
    ],
    pnlHistory: [
      [startMs, '100000'],
      [startMs + 10 * DAY_MS, '100000'],
      [startMs + 20 * DAY_MS, '100000'],
      [endMs, '145000'],
    ],
    startMs,
    endMs,
    floorEquityUsd: 462000,
  });

  // Assert 100% win rate when all 3 steps >= 0
  assert.equal(leaderA.totalPeriods, 3);
  assert.equal(leaderA.winRatePct, 100);

  const makeFlatOrGain = (addr: string, name: string, mult: number) =>
    computeLeader1yStats({
      address: addr,
      name,
      avHistory: [
        [startMs, '100000'],
        [endMs, String(100000 * mult)],
      ],
      pnlHistory: [
        [startMs, '0'],
        [endMs, String(100000 * (mult - 1))],
      ],
      startMs,
      endMs,
      floorEquityUsd: 100000,
    });

  const stats = [
    leaderA,
    makeFlatOrGain(B_ADDR, 'B', 1.2),
    makeFlatOrGain(C_ADDR, 'C', 1.2),
    makeFlatOrGain(E_ADDR, 'E', 1.5),
  ];

  const timelineBot = alignLeaderCurves(stats, startMs, endMs, 'bot');
  assert.ok(timelineBot.length >= 2);
  const lastRow = timelineBot[timelineBot.length - 1];
  assert.ok(Math.abs(lastRow.returnPctByLeader[A_ADDR] - 10) < 0.5);

  const sim = simulateCopyPortfolioCurve(timelineBot, {
    initialCapitalUsd: 2000,
    mode: 'fleet_4core',
    rebalanceMode: 'dynamic_rebalance',
    applyFeeDrag: false,
  });
  assert.ok(sim.finalEquityUsd > 2400 && sim.finalEquityUsd < 2600);
});

test('simulateCopyPortfolioCurve supports auto_hysteresis tier upgrades and milestone dates', () => {
  const startMs = Date.UTC(2026, 0, 1);
  const midMs = startMs + 15 * DAY_MS;
  const endMs = startMs + 30 * DAY_MS;

  const timeline = [
    {
      t: startMs,
      date: '2026-01-01',
      navByLeader: { [A_ADDR]: 1.0, [B_ADDR]: 1.0, [C_ADDR]: 1.0, [E_ADDR]: 1.0 },
      returnPctByLeader: { [A_ADDR]: 0, [B_ADDR]: 0, [C_ADDR]: 0, [E_ADDR]: 0 },
    },
    {
      t: midMs,
      date: '2026-01-16',
      navByLeader: { [A_ADDR]: 1.5, [B_ADDR]: 1.2, [C_ADDR]: 1.1, [E_ADDR]: 1.0 },
      returnPctByLeader: { [A_ADDR]: 50, [B_ADDR]: 20, [C_ADDR]: 10, [E_ADDR]: 0 },
    },
    {
      t: endMs,
      date: '2026-01-31',
      navByLeader: { [A_ADDR]: 1.5, [B_ADDR]: 3.0, [C_ADDR]: 3.0, [E_ADDR]: 4.0 },
      returnPctByLeader: { [A_ADDR]: 50, [B_ADDR]: 200, [C_ADDR]: 200, [E_ADDR]: 300 },
    },
  ];

  const sim = simulateCopyPortfolioCurve(timeline, {
    initialCapitalUsd: 400,
    mode: 'auto_hysteresis',
    rebalanceMode: 'independent_buckets',
    applyFeeDrag: false,
  });

  assert.equal(sim.points[0].tier, 1);
  assert.equal(sim.points[0].weights[A_ADDR], 1.0);
  assert.equal(sim.points[1].portfolioEquityUsd, 600);
  assert.equal(sim.points[2].tier, 2);
  assert.equal(sim.points[2].weights[E_ADDR], 0);
  assert.equal(sim.reached2200Date, null);
  assert.equal(sim.reached3000Date, null);

  const sim2000 = simulateCopyPortfolioCurve(timeline, {
    initialCapitalUsd: 2000,
    mode: 'fleet_4core',
    rebalanceMode: 'dynamic_rebalance',
    applyFeeDrag: false,
  });
  assert.equal(sim2000.reached2200Date, '2026-01-16');
  assert.equal(sim2000.reached3000Date, '2026-01-31');
  assert.equal(sim2000.reached4000Date, '2026-01-31');
});

test('mergePortfolioAllTimeWithMonth stitches high-res month seamlessly onto cumulative allTime PnL', async () => {
  const { mergePortfolioAllTimeWithMonth } = await import('./performanceCurve');
  const t0 = Date.UTC(2026, 0, 1);
  const m0 = t0 + 30 * DAY_MS;
  const end = m0 + 10 * DAY_MS;

  const allAv: [number, string][] = [
    [t0, '100000'],
    [m0, '150000'],
    [end, '175000'],
  ];
  const allPnl: [number, string][] = [
    [t0, '20000'],
    [m0, '70000'],
    [end, '95000'],
  ];
  const monthAv: [number, string][] = [
    [m0, '150000'],
    [m0 + 5 * DAY_MS, '162000'],
    [end, '175000'],
  ];
  const monthPnl: [number, string][] = [
    [m0, '0'],
    [m0 + 5 * DAY_MS, '12000'],
    [end, '25000'],
  ];

  const merged = mergePortfolioAllTimeWithMonth(allAv, allPnl, monthAv, monthPnl);
  assert.equal(merged.avHistory.length, 4);
  assert.equal(Number(merged.pnlHistory[0][1]), 20000);
  assert.equal(Number(merged.pnlHistory[1][1]), 70000);
  assert.equal(Number(merged.pnlHistory[2][1]), 82000);
  assert.equal(Number(merged.pnlHistory[3][1]), 95000);
});

test('extractDetailedLedgerEvents, monthlyStats, and clusterLedgerEventsForChart track inflows/outflows cleanly', async () => {
  const { extractDetailedLedgerEvents, clusterLedgerEventsForChart } = await import(
    './performanceCurve'
  );
  const startMs = Date.UTC(2026, 8, 1);
  const endMs = startMs + 60 * DAY_MS;

  const rawLedger = [
    { time: startMs + 2 * DAY_MS, delta: { type: 'deposit', usdc: '50000' } },
    { time: startMs + 3 * DAY_MS, delta: { type: 'send', token: 'USDC', user: '0xabc', destination: B_ADDR, amount: '20000' } },
    { time: startMs + 25 * DAY_MS, delta: { type: 'withdraw', usdc: '35000' } },
    { time: startMs + 26 * DAY_MS, delta: { type: 'deposit', usdc: '5' } }, // ignored dust < $10
  ];

  const detailed = extractDetailedLedgerEvents(rawLedger, B_ADDR, startMs, endMs);
  assert.equal(detailed.length, 3);
  assert.equal(detailed[0].direction, 'in');
  assert.equal(detailed[0].label, '链上充值');
  assert.equal(detailed[1].label, '钱包转入');
  assert.equal(detailed[2].direction, 'out');
  assert.equal(detailed[2].amountUsd, 35000);

  const clusters = clusterLedgerEventsForChart(detailed, startMs, endMs);
  assert.equal(clusters.length, 2);
  assert.equal(clusters[0].totalInUsd, 70000);
  assert.equal(clusters[0].events.length, 2);
  assert.equal(clusters[1].totalOutUsd, 35000);

  // Opposite direction transfers on consecutive days must NOT cancel each other out
  const backToBack = extractDetailedLedgerEvents(
    [
      { time: startMs + 10 * DAY_MS, delta: { type: 'withdraw', usdc: '446000' } },
      { time: startMs + 12 * DAY_MS, delta: { type: 'deposit', usdc: '425000' } },
    ],
    B_ADDR,
    startMs,
    endMs
  );
  const splitClusters = clusterLedgerEventsForChart(backToBack, startMs, endMs);
  assert.equal(splitClusters.length, 2);
  assert.equal(splitClusters[0].direction, 'out');
  assert.equal(splitClusters[1].direction, 'in');

  const stats = computeLeader1yStats({
    address: B_ADDR,
    name: 'B',
    avHistory: [
      [startMs, '100000'],
      [startMs + 20 * DAY_MS, '180000'],
      [endMs, '165000'],
    ],
    pnlHistory: [
      [startMs, '10000'],
      [startMs + 20 * DAY_MS, '20000'],
      [endMs, '40000'],
    ],
    startMs,
    endMs,
    ledgerEvents: detailed,
    floorEquityUsd: 100000,
  });

  assert.equal(stats.totalInflow1yUsd, 70000);
  assert.equal(stats.totalOutflow1yUsd, 35000);
  assert.equal(stats.netFlow1yUsd, 35000);
  assert.ok(stats.monthlyStats.length >= 2);
});

test('all-time genesis mode captures spotTransfer and Day-0 pre-snapshot deposits while rebasing joint alignment cleanly', async () => {
  const { extractDetailedLedgerEvents } = await import('./performanceCurve');
  const firstPointMs = Date.UTC(2025, 10, 6);
  const preGenesisDepositMs = firstPointMs - 4 * DAY_MS;
  const endMs = firstPointMs + 60 * DAY_MS;

  const rawLedger = [
    { time: preGenesisDepositMs, delta: { type: 'deposit', usdc: '50000' } },
    {
      time: firstPointMs + 10 * DAY_MS,
      delta: {
        type: 'spotTransfer',
        token: 'HYPE',
        user: '0xouter',
        destination: A_ADDR,
        usdcValue: '79000',
      },
    },
    {
      time: firstPointMs + 20 * DAY_MS,
      delta: {
        type: 'spotTransfer',
        token: 'HYPE',
        user: A_ADDR,
        destination: '0xouter',
        usdcValue: '19000',
      },
    },
  ];

  const ledgerEvents = extractDetailedLedgerEvents(rawLedger, A_ADDR, 0, endMs);
  assert.equal(ledgerEvents.length, 3);
  assert.equal(ledgerEvents[1].label, '现货转入(HYPE)');
  assert.equal(ledgerEvents[2].label, '现货转出(HYPE)');
  assert.equal(ledgerEvents[2].direction, 'out');

  const ledgerCashflows = parseLedgerCashflows(rawLedger, A_ADDR);
  assert.equal(ledgerCashflows.length, 3);
  assert.equal(ledgerCashflows[1].amt, 79000);
  assert.equal(ledgerCashflows[2].amt, -19000);

  // Leader A starts earlier than jointStartMs, while Leader B starts on jointStartMs
  const earlierMs = firstPointMs - 100 * DAY_MS;
  const statsA = computeLeader1yStats({
    address: A_ADDR,
    name: 'A',
    avHistory: [
      [earlierMs, '100000'],
      [firstPointMs, '200000'],
      [endMs, '300000'],
    ],
    pnlHistory: [
      [earlierMs, '0'],
      [firstPointMs, '100000'],
      [endMs, '200000'],
    ],
    startMs: 0,
    endMs,
    ledgerEvents,
    ledgerCashflows,
    floorEquityUsd: 100000,
  });

  // Pre-snapshot deposit (4 days before firstPointMs) is preserved when startMs=0
  assert.equal(statsA.ledgerEvents.length, 3);
  assert.equal(statsA.totalInflow1yUsd, 129000);
  assert.equal(statsA.totalOutflow1yUsd, 19000);

  const statsB = computeLeader1yStats({
    address: B_ADDR,
    name: 'B',
    avHistory: [
      [firstPointMs, '100000'],
      [endMs, '150000'],
    ],
    pnlHistory: [
      [firstPointMs, '0'],
      [endMs, '50000'],
    ],
    startMs: 0,
    endMs,
    floorEquityUsd: 100000,
  });

  // Rebased joint alignment starting at firstPointMs must anchor all leaders cleanly to nav=1.0 / 0%
  const aligned = alignLeaderCurves([statsA, statsB], firstPointMs, endMs, 'bot');
  assert.ok(aligned.length >= 2);
  assert.equal(aligned[0].navByLeader[A_ADDR], 1);
  assert.equal(aligned[0].returnPctByLeader[A_ADDR], 0);
  assert.equal(aligned[0].navByLeader[B_ADDR], 1);
  assert.equal(aligned[0].returnPctByLeader[B_ADDR], 0);
  assert.ok(aligned[aligned.length - 1].returnPctByLeader[A_ADDR] > 0);
  assert.ok(Math.abs(aligned[aligned.length - 1].returnPctByLeader[B_ADDR] - 50) < 0.5);
});

test('simulateCopyPortfolioCurve supports arbitrary custom wallet addresses outside LEADERS', () => {
  const custom1 = '0x1111111111111111111111111111111111111111';
  const custom2 = '0x2222222222222222222222222222222222222222';
  const startMs = Date.UTC(2026, 5, 1);
  const endMs = startMs + 30 * DAY_MS;

  const s1 = computeLeader1yStats({
    address: custom1,
    name: 'Custom Alpha',
    avHistory: [
      [startMs, '100000'],
      [endMs, '140000'], // +40%
    ],
    pnlHistory: [
      [startMs, '0'],
      [endMs, '40000'],
    ],
    startMs: 0,
    endMs,
  });

  const s2 = computeLeader1yStats({
    address: custom2,
    name: 'Custom Beta',
    avHistory: [
      [startMs, '100000'],
      [endMs, '120000'], // +20%
    ],
    pnlHistory: [
      [startMs, '0'],
      [endMs, '20000'],
    ],
    startMs: 0,
    endMs,
  });

  const timeline = alignLeaderCurves([s1, s2], startMs, endMs, 'bot');
  const simDyn = simulateCopyPortfolioCurve(timeline, {
    initialCapitalUsd: 1000,
    mode: 'custom',
    customWeights: { [custom1]: 50, [custom2]: 50 },
    rebalanceMode: 'dynamic_rebalance',
    applyFeeDrag: false,
  });

  assert.equal(simDyn.points[0].weights[custom1], 0.5);
  assert.equal(simDyn.points[0].weights[custom2], 0.5);
  assert.ok(Math.abs(simDyn.totalReturnPct - 30) < 0.5);
  assert.ok(Math.abs(simDyn.finalEquityUsd - 1300) < 5);

  const simIndep = simulateCopyPortfolioCurve(timeline, {
    initialCapitalUsd: 1000,
    mode: 'custom',
    customWeights: { [custom1]: 75, [custom2]: 25 },
    rebalanceMode: 'independent_buckets',
    applyFeeDrag: false,
  });
  assert.ok(Math.abs(simIndep.totalReturnPct - 35) < 0.5);
  assert.ok(Math.abs(simIndep.finalEquityUsd - 1350) < 5);
});

test('computeRecentWindowShare separates early cumulative profit vs last 6 months concentration', async () => {
  const { computeRecentWindowShare } = await import('./performanceCurve');
  const makeMonths = (vals: number[]) =>
    vals.map((pnlUsd, i) => {
      const yr = 2025 + Math.floor(i / 12);
      const mo = String((i % 12) + 1).padStart(2, '0');
      return {
        month: `${yr}-${mo}`,
        label: `${String(yr).slice(2)}/${mo}`,
        pnlUsd,
        flowUsd: 0,
        inflowUsd: 0,
        outflowUsd: 0,
        endAvUsd: 100000,
        pointCount: 2,
      };
    });

  // Steady long-term earner: 100k each in first 6 mos, 10k each in last 6 mos
  const steady = computeRecentWindowShare(
    makeMonths([10000, 10000, 10000, 10000, 10000, 10000, 2000, 2000, 2000, 2000, 2000, 2000]),
    6
  );
  assert.equal(steady.totalMonthsCount, 12);
  assert.equal(steady.priorNetPnlUsd, 60000);
  assert.equal(steady.recentNetPnlUsd, 12000);
  assert.equal(steady.recentSharePct, Number(((12000 / 72000) * 100).toFixed(1)));

  // Late-stage spike: flat early, almost everything in last 6 mos
  const spike = computeRecentWindowShare(
    makeMonths([500, -500, 0, 500, -500, 1000, 10000, 15000, 20000, 25000, 15000, 14000]),
    6
  );
  assert.equal(spike.priorNetPnlUsd, 1000);
  assert.equal(spike.recentNetPnlUsd, 99000);
  assert.equal(spike.recentSharePct, 99);
});

test('simulateCopyPortfolioCurve supports configured and equal modes for dynamic custom leaders', () => {
  const l1 = '0xaaaa000000000000000000000000000000000001';
  const l2 = '0xbbbb000000000000000000000000000000000002';
  const startMs = Date.UTC(2026, 5, 1);
  const endMs = startMs + 30 * DAY_MS;

  const s1 = computeLeader1yStats({
    address: l1,
    name: 'Alias One',
    avHistory: [
      [startMs, '100000'],
      [endMs, '160000'],
    ],
    pnlHistory: [
      [startMs, '0'],
      [endMs, '60000'],
    ],
    startMs: 0,
    endMs,
  });

  const s2 = computeLeader1yStats({
    address: l2,
    name: 'Alias Two',
    avHistory: [
      [startMs, '100000'],
      [endMs, '120000'],
    ],
    pnlHistory: [
      [startMs, '0'],
      [endMs, '20000'],
    ],
    startMs: 0,
    endMs,
  });

  const timeline = alignLeaderCurves([s1, s2], startMs, endMs, 'bot');

  const simConfigured = simulateCopyPortfolioCurve(timeline, {
    initialCapitalUsd: 1000,
    mode: 'configured',
    customWeights: { [l1]: 75, [l2]: 25 },
    rebalanceMode: 'dynamic_rebalance',
    applyFeeDrag: false,
  });
  assert.ok(Math.abs(simConfigured.totalReturnPct - 50) < 0.5);

  const simEqual = simulateCopyPortfolioCurve(timeline, {
    initialCapitalUsd: 1000,
    mode: 'equal',
    rebalanceMode: 'dynamic_rebalance',
    applyFeeDrag: false,
  });
  assert.ok(Math.abs(simEqual.totalReturnPct - 40) < 0.5);
});




import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildDailyDiagnosticConclusion,
  computeLeaderCycleStat,
  computePortfolioCycleStat,
  formatDailyReportText,
  isMorning9Am,
  type DailyReportData,
} from './dailyReport';

test('isMorning9Am identifies 9:00 AM correctly across time zones', () => {
  const d9 = new Date('2026-12-18T01:15:00Z'); // 09:15 UTC+8
  const res9 = isMorning9Am(d9, 'Asia/Shanghai');
  assert.equal(res9.is9Am, true);
  assert.equal(res9.hour, 9);
  assert.equal(res9.datePart, '2026-12-18');

  const d8 = new Date('2026-12-18T00:50:00Z'); // 08:50 UTC+8
  const res8 = isMorning9Am(d8, 'Asia/Shanghai');
  assert.equal(res8.is9Am, false);
  assert.equal(res8.hour, 8);

  const d10 = new Date('2026-12-18T02:00:00Z'); // 10:00 UTC+8
  const res10 = isMorning9Am(d10, 'Asia/Shanghai');
  assert.equal(res10.is9Am, false);
  assert.equal(res10.hour, 10);
});

test('computeLeaderCycleStat & computePortfolioCycleStat cluster split fills and ignore closes', () => {
  const base = Date.UTC(2026, 11, 1, 0, 0, 0);
  const hour = 3600_000;
  const leaderAFills = [
    // Batch 1 at t=0 (two split fills 30s apart)
    { time: base, dir: 'Open Long', side: 'B' as const, startPosition: 0 },
    { time: base + 30_000, dir: 'Open Long', side: 'B' as const, startPosition: 1 },
    // Close at t=5h (should NOT count as open)
    { time: base + 5 * hour, dir: 'Close Long', side: 'A' as const, startPosition: 2 },
    // Batch 2 at t=24h
    { time: base + 24 * hour, dir: 'Open Short', side: 'A' as const, startPosition: 0 },
    // Batch 3 at t=72h (+48h after batch 2)
    { time: base + 72 * hour, dir: 'Open Long', side: 'B' as const, startPosition: 0 },
  ];
  const now = base + 120 * hour; // 48h after last open, 48h after last fill

  const statA = computeLeaderCycleStat('0xA', 'LeaderA', leaderAFills, now);
  assert.equal(statA.totalFills, 5);
  assert.equal(statA.openClustersCount, 3);
  assert.equal(statA.avgIntervalHours, 36); // (24 + 48) / 2
  assert.equal(statA.medIntervalHours, 36);
  assert.equal(statA.maxIntervalHours, 48);
  assert.equal(statA.hoursSinceLastOpen, 48);
  assert.equal(statA.daysSinceLastOpen, 2);

  const leaderBFills = [
    { time: base + 12 * hour, dir: 'Open Long', side: 'B' as const, startPosition: 0 },
  ];
  const portStat = computePortfolioCycleStat([leaderAFills, leaderBFills], now);
  // Combined open clusters: t=0, t=12h, t=24h, t=72h => gaps 12h, 12h, 48h => avg=24h, med=12h, max=48h
  assert.equal(portStat.openClustersCount, 4);
  assert.equal(portStat.avgIntervalHours, 24);
  assert.equal(portStat.medIntervalHours, 12);
  assert.equal(portStat.maxIntervalHours, 48);
  assert.equal(portStat.hoursSinceLastOpen, 48);
});

test('buildDailyDiagnosticConclusion differentiates genuine leader inactivity vs active copy', () => {
  const quietMsg = buildDailyDiagnosticConclusion({
    mode: 'LIVE',
    wsConnected: true,
    leaders: [
      {
        address: '0x1',
        name: 'LeaderA',
        weightPct: 0.5,
        liveEquity: 100000,
        inflow24h: 0,
        tradesPast24h: 0,
        opensPast24h: 0,
        closesPast24h: 0,
        daysSinceLastOpen: 7.5,
        lastOpenTimeStr: '2026-12-10 12:00:00',
        positionsDesc: '空仓',
      },
    ],
    stats24h: {
      totalLeaderFills24h: 0,
      totalLeaderOpens24h: 0,
      executedCopiesCount: 0,
      queuedDustCount: 0,
      skippedCount: 0,
      failedCount: 0,
      totalCopyVolumeUsd: 0,
      avgSlippageVsLeaderBps: null,
    },
  });
  assert.ok(quietMsg.includes('7.5 天前'));
  assert.ok(quietMsg.includes('非系统漏单'));
});

test('formatDailyReportText produces clean formatted text with all metrics', () => {
  const sampleReport: DailyReportData = {
    id: 'daily-2026-12-18',
    dateStr: '2026-12-18',
    createdAtMs: 1766023200000,
    createdAtStr: '2026-12-18 09:00:00',
    mode: 'LIVE',
    uptime: '2天14小时',
    account: {
      configured: true,
      equity: 2450.5,
      upnl: 42.15,
      leverage: 0.74,
      positionCount: 1,
      notional: 1820.2,
      positionsSummary: 'BTC多 0.015 @ $98,450',
    },
    leaders: [
      {
        address: '0x2312171890250347dbf1b082bdf7950504909e92',
        name: 'A_3.3年均衡猎手',
        weightPct: 0.3,
        liveEquity: 693337,
        inflow24h: 0,
        tradesPast24h: 0,
        opensPast24h: 0,
        closesPast24h: 0,
        daysSinceLastOpen: 10.1,
        lastOpenTimeStr: '2026-12-07 21:34:58',
        positionsDesc: '空仓',
      },
    ],
    stats24h: {
      totalLeaderFills24h: 0,
      totalLeaderOpens24h: 0,
      executedCopiesCount: 0,
      queuedDustCount: 0,
      skippedCount: 0,
      failedCount: 0,
      totalCopyVolumeUsd: 0,
      avgSlippageVsLeaderBps: null,
    },
    diagnosticConclusion:
      '4位大神过去24h链上均无新开仓，当前处于策略空仓观察期。系统监听正常，无任何漏单。',
  };

  const text = formatDailyReportText(sampleReport);
  assert.ok(text.includes('每日晨报'));
  assert.ok(text.includes('2026-12-18 09:00:00'));
  assert.ok(text.includes('实盘跟单 (LIVE)'));
  assert.ok(text.includes('$2450.50'));
  assert.ok(text.includes('A_3.3年均衡猎手'));
  assert.ok(text.includes('10.1天前开仓'));
  assert.ok(text.includes('4位大神过去24h链上均无新开仓'));
});

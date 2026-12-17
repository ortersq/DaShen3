import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCopyAuditRecord,
  exportAuditRecordsCsv,
  filterAuditRecords,
  formatAuditRecordLogLine,
  summarizeAuditRecords,
} from './auditLogger';

test('buildCopyAuditRecord computes exact buy/sell slippage bps, latency, and ratio drift', () => {
  const buyRec = buildCopyAuditRecord({
    seq: 1,
    nowMs: 1700000002500,
    mode: 'LIVE',
    leaderAddress: '0xabc',
    leaderName: 'LeaderA',
    leaderWeightPct: 30,
    leaderInitEquityUsd: 100000,
    leaderLiveEquityUsd: 100000,
    myEquityUsd: 2000,
    ratio: 0.006,
    coin: 'ETH',
    category: 'OPEN',
    outcome: 'FILLED',
    fills: [
      {
        tid: '1001',
        oid: 9001,
        hash: '0xhash1',
        time: 1700000001000,
        coin: 'ETH',
        px: 2000,
        sz: 10,
        side: 'B',
        dir: 'Open Long',
        startPosition: 0,
        closedPnl: 0,
        fee: 9,
        crossed: true,
        _ingestSource: 'ws',
      },
    ],
    curVirtualPos: 0,
    afterVirtualPos: 0.06,
    pendBefore: 0,
    cleanedPend: 0,
    pendAfter: 0,
    batchOpenDelta: 0.06,
    batchCloseDelta: 0,
    totalNewDelta: 0.06,
    targetScaledSz: 0.06,
    flooredExecSz: 0.06,
    targetNotionalUsd: 120.12,
    totalVirtualPosBefore: 0,
    canReduce: false,
    mySide: 'B',
    myActionLabel: '买入开多',
    myMidPx: 2001,
    myLimitPx: 2010,
    myAvgPx: 2002,
    myFilledSz: 0.06,
    myOid: 555001,
    orderRttMs: 120,
    reason: 'IOC 实盘成交',
  });

  // Buy at 2002 vs leader VWAP 2000 => +10 bps worse, +$0.12 slippage cost
  assert.equal(buyRec.latencyMs, 1500);
  assert.equal(buyRec.leaderVwapPx, 2000);
  assert.equal(buyRec.slippageVsLeaderBps, 10);
  assert.equal(buyRec.slippageVsLeaderUsd, 0.12);
  assert.equal(buyRec.actualSizeRatio, 0.006);
  assert.equal(buyRec.ratioDriftPct, 0);
  assert.equal(buyRec.estFeeBps, 4.5);

  const sellRec = buildCopyAuditRecord({
    seq: 2,
    nowMs: 1700000004000,
    mode: 'LIVE',
    leaderAddress: '0xabc',
    leaderName: 'LeaderA',
    leaderWeightPct: 30,
    leaderInitEquityUsd: 100000,
    leaderLiveEquityUsd: 100000,
    myEquityUsd: 2000,
    ratio: 0.006,
    coin: 'xyz:NVDA',
    category: 'CLOSE',
    outcome: 'FILLED',
    fills: [
      {
        tid: '1002',
        oid: 9002,
        time: 1700000003000,
        coin: 'xyz:NVDA',
        px: 100,
        sz: 100,
        side: 'A',
        dir: 'Close Long',
        startPosition: 100,
        closedPnl: 500,
        fee: 4.5,
        crossed: true,
        _ingestSource: 'rest',
      },
    ],
    curVirtualPos: 0.6,
    afterVirtualPos: 0,
    pendBefore: 0,
    cleanedPend: 0,
    pendAfter: 0,
    flooredExecSz: 0.6,
    mySide: 'A',
    myActionLabel: '卖出平多',
    myMidPx: 100.1,
    myLimitPx: 98,
    myAvgPx: 100.2, // Sold higher than leader's 100 -> favorable negative slippage (-20 bps)
    myFilledSz: 0.6,
    myOid: 555002,
    reason: '全平仓',
  });

  assert.equal(sellRec.isXyz, true);
  assert.equal(sellRec.estFeeBps, 7);
  assert.equal(sellRec.slippageVsLeaderBps, -20);
  assert.equal(sellRec.slippageVsLeaderUsd, -0.12);
  assert.ok(formatAuditRecordLogLine(buyRec).includes('1001'));
});

test('filterAuditRecords, summarizeAuditRecords, and exportAuditRecordsCsv work end-to-end', () => {
  const r1 = buildCopyAuditRecord({
    seq: 1,
    nowMs: 1700000010000,
    mode: 'DRY_RUN',
    leaderAddress: '0x111',
    leaderName: 'LeaderOne',
    leaderWeightPct: 30,
    leaderInitEquityUsd: 100000,
    leaderLiveEquityUsd: 100000,
    myEquityUsd: 2000,
    ratio: 0.006,
    coin: 'BTC',
    category: 'OPEN',
    outcome: 'DRY_FILLED',
    fills: [{ tid: 't1', oid: 11, time: 1700000009000, coin: 'BTC', px: 50000, sz: 1, side: 'B', dir: 'Open Long' }],
    curVirtualPos: 0,
    afterVirtualPos: 0.006,
    pendBefore: 0,
    cleanedPend: 0,
    pendAfter: 0,
    mySide: 'B',
    myActionLabel: '模拟买入开多',
    myMidPx: 50000,
    myAvgPx: 50000,
    myFilledSz: 0.006,
    reason: 'DRY_RUN 模拟',
  });

  const r2 = buildCopyAuditRecord({
    seq: 2,
    nowMs: 1700000020000,
    mode: 'LIVE',
    leaderAddress: '0x222',
    leaderName: 'LeaderTwo',
    leaderWeightPct: 25,
    leaderInitEquityUsd: 50000,
    leaderLiveEquityUsd: 50000,
    myEquityUsd: 2000,
    ratio: 0.01,
    coin: 'SOL',
    category: 'OPEN',
    outcome: 'QUEUED_DUST',
    fills: [{ tid: 't2', oid: 22, time: 1700000019500, coin: 'SOL', px: 100, sz: 5, side: 'B', dir: 'Open Long' }],
    curVirtualPos: 0,
    afterVirtualPos: 0,
    pendBefore: 0,
    cleanedPend: 0,
    pendAfter: 0.05,
    mySide: 'B',
    myActionLabel: '蓄水池攒单',
    reason: '金额 $5.00 < $10.50 门槛，暂存蓄水池',
  });

  const all = [r1, r2];
  const summary = summarizeAuditRecords(all);
  assert.equal(summary.totalRecords, 2);
  assert.equal(summary.executedCount, 1);
  assert.equal(summary.dryExecutedCount, 1);
  assert.equal(summary.queuedDustCount, 1);
  assert.equal(summary.avgLatencyMs, 750);

  const byTid = filterAuditRecords(all, { q: 't2' }, 1700000030000);
  assert.equal(byTid.length, 1);
  assert.equal(byTid[0].coin, 'SOL');

  const csv = exportAuditRecordsCsv(filterAuditRecords(all, {}, 1700000030000));
  assert.ok(csv.startsWith('\uFEFF'));
  const rows = csv.trim().split('\n');
  assert.equal(rows.length, 3);
  assert.ok(rows[1].includes('"SOL"'));
  assert.ok(rows[2].includes('"BTC"'));
});

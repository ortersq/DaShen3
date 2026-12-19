import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildCopyAuditRecord } from '../engine/auditLogger';
import { CopyAuditStore } from './auditStore';

test('CopyAuditStore persists audit records and runtime logs across instances', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hl-audit-test-'));
  try {
    const store1 = new CopyAuditStore(tmpDir);
    const seq1 = store1.allocateSeq();
    assert.equal(seq1, 1);

    const rec = buildCopyAuditRecord({
      seq: seq1,
      nowMs: 1700000005000,
      mode: 'LIVE',
      leaderAddress: '0xleader1',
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
          tid: 'tid-99',
          oid: 888,
          time: 1700000004000,
          coin: 'ETH',
          px: 3000,
          sz: 5,
          side: 'B',
          dir: 'Open Long',
        },
      ],
      curVirtualPos: 0,
      afterVirtualPos: 0.03,
      pendBefore: 0,
      cleanedPend: 0,
      pendAfter: 0,
      mySide: 'B',
      myActionLabel: '买入开多',
      myMidPx: 3001,
      myAvgPx: 3002,
      myFilledSz: 0.03,
      myOid: 7777,
      reason: 'IOC 实盘成交',
    });

    store1.appendRecord(rec);
    store1.appendRuntimeLogLine('[2026-12-17 12:00:00.000] line-1');
    store1.appendRuntimeLogLine('[2026-12-17 12:00:01.000] line-2');

    // Re-load from disk via a fresh instance (simulating server restart)
    const store2 = new CopyAuditStore(tmpDir);
    const loaded = store2.getAllRecords();
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].coin, 'ETH');
    assert.equal(loaded[0].myOid, 7777);
    assert.equal(store2.allocateSeq(), 2);

    const tail = store2.readRuntimeLogTail(10);
    assert.deepEqual(tail, [
      '[2026-12-17 12:00:00.000] line-1',
      '[2026-12-17 12:00:01.000] line-2',
    ]);

    store1.saveDailyReport({
      id: 'daily-2026-12-18',
      dateStr: '2026-12-18',
      createdAtMs: 1766023200000,
      createdAtStr: '2026-12-18 09:00:00',
      mode: 'LIVE',
      uptime: '1小时',
      account: {
        configured: true,
        equity: 2100,
        upnl: 10,
        leverage: 0.5,
        positionCount: 0,
        notional: 0,
        positionsSummary: '当前空仓',
      },
      leaders: [],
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
      diagnosticConclusion: 'ok',
    });
    const loadedReports = store2.getDailyReports();
    assert.equal(loadedReports.length, 1);
    assert.equal(loadedReports[0].dateStr, '2026-12-18');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

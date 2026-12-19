import test from 'node:test';
import assert from 'node:assert/strict';
import {
  A_ADDR,
  B_ADDR,
  C_ADDR,
  E_ADDR,
  ENGINE_CONSTANTS,
  L15_ADDR,
  aggregateBatchFills,
  applyFullCloseFillToLedger,
  buildBarkNotifyUrl,
  checkAndRecordOpenWave,
  computeCloseRetryPendingDelta,
  compute24hNetInflow,
  computeSafeLeaderRatio,
  determineAutoWeights,
  findLedgerReconciliationDifferences,
  floorSize,
  getWithdrawalMilestoneState,
  isTradablePerpCoin,
  makeFillDedupKey,
  planFullCloseOnLeaderFlat,
  prioritizeBatchesForFlush,
  roundHlPrice,
  shouldAdvanceRestPoll,
  shouldRetryOrphanClose,
  sortFillsChronologically,
} from './copyLogic';

test('determineAutoWeights implements 3-tier hysteresis for 2,000 U 4-Core Fleet (30% A + 25% B + 25% C + 20% E) and FOLLOW_XYZ=true', () => {
  assert.equal(ENGINE_CONSTANTS.FOLLOW_XYZ, true);

  const emptyState = {
    virtualPos: { [A_ADDR]: {}, [B_ADDR]: {}, [E_ADDR]: {}, [C_ADDR]: {} },
    pendingDelta: { [A_ADDR]: {}, [B_ADDR]: {}, [E_ADDR]: {}, [C_ADDR]: {} },
    prevTier: 1,
    prevOnlyReduce: { [A_ADDR]: false, [B_ADDR]: false, [E_ADDR]: false, [C_ADDR]: false },
  };

  // Below $50 with no virtualPos -> all 0
  const low = determineAutoWeights(32, emptyState);
  assert.equal(low.liveWeights[A_ADDR], 0);
  assert.equal(low.liveWeights[B_ADDR], 0);
  assert.equal(low.liveWeights[E_ADDR], 0);
  assert.equal(low.liveWeights[C_ADDR], 0);

  // $50 ~ $499 -> Tier 1 (100% A anchor)
  const tier1 = determineAutoWeights(300, emptyState);
  assert.equal(tier1.tier, 1);
  assert.equal(tier1.liveWeights[A_ADDR], 1.0);
  assert.equal(tier1.liveWeights[B_ADDR], 0);
  assert.equal(tier1.liveWeights[E_ADDR], 0);
  assert.equal(tier1.liveWeights[C_ADDR], 0);

  // $500 ~ $1199 -> Tier 2 (33% A + 34% B + 33% C)
  const tier2 = determineAutoWeights(700, emptyState);
  assert.equal(tier2.tier, 2);
  assert.equal(tier2.liveWeights[A_ADDR], 0.33);
  assert.equal(tier2.liveWeights[B_ADDR], 0.34);
  assert.equal(tier2.liveWeights[C_ADDR], 0.33);
  assert.equal(tier2.liveWeights[E_ADDR], 0);

  // >= $1200 (e.g. $2,000) -> Tier 3 (30% A + 25% B + 25% C + 20% E)
  const tier3 = determineAutoWeights(2000, emptyState);
  assert.equal(tier3.tier, 3);
  assert.equal(tier3.liveWeights[A_ADDR], 0.30);
  assert.equal(tier3.liveWeights[B_ADDR], 0.25);
  assert.equal(tier3.liveWeights[C_ADDR], 0.25);
  assert.equal(tier3.liveWeights[E_ADDR], 0.20);

  // Hysteresis: staying in Tier 3 at $1050 (>= EXIT_MULTI_EQUITY 1000)
  const stayTier3 = determineAutoWeights(1050, { ...emptyState, prevTier: 3 });
  assert.equal(stayTier3.tier, 3);
  assert.equal(stayTier3.liveWeights[E_ADDR], 0.20);

  // Dropping below $1000 from Tier 3 with virtualPos on E -> Tier 2 + E onlyReduce
  const dropToTier2WithPos = determineAutoWeights(980, {
    virtualPos: { [A_ADDR]: {}, [B_ADDR]: {}, [E_ADDR]: { 'xyz:NVDA': 0.1 }, [C_ADDR]: {} },
    pendingDelta: { [A_ADDR]: {}, [B_ADDR]: {}, [E_ADDR]: {}, [C_ADDR]: {} },
    prevTier: 3,
    prevOnlyReduce: { [A_ADDR]: false, [B_ADDR]: false, [E_ADDR]: false, [C_ADDR]: false },
  });
  assert.equal(dropToTier2WithPos.tier, 2);
  assert.equal(dropToTier2WithPos.onlyReduce[E_ADDR], true);
  assert.equal(dropToTier2WithPos.liveWeights[E_ADDR], 0.20);

  // Dropping below $1000 with ONLY pendingDelta on E -> E clears pendingDelta without onlyReduce lock
  const dropToTier2DustOnly = determineAutoWeights(980, {
    virtualPos: { [A_ADDR]: {}, [B_ADDR]: {}, [E_ADDR]: {}, [C_ADDR]: {} },
    pendingDelta: { [A_ADDR]: {}, [B_ADDR]: {}, [E_ADDR]: { 'xyz:NVDA': 0.0001 }, [C_ADDR]: {} },
    prevTier: 3,
    prevOnlyReduce: { [A_ADDR]: false, [B_ADDR]: false, [E_ADDR]: false, [C_ADDR]: false },
  });
  assert.equal(dropToTier2DustOnly.tier, 2);
  assert.equal(dropToTier2DustOnly.onlyReduce[E_ADDR], false);
  assert.equal(dropToTier2DustOnly.liveWeights[E_ADDR], 0);

  // Hysteresis: staying in Tier 2 at $470 (>= EXIT_DUAL_EQUITY 450)
  const stayTier2 = determineAutoWeights(470, { ...emptyState, prevTier: 2 });
  assert.equal(stayTier2.tier, 2);
});

test('getWithdrawalMilestoneState tracks 2000U -> 3000U ($1000 out) -> 4000U ($1000 out) stages', () => {
  assert.equal(getWithdrawalMilestoneState(null).stage, 'unconfigured');
  assert.equal(getWithdrawalMilestoneState(2000).stage, 'building');
  assert.equal(getWithdrawalMilestoneState(2000).recommendedWithdrawUsd, 0);

  const s1 = getWithdrawalMilestoneState(3000);
  assert.equal(s1.stage, 'stage1_ready');
  assert.equal(s1.recommendedWithdrawUsd, 1000);

  const s2 = getWithdrawalMilestoneState(4000);
  assert.equal(s2.stage, 'stage2_ready');
  assert.equal(s2.recommendedWithdrawUsd, 1000);
});

test('computeSafeLeaderRatio caps denominator drop at initEquity / 1.5', () => {
  const ratioNormal = computeSafeLeaderRatio(1500, 0.4, 836678, 836678);
  assert.ok(Math.abs(ratioNormal - 600 / 836678) < 1e-12);

  // Leader withdraws heavily down to $40k -> floored at 122137 / 1.5
  const ratioFloored = computeSafeLeaderRatio(1500, 0.2, 40000, 122137);
  assert.ok(Math.abs(ratioFloored - 300 / (122137 / 1.5)) < 1e-12);
});

test('compute24hNetInflow tracks deposits, withdrawals, and external transfers', () => {
  const inflow = compute24hNetInflow(
    [
      { delta: { type: 'deposit', usdc: '5000' } },
      { delta: { type: 'withdraw', usdc: '1000' } },
      { delta: { type: 'send', token: 'USDC', user: '0xabc', destination: L15_ADDR, amount: '2000' } },
      { delta: { type: 'internalTransfer', token: 'USDC', user: L15_ADDR, destination: '0xdef', usdc: '500' } },
    ],
    L15_ADDR
  );
  assert.equal(inflow, 5500);
});

test('v6.3 Fix #3: sortFillsChronologically prevents out-of-order WS+REST fills', () => {
  const unsorted = [
    { time: 1002, tid: 20, coin: 'ETH', px: 3000, sz: 1, side: 'A', dir: 'Close Long' },
    { time: 1001, tid: 12, coin: 'ETH', px: 2990, sz: 0.5, side: 'B', dir: 'Open Long' },
    { time: 1001, tid: 10, coin: 'ETH', px: 2985, sz: 0.5, side: 'B', dir: 'Open Long' },
  ];
  const sorted = sortFillsChronologically(unsorted);
  assert.deepEqual(
    sorted.map((f) => f.tid),
    [10, 12, 20]
  );
});

test('v6.3 Fix #2 & v8.0 VWAP: aggregateBatchFills clears stale pendingDelta and computes vwapPx', () => {
  const res = aggregateBatchFills({
    fills: [
      { time: 2000, tid: 1, coin: 'BTC', px: 90000, sz: 100, side: 'A', dir: 'Close Long' },
      { time: 2001, tid: 2, coin: 'BTC', px: 90300, sz: 100, side: 'A', dir: 'Close Long' },
    ],
    ratio: 0.01,
    curV: 1.0,
    pend: 0.2,
    blocked: true,
  });
  assert.equal(res.pendWasCleaned, true);
  assert.equal(res.cleanedPend, 0);
  // Close delta must cap at -curV (-1.0), NOT -(curV + pend) (-1.2)
  assert.equal(res.batchCloseDelta, -1.0);
  assert.equal(res.totalNewDelta, -1.0);
  assert.equal(res.vwapPx, 90150);
  assert.equal(res.lastPx, 90300);
});

test('aggregateBatchFills handles Long > Short reversal accurately', () => {
  const res = aggregateBatchFills({
    fills: [
      {
        time: 3000,
        tid: 5,
        coin: 'SOL',
        px: 200,
        sz: 100,
        side: 'A',
        dir: 'Long > Short',
        startPosition: 40,
      },
    ],
    ratio: 0.05,
    curV: 2.0,
    pend: 0,
    blocked: false,
  });
  // startPosition 40 * 0.05 = 2.0 close; remaining 60 * 0.05 = 3.0 short open
  assert.equal(res.hasClose, true);
  assert.equal(res.batchCloseDelta, -2.0);
  assert.equal(res.batchOpenDelta, -3.0);
  assert.equal(res.totalNewDelta, -5.0);
  assert.equal(res.vwapPx, 200);
});

test('aggregateBatchFills prevents blocked open fill from inflating close avail (no short flip)', () => {
  const res = aggregateBatchFills({
    fills: [
      { time: 4000, tid: 1, coin: 'ETH', px: 3000, sz: 100, side: 'B', dir: 'Open Long' },
      { time: 4001, tid: 2, coin: 'ETH', px: 3010, sz: 140, side: 'A', dir: 'Close Long' },
    ],
    ratio: 0.05,
    curV: 1.0,
    pend: 0,
    blocked: true,
  });
  // Must ONLY close existing curV (+1.0), NOT close +5.0 from ignored Open Long!
  assert.equal(res.hasClose, true);
  assert.equal(res.batchOpenDelta, 0);
  assert.equal(res.batchCloseDelta, -1.0);
  assert.equal(res.totalNewDelta, -1.0);
  assert.equal(res.skippedPureOpenWhenBlocked, false);
});

test('aggregateBatchFills handles Liquidation / ADL non-standard dir labels via startPosition + side', () => {
  const res = aggregateBatchFills({
    fills: [
      {
        time: 5000,
        tid: 7,
        coin: 'BTC',
        px: 88000,
        sz: 20,
        side: 'A',
        dir: 'Liquidated Cross Long',
        startPosition: 20,
      },
    ],
    ratio: 0.01,
    curV: 0.2,
    pend: 0,
    blocked: true,
  });
  assert.equal(res.hasClose, true);
  assert.equal(res.batchCloseDelta, -0.2);
  assert.equal(res.batchOpenDelta, 0);
});

test('makeFillDedupKey isolates identical tids across different leaders and isTradablePerpCoin filters spot/xyz', () => {
  assert.notEqual(makeFillDedupKey(E_ADDR, 12345), makeFillDedupKey(B_ADDR, 12345));
  assert.equal(isTradablePerpCoin('BTC', false), true);
  assert.equal(isTradablePerpCoin('HYPE/USDC', false), false);
  assert.equal(isTradablePerpCoin('@107', true), false);
  assert.equal(isTradablePerpCoin('xyz:NVDA', false), false);
  assert.equal(isTradablePerpCoin('xyz:NVDA', true), true);
});

test('prioritizeBatchesForFlush orders close-only batches before opens', () => {
  const batches: [string, any[]][] = [
    ['L1::ETH', [{ time: 1, tid: 1, coin: 'ETH', px: 3000, sz: 1, side: 'B', dir: 'Open Long' }]],
    ['L2::SOL', [{ time: 2, tid: 2, coin: 'SOL', px: 200, sz: 1, side: 'A', dir: 'Close Long' }]],
  ];
  const sorted = prioritizeBatchesForFlush(batches);
  assert.equal(sorted[0][0], 'L2::SOL');
  assert.equal(sorted[1][0], 'L1::ETH');
});

test('planFullCloseOnLeaderFlat prevents ghost virtualPos on zero on-chain and prevents opposite-sign corruption', () => {
  // Case 1: on-chain is already 0, even for sub-$10.5 dust -> must skip trade & clean ledger immediately
  const flatOnchain = planFullCloseOnLeaderFlat({
    dryRun: false,
    curV: 0.00005,
    flooredCurV: 0.00005,
    onchainSz: 0,
    totalV: 0.00005,
    lastPx: 90000, // $4.50 < $10.5
    minOrderUsd: 10.5,
    szDecimals: 5,
  });
  assert.equal(flatOnchain.action, 'skip_already_flat_onchain');

  // Case 2: Leader A +0.02 Long, Leader B -0.03 Short -> onchain is -0.01 (OPPOSITE sign to curV)
  const oppSign = planFullCloseOnLeaderFlat({
    dryRun: false,
    curV: 0.02,
    flooredCurV: 0.02,
    onchainSz: -0.01,
    totalV: -0.01,
    lastPx: 90000,
    minOrderUsd: 10.5,
    szDecimals: 5,
  });
  assert.equal(oppSign.isFullOnchainDust, false);
  assert.equal(oppSign.canReduce, false);
  assert.equal(oppSign.closeSz, 0.02);

  // Case 3: User partially closed onchain to 0.005 while virtualPos is 0.02 -> cap closeSz to 0.005
  const partialOnchain = planFullCloseOnLeaderFlat({
    dryRun: false,
    curV: 0.02,
    flooredCurV: 0.02,
    onchainSz: 0.005,
    totalV: 0.02,
    lastPx: 90000,
    minOrderUsd: 10.5,
    szDecimals: 5,
  });
  assert.equal(partialOnchain.action, 'execute');
  assert.equal(partialOnchain.closeSz, 0.005);
  assert.equal(partialOnchain.canReduce, true);

  // Case 4: Two leaders hold opposite sides. A closes +1 while B keeps -0.5;
  // the master net position +0.5 must flip to -0.5 by selling the full 1.0.
  const netFlip = planFullCloseOnLeaderFlat({
    dryRun: false,
    curV: 1,
    flooredCurV: 1,
    onchainSz: 0.5,
    totalV: 0.5,
    lastPx: 100,
    minOrderUsd: 10.5,
    szDecimals: 2,
  });
  assert.equal(netFlip.action, 'execute');
  assert.equal(netFlip.closeSz, 1);
  assert.equal(netFlip.canReduce, false);

  // Case 5: Same-direction leaders; closing one leaves the other long intact
  // and is a normal reduce-only sell of only that leader's copied size.
  const sameDirection = planFullCloseOnLeaderFlat({
    dryRun: false,
    curV: 1,
    flooredCurV: 1,
    onchainSz: 2,
    totalV: 2,
    lastPx: 100,
    minOrderUsd: 10.5,
    szDecimals: 2,
  });
  assert.equal(sameDirection.action, 'execute');
  assert.equal(sameDirection.closeSz, 1);
  assert.equal(sameDirection.canReduce, true);

  // Case 6: The account already equals the remaining leader's net exposure;
  // only virtual attribution must be cleared, with no order.
  const alreadyAligned = planFullCloseOnLeaderFlat({
    dryRun: false,
    curV: 1,
    flooredCurV: 1,
    onchainSz: -1,
    totalV: 0,
    lastPx: 100,
    minOrderUsd: 10.5,
    szDecimals: 2,
  });
  assert.equal(alreadyAligned.action, 'skip_already_flat_onchain');
  assert.equal(alreadyAligned.closeSz, 0);

  // Case 7: A large ledger mismatch that would require trading in the same
  // direction as the position being closed is deferred, never guessed.
  const unsafeMismatch = planFullCloseOnLeaderFlat({
    dryRun: false,
    curV: 1,
    flooredCurV: 1,
    onchainSz: 0,
    totalV: 2,
    lastPx: 100,
    minOrderUsd: 10.5,
    szDecimals: 2,
  });
  assert.equal(unsafeMismatch.action, 'defer_dust');
  assert.equal(unsafeMismatch.closeSz, 0);

  // Case 8: LIVE and the authoritative on-chain query failed. Never fall back
  // to the purely virtual close plan, which may not be reduce-only in reality.
  const unknownOnchain = planFullCloseOnLeaderFlat({
    dryRun: false,
    curV: 10,
    flooredCurV: 10,
    onchainSz: null,
    totalV: 0,
    lastPx: 100,
    minOrderUsd: 10.5,
    szDecimals: 2,
  });
  assert.equal(unknownOnchain.action, 'defer_dust');
  assert.equal(unknownOnchain.closeSz, 0);
  assert.equal(unknownOnchain.canReduce, false);
});

test('applyFullCloseFillToLedger preserves residual after a partial full-close fill', () => {
  // Long 1.0, only 0.4 filled -> keep +0.6 and queue -0.6 to close it later.
  const longPartial = applyFullCloseFillToLedger({ curV: 1.0, filledSz: 0.4 });
  assert.deepEqual(longPartial, {
    nextVirtualPos: 0.6,
    pendingCloseDelta: -0.6,
    fullyClosed: false,
  });

  // Short -1.0, only 0.4 bought back -> keep -0.6 and queue +0.6 to buy back later.
  const shortPartial = applyFullCloseFillToLedger({ curV: -1.0, filledSz: 0.4 });
  assert.deepEqual(shortPartial, {
    nextVirtualPos: -0.6,
    pendingCloseDelta: 0.6,
    fullyClosed: false,
  });

  // Exact fill clears the book and the pending delta.
  assert.deepEqual(applyFullCloseFillToLedger({ curV: 1.0, filledSz: 1.0 }), {
    nextVirtualPos: 0,
    pendingCloseDelta: 0,
    fullyClosed: true,
  });

  // Zero fill keeps the whole position pending for the orphan-close retry loop.
  assert.deepEqual(applyFullCloseFillToLedger({ curV: -0.25, filledSz: 0 }), {
    nextVirtualPos: -0.25,
    pendingCloseDelta: 0.25,
    fullyClosed: false,
  });

  // An overfill cannot flip this book to the opposite side in the full-close path.
  assert.deepEqual(applyFullCloseFillToLedger({ curV: 0.3, filledSz: 0.5 }), {
    nextVirtualPos: 0,
    pendingCloseDelta: 0,
    fullyClosed: true,
  });

  // Dust remaining within epsilon is normalized to flat.
  assert.equal(applyFullCloseFillToLedger({ curV: 0.1, filledSz: 0.099999999 }).fullyClosed, true);
});

test('computeCloseRetryPendingDelta queues only the safe close leg on rejected reversals', () => {
  // Partial long reduction: retry exactly the intended sell amount.
  assert.equal(
    computeCloseRetryPendingDelta({ curV: 1, existingPending: 0, batchCloseDelta: -0.4 }),
    -0.4
  );

  // Long -> short reversal: never queue the -2 net flip, only the -1 close leg.
  assert.equal(
    computeCloseRetryPendingDelta({ curV: 1, existingPending: 0, batchCloseDelta: -1 }),
    -1
  );

  // Existing close retry is combined with the new closing leg.
  assert.equal(
    computeCloseRetryPendingDelta({ curV: 1, existingPending: -0.2, batchCloseDelta: -0.3 }),
    -0.5
  );

  // Short reduction uses a positive buy-back delta.
  assert.equal(
    computeCloseRetryPendingDelta({ curV: -1, existingPending: 0, batchCloseDelta: 0.6 }),
    0.6
  );

  // Pure open/add has no close leg; never fabricate a retry.
  assert.equal(
    computeCloseRetryPendingDelta({ curV: 1, existingPending: 0, batchCloseDelta: 0 }),
    0
  );

  // Even malformed close-side input is capped at flattening, never reversing.
  assert.equal(
    computeCloseRetryPendingDelta({ curV: 1, existingPending: 0, batchCloseDelta: -1.5 }),
    -1
  );
  assert.equal(
    computeCloseRetryPendingDelta({ curV: 0, existingPending: -0.2, batchCloseDelta: -0.3 }),
    0
  );
});

test('shouldRetryOrphanClose retries failed reversals only for the full close leg', () => {
  // Normal full-close orphan: leader flat.
  assert.equal(
    shouldRetryOrphanClose({ curV: 1, pendingDelta: -1, leaderPosition: 0 }),
    true
  );

  // Leader still holds the same side: do not assume it has exited.
  assert.equal(
    shouldRetryOrphanClose({ curV: 1, pendingDelta: -1, leaderPosition: 0.5 }),
    false
  );

  // Failed long -> short reversal: leader flipped, retry closing the stale long.
  assert.equal(
    shouldRetryOrphanClose({ curV: 1, pendingDelta: -1, leaderPosition: -0.8 }),
    true
  );

  // Failed short -> long reversal uses the opposite signs.
  assert.equal(
    shouldRetryOrphanClose({ curV: -2, pendingDelta: 2, leaderPosition: 1.5 }),
    true
  );

  // A partial reduction is not a failed reversal and must not auto-close everything.
  assert.equal(
    shouldRetryOrphanClose({ curV: 1, pendingDelta: -0.4, leaderPosition: -0.5 }),
    false
  );
  assert.equal(
    shouldRetryOrphanClose({
      curV: 1,
      pendingDelta: -0.4,
      leaderPosition: -0.5,
      onlyReduce: true,
    }),
    false
  );
  assert.equal(
    shouldRetryOrphanClose({
      curV: 1,
      pendingDelta: -0.4,
      leaderPosition: 0,
      onlyReduce: true,
    }),
    true
  );

  // Same-direction pending is an open/add, never an orphan close.
  assert.equal(
    shouldRetryOrphanClose({ curV: 1, pendingDelta: 0.5, leaderPosition: 0 }),
    false
  );
});

test('findLedgerReconciliationDifferences detects both missing and ghost positions', () => {
  assert.deepEqual(
    findLedgerReconciliationDifferences({
      virtualByCoin: { BTC: 0.5, ETH: -2, SOL: 10 },
      onchainByCoin: { BTC: 0.5, ETH: -1.25, DOGE: 100 },
    }),
    [
      { coin: 'DOGE', virtualSize: 0, onchainSize: 100, difference: -100 },
      { coin: 'ETH', virtualSize: -2, onchainSize: -1.25, difference: -0.75 },
      { coin: 'SOL', virtualSize: 10, onchainSize: 0, difference: 10 },
    ]
  );

  // Exact matches and sub-tolerance rounding noise do not trigger the guard.
  assert.deepEqual(
    findLedgerReconciliationDifferences({
      virtualByCoin: { BTC: 0.123456789, ETH: -2 },
      onchainByCoin: { BTC: 0.123456789, ETH: -2.000000001 },
    }),
    []
  );
});

test('checkAndRecordOpenWave allows full 15 waves and trips only on 16th without mutating lastCoinWave', () => {
  let timestamps: number[] = [];
  let lastCoinWave: Record<string, number> = {};
  for (let i = 1; i <= 15; i++) {
    const res = checkAndRecordOpenWave({
      coin: `COIN${i}`,
      nowSec: 10000 + i,
      openTimestamps: timestamps,
      lastCoinWave,
      maxOpensPerHour: 15,
    });
    assert.equal(res.allowed, true);
    timestamps = res.openTimestamps;
    lastCoinWave = res.lastCoinWave;
  }
  assert.equal(timestamps.length, 15);

  // Same coin within 180s should NOT count as a new wave -> still allowed
  const sameWave = checkAndRecordOpenWave({
    coin: 'COIN15',
    nowSec: 10050,
    openTimestamps: timestamps,
    lastCoinWave,
    maxOpensPerHour: 15,
  });
  assert.equal(sameWave.allowed, true);

  // 16th distinct wave -> must block AND leave COIN16 out of lastCoinWave
  const sixteenth = checkAndRecordOpenWave({
    coin: 'COIN16',
    nowSec: 10060,
    openTimestamps: timestamps,
    lastCoinWave,
    maxOpensPerHour: 15,
  });
  assert.equal(sixteenth.allowed, false);
  assert.equal(sixteenth.lastCoinWave['COIN16'], undefined);
});

test('v6.3 Fix #1: shouldAdvanceRestPoll advances only when all leaders succeed', () => {
  assert.equal(shouldAdvanceRestPoll([true, true, true]), true);
  assert.equal(shouldAdvanceRestPoll([true, false, true]), false);
  assert.equal(shouldAdvanceRestPoll([false, false, false]), false);
  assert.equal(shouldAdvanceRestPoll([]), false);
});

test('v6.3 Fix #4: buildBarkNotifyUrl encodes slashes with encodeURIComponent', () => {
  const url = buildBarkNotifyUrl('https://api.day.app/MyKey/', 'HL跟单提醒', 'Spot/Perp 3/20 测试');
  assert.equal(
    url,
    'https://api.day.app/MyKey/HL%E8%B7%9F%E5%8D%95%E6%8F%90%E9%86%92/Spot%2FPerp%203%2F20%20%E6%B5%8B%E8%AF%95'
  );
  assert.equal(url.includes('Spot/Perp'), false);
});

test('floorSize and roundHlPrice follow Hyperliquid precision rules', () => {
  assert.equal(floorSize(0.123456, 3), 0.123);
  assert.equal(floorSize(-1.999, 2), 1.99);
  // Decimal boundary cases must not lose one lot to binary floating-point error.
  assert.equal(floorSize(0.29, 2), 0.29);
  assert.equal(floorSize(1.15, 2), 1.15);
  assert.equal(floorSize(0.57, 2), 0.57);
  assert.equal(floorSize(1.005, 2), 1.0);
  assert.equal(floorSize(-0.29, 2), 0.29);
  assert.equal(roundHlPrice(95123.456, 5), 95123);
  assert.equal(roundHlPrice(12.34567, 2), 12.346);
});

test('normalizeLeaderConfigs validates addresses, aliases, duplicates, and normalizes custom ratios', async () => {
  const { normalizeLeaderConfigs, getDefaultLeadersList } = await import('./copyLogic');

  const defaults = getDefaultLeadersList();
  assert.equal(defaults.length, 4);

  const addr1 = '0x1111111111111111111111111111111111111111';
  const addr2 = '0x2222222222222222222222222222222222222222';
  const res = normalizeLeaderConfigs([
    { address: addr1.toUpperCase().replace('0X', '0x'), name: '  自定义猎手1  ', weightPct: 3 },
    { address: addr2, name: '空头对冲2', weightPct: 1 },
  ]);

  assert.deepEqual(res.leaderOrder, [addr1, addr2]);
  assert.equal(res.leadersMap[addr1].name, '自定义猎手1');
  assert.equal(res.leadersMap[addr1].triWeight, 0.75);
  assert.equal(res.leadersMap[addr2].triWeight, 0.25);

  assert.throws(() => normalizeLeaderConfigs([]), /至少配置 1 位/);
  assert.throws(
    () => normalizeLeaderConfigs([{ address: '0x123', name: 'Bad', weightPct: 100 }]),
    /地址无效/
  );
  assert.throws(
    () =>
      normalizeLeaderConfigs([
        { address: addr1, name: 'A', weightPct: 50 },
        { address: addr1.toUpperCase().replace('0X', '0x'), name: 'B', weightPct: 50 },
      ]),
    /重复/
  );
  assert.throws(
    () => normalizeLeaderConfigs([{ address: addr1, name: '   ', weightPct: 100 }]),
    /别名/
  );
  assert.throws(
    () => normalizeLeaderConfigs([{ address: addr1, name: 'Zero', weightPct: 0 }]),
    /大于 0%/
  );
});

test('determineAutoWeights manual mode honors custom leaders/ratios and sets onlyReduce for removed leaders with positions', async () => {
  const { normalizeLeaderConfigs } = await import('./copyLogic');
  const addr1 = '0x1111111111111111111111111111111111111111';
  const addr2 = '0x2222222222222222222222222222222222222222';
  const removedAddr = '0x3333333333333333333333333333333333333333';

  const { leadersMap } = normalizeLeaderConfigs([
    { address: addr1, name: '猎手甲', weightPct: 60 },
    { address: addr2, name: '猎手乙', weightPct: 40 },
  ]);

  const res = determineAutoWeights(300, {
    leaders: leadersMap,
    useTieredHysteresis: false,
    virtualPos: { [removedAddr]: { BTC: 0.05 } },
    pendingDelta: {},
  });

  assert.equal(res.liveWeights[addr1], 0.6);
  assert.equal(res.liveWeights[addr2], 0.4);
  assert.equal(res.onlyReduce[addr1], false);
  assert.equal(res.onlyReduce[removedAddr], true);
  assert.ok(res.autoModeDesc.includes('猎手甲 60%'));
  assert.ok(res.autoModeDesc.includes('猎手乙 40%'));
});

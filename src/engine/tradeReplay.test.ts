import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildEquityLookup,
  groupFillsIntoOrders,
  replayLeaderFills,
  synthesizeTradeReplays,
  type RawFillInput,
} from './tradeReplay';

const DAY_MS = 24 * 3600 * 1000;
const BASE_TS = Date.parse('2026-06-01T10:00:00+08:00');

test('buildEquityLookup uses only the latest snapshot known at decision time', () => {
  const lookup = buildEquityLookup(
    [
      [2000, 200],
      [1000, 100],
      [3000, 50],
    ],
    80
  );

  // Before the first observation only the first known value (with floor) is available.
  assert.equal(lookup(500), 100);
  assert.equal(lookup(1000), 100);

  // Between snapshots the last known value is used, never a blend with the future 200.
  assert.equal(lookup(1500), 100);
  assert.equal(lookup(1999), 100);
  assert.equal(lookup(2000), 200);
  assert.equal(lookup(2500), 200);

  // After the last observation the last known balance is floored, not future-looking.
  assert.equal(lookup(3000), 80);
  assert.equal(lookup(9999), 80);

  // Missing history keeps the existing safe default floor of $1,000.
  assert.equal(buildEquityLookup([], 250)(1234), 1000);
});

test('replayLeaderFills starts flat by default and excludes legacy-position closes', () => {
  const fills: RawFillInput[] = [
    {
      time: BASE_TS,
      coin: 'LEGACY',
      side: 'A',
      dir: 'Close Long',
      px: 200,
      sz: 10,
      closedPnl: 1000,
      fee: 1,
      crossed: true,
      oid: 1,
      tid: 1,
      startPosition: 10,
    },
    {
      time: BASE_TS + 1000,
      coin: 'NEW',
      side: 'B',
      dir: 'Open Long',
      px: 100,
      sz: 10,
      closedPnl: 0,
      fee: 0.45,
      crossed: true,
      oid: 2,
      tid: 2,
      startPosition: 0,
    },
  ];
  const common = {
    allocatedUsd: 5000,
    avHistory: [
      [BASE_TS - DAY_MS, 100000] as [number, number],
      [BASE_TS + DAY_MS, 100000] as [number, number],
    ],
    floorEquityUsd: 50000,
    applyFeeAndSlippage: false,
  };

  // Live-compatible default: old LEGACY position is not adopted, so its close
  // neither realizes PnL nor gets counted as a passed order. The new NEW open is copied.
  const fresh = replayLeaderFills('0xfresh', 'Fresh', fills, common);
  assert.equal(fresh.skippedInheritedOrders, 1);
  assert.equal(fresh.skippedSmallOrders, 0);
  assert.equal(fresh.netCopyPnlUsd, 0);
  assert.equal(fresh.grossScaledPnlUsd, 0);
  assert.equal(fresh.passRateOrderPct, 100);
  assert.ok(fresh.copyTotalVolumeUsd > 49 && fresh.copyTotalVolumeUsd < 51);

  // Explicit hypothetical opt-in reproduces the old assumption for comparison only.
  const inherited = replayLeaderFills('0xold', 'Old', fills, {
    ...common,
    inheritExistingPositions: true,
  });
  assert.equal(inherited.skippedInheritedOrders, 0);
  assert.equal(inherited.netCopyPnlUsd, 50);
  assert.equal(inherited.grossScaledPnlUsd, 50);
  assert.equal(inherited.passRateOrderPct, 100);
});

test('groupFillsIntoOrders aggregates multi-fill orders by oid+coin+side+dir', () => {
  const fills: RawFillInput[] = [
    {
      time: BASE_TS,
      coin: 'BTC',
      side: 'B',
      dir: 'Open Long',
      px: 100000,
      sz: 0.4,
      closedPnl: 0,
      fee: 18,
      crossed: true,
      oid: 101,
      tid: 1,
      startPosition: 0,
    },
    {
      time: BASE_TS + 200,
      coin: 'BTC',
      side: 'B',
      dir: 'Open Long',
      px: 100000,
      sz: 0.6,
      closedPnl: 0,
      fee: 27,
      crossed: true,
      oid: 101,
      tid: 2,
      startPosition: 0.4,
    },
  ];

  const orders = groupFillsIntoOrders(fills);
  assert.equal(orders.length, 1);
  assert.equal(orders[0].fillsCount, 2);
  assert.equal(orders[0].notionalUsd, 100000);
  assert.equal(orders[0].signedDeltaSz, 1.0);
  assert.equal(orders[0].crossedPct, 100);
});

test('replayLeaderFills skips <$10.5 opens and realizes only copied proportion on close', () => {
  // Leader equity $100,000, User allocated $500 -> ratio = 0.005 (needs >= $2,100 order to clear $10.5)
  const fills: RawFillInput[] = [
    // Trade 1: $20,000 Open Long -> copy $100 (>= $10.5, PASS)
    {
      time: BASE_TS,
      coin: 'ETH',
      side: 'B',
      dir: 'Open Long',
      px: 2000,
      sz: 10,
      closedPnl: 0,
      fee: 9,
      crossed: true,
      oid: 1,
      tid: 1,
      startPosition: 0,
    },
    // Trade 2: $1,000 Open Long grid add -> copy $5 (< $10.5, SKIPPED!)
    {
      time: BASE_TS + 3600_000,
      coin: 'ETH',
      side: 'B',
      dir: 'Open Long',
      px: 1800,
      sz: 0.55555556,
      closedPnl: 0,
      fee: 0.45,
      crossed: false,
      oid: 2,
      tid: 2,
      startPosition: 10,
    },
    // Trade 3: Close full 10.55555556 ETH at $2200 -> leader PnL ~ $2222.22,
    // but user only copied the 10 ETH ($2000 -> $2200 = +$10 on copied 0.05 ETH)!
    {
      time: BASE_TS + DAY_MS,
      coin: 'ETH',
      side: 'A',
      dir: 'Close Long',
      px: 2200,
      sz: 10.55555556,
      closedPnl: 2222.2222,
      fee: 10,
      crossed: true,
      oid: 3,
      tid: 3,
      startPosition: 10.55555556,
    },
  ];

  const stats = replayLeaderFills('0xleader1', 'Leader1', fills, {
    allocatedUsd: 500,
    avHistory: [
      [BASE_TS - DAY_MS, 100000],
      [BASE_TS + 2 * DAY_MS, 100000],
    ],
    floorEquityUsd: 50000,
    minOrderUsd: 10.5,
    cryptoTakerBps: 4.5,
    slippageBps: 0,
    applyFeeAndSlippage: true,
  });

  assert.equal(stats.totalFills, 3);
  assert.equal(stats.totalOrders, 3);
  assert.equal(stats.skippedSmallOrders, 1);
  assert.equal(stats.passRateOrderPct, 66.7);
  // Copied entry was 0.05 ETH @ 2000 ($100), closed 0.05 ETH @ 2200 ($110) -> realized ~$10.53 scaled (since 0.05 / 10.5555 * 2222.22) minus taker fees (~$0.0945)
  assert.ok(stats.grossScaledPnlUsd > 11.0); // gross scaled full leader PnL ~ 2222.22 * 0.005 = 11.11
  assert.ok(stats.netCopyPnlUsd < stats.grossScaledPnlUsd);
  assert.ok(stats.netCopyPnlUsd > 9.5 && stats.netCopyPnlUsd < 11.0);
  assert.equal(stats.openTakerVolumePct > 90 && stats.openTakerVolumePct < 96, true);
  assert.equal(stats.closeTakerVolumePct, 100);
});

test('replayLeaderFills deducts higher XYZ taker fee and slippage', () => {
  const fills: RawFillInput[] = [
    {
      time: BASE_TS,
      coin: 'xyz:XYZ100',
      side: 'A',
      dir: 'Open Short',
      px: 200,
      sz: 500, // $100k notional -> copy $1000 @ ratio 0.01
      closedPnl: 0,
      fee: 70,
      crossed: true,
      oid: 10,
      tid: 10,
      startPosition: 0,
    },
    {
      time: BASE_TS + DAY_MS,
      coin: 'xyz:XYZ100',
      side: 'B',
      dir: 'Close Short',
      px: 190,
      sz: 500,
      closedPnl: 5000,
      fee: 66.5,
      crossed: true,
      oid: 11,
      tid: 11,
      startPosition: -500,
    },
  ];

  const noFriction = replayLeaderFills('0xxyz', 'XYZ', fills, {
    allocatedUsd: 1000,
    avHistory: [[BASE_TS, 100000]],
    floorEquityUsd: 50000,
    applyFeeAndSlippage: false,
  });

  const withFriction = replayLeaderFills('0xxyz', 'XYZ', fills, {
    allocatedUsd: 1000,
    avHistory: [[BASE_TS, 100000]],
    floorEquityUsd: 50000,
    xyzTakerBps: 7.0,
    slippageBps: 2.0,
    applyFeeAndSlippage: true,
  });

  assert.equal(noFriction.copyFeesUsd, 0);
  assert.equal(noFriction.netCopyPnlUsd, 50);
  assert.ok(withFriction.copyFeesUsd > 1.3); // ~$1000 + ~$950 * 7bps ≈ $1.365
  assert.ok(withFriction.copySlippageUsd > 0.35);
  assert.ok(withFriction.netCopyPnlUsd < 50 && withFriction.netCopyPnlUsd > 48);
});

test('synthesizeTradeReplays merges multiple leaders across common daily timeline', () => {
  const fillsA: RawFillInput[] = [
    {
      time: BASE_TS,
      coin: 'ETH',
      side: 'B',
      dir: 'Open Long',
      px: 2000,
      sz: 25,
      closedPnl: 0,
      fee: 0,
      crossed: true,
      oid: 1,
      tid: 1,
      startPosition: 0,
    },
    {
      time: BASE_TS + DAY_MS,
      coin: 'ETH',
      side: 'A',
      dir: 'Close Long',
      px: 2200,
      sz: 25,
      closedPnl: 5000,
      fee: 0,
      crossed: true,
      oid: 2,
      tid: 2,
      startPosition: 25,
    },
  ];
  const fillsB: RawFillInput[] = [
    {
      time: BASE_TS,
      coin: 'BTC',
      side: 'A',
      dir: 'Open Short',
      px: 100000,
      sz: 0.5,
      closedPnl: 0,
      fee: 0,
      crossed: true,
      oid: 3,
      tid: 3,
      startPosition: 0,
    },
    {
      time: BASE_TS + 2 * DAY_MS,
      coin: 'BTC',
      side: 'B',
      dir: 'Close Short',
      px: 90000,
      sz: 0.5,
      closedPnl: 5000,
      fee: 0,
      crossed: true,
      oid: 4,
      tid: 4,
      startPosition: -0.5,
    },
  ];

  const rA = replayLeaderFills('0xA', 'A', fillsA, {
    allocatedUsd: 1000,
    avHistory: [[BASE_TS, 50000]],
    floorEquityUsd: 25000,
    applyFeeAndSlippage: false,
  });
  const rB = replayLeaderFills('0xB', 'B', fillsB, {
    allocatedUsd: 1000,
    avHistory: [[BASE_TS, 50000]],
    floorEquityUsd: 25000,
    applyFeeAndSlippage: false,
  });

  const synth = synthesizeTradeReplays([rA, rB], {
    initialCapitalUsd: 2000,
    weights: { '0xA': 0.5, '0xB': 0.5 },
    rebalanceMode: 'dynamic_rebalance',
  });

  // Both leaders made +10% (+100 on 1000), dynamic rebalance 50/50 -> combined +10.25% (~$2205)
  assert.ok(synth.finalNetEquityUsd > 2200);
  assert.equal(synth.netMaxDrawdownPct, 0);
  assert.equal(synth.totalFills, 4);
  assert.equal(synth.points.length >= 3, true);
});

test('synthesizeTradeReplays counts fills on jointStartMs day when start dates differ', () => {
  const fillsEarly: RawFillInput[] = [
    {
      time: BASE_TS,
      coin: 'ETH',
      side: 'B',
      dir: 'Open Long',
      px: 2000,
      sz: 25,
      closedPnl: 0,
      fee: 0,
      crossed: true,
      oid: 11,
      tid: 11,
      startPosition: 0,
    },
    // Trade happens on BASE_TS + 2 * DAY_MS (same day as Late leader's synthetic baseline day-0!)
    {
      time: BASE_TS + 2 * DAY_MS,
      coin: 'ETH',
      side: 'A',
      dir: 'Close Long',
      px: 2200,
      sz: 25,
      closedPnl: 5000,
      fee: 0,
      crossed: true,
      oid: 12,
      tid: 12,
      startPosition: 25,
    },
  ];
  const fillsLate: RawFillInput[] = [
    {
      time: BASE_TS + 3 * DAY_MS,
      coin: 'BTC',
      side: 'B',
      dir: 'Open Long',
      px: 100000,
      sz: 0.5,
      closedPnl: 0,
      fee: 0,
      crossed: true,
      oid: 21,
      tid: 21,
      startPosition: 0,
    },
  ];

  const rEarly = replayLeaderFills('0xEarly', 'Early', fillsEarly, {
    allocatedUsd: 1000,
    avHistory: [[BASE_TS, 50000]],
    floorEquityUsd: 25000,
    applyFeeAndSlippage: false,
  });
  const rLate = replayLeaderFills('0xLate', 'Late', fillsLate, {
    allocatedUsd: 1000,
    avHistory: [[BASE_TS, 50000]],
    floorEquityUsd: 25000,
    applyFeeAndSlippage: false,
  });

  // Late's synthetic baseline day-0 is BASE_TS + 2 * DAY_MS, which equals Early's Close Long day!
  const synth = synthesizeTradeReplays([rEarly, rLate], {
    initialCapitalUsd: 2000,
    weights: { '0xEarly': 0.5, '0xLate': 0.5 },
    jointWindow: true,
  });

  // Both Day-0 close on Early (1 fill) and Day-1 open on Late (1 fill) must be counted
  assert.equal(synth.totalFills, 2);
});

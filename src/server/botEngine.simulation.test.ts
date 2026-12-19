import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { A_ADDR, B_ADDR, C_ADDR, E_ADDR } from '../engine/copyLogic';
import { HyperliquidCopyEngine } from './botEngine';

const LEADER = B_ADDR;
const MASTER = '0x' + 'ab'.repeat(20);

type OrderBehavior =
  | { type: 'fill'; fraction?: number; avgPx?: number; gate?: Promise<void> }
  | { type: 'reject'; message?: string }
  | { type: 'throw_before' }
  | { type: 'throw_after'; fraction?: number; avgPx?: number };

class FakeMarket {
  public readonly prices: Record<string, number>;
  public readonly masterPositions = new Map<string, number>();
  public readonly leaderPositions = new Map<string, Map<string, number>>();
  public readonly orders: any[] = [];
  public readonly orderBehaviors: OrderBehavior[] = [];
  public readonly fills: any[] = [];
  public readonly registeredOrders: any[] = [];
  public readonly infoClient: any;
  public readonly exchangeClient: any;
  public spotStables = 5000;
  public failSpotQueries = false;
  public readonly failingPerpDexes = new Set<string>();
  private readonly coinByAsset = new Map<number, string>();
  private readonly assetByCoin = new Map<string, number>();
  private nextOid = 9000;

  constructor(prices: Record<string, number>) {
    this.prices = { ...prices };
    Object.keys(prices).forEach((coin, idx) => {
      this.coinByAsset.set(idx, coin);
      this.assetByCoin.set(coin, idx);
    });

    const getPositions = (user: string): Map<string, number> => {
      if (user.toLowerCase() === MASTER.toLowerCase()) return this.masterPositions;
      const key = user.toLowerCase();
      let positions = this.leaderPositions.get(key);
      if (!positions) {
        positions = new Map<string, number>();
        this.leaderPositions.set(key, positions);
      }
      return positions;
    };

    this.infoClient = {
      allMids: async () => ({ ...this.prices }),
      spotClearinghouseState: async ({ user }: { user: string }) => {
        if (this.failSpotQueries) throw new Error('simulated spot snapshot failure');
        return {
          balances:
            user.toLowerCase() === MASTER.toLowerCase()
              ? [{ coin: 'USDC', total: String(this.spotStables) }]
              : [],
        };
      },
      clearinghouseState: async ({ user, dex }: { user: string; dex?: string }) => {
        if (this.failingPerpDexes.has(dex ?? '')) {
          throw new Error(`simulated clearinghouse failure for dex ${dex ?? 'main'}`);
        }
        const positions = getPositions(user);
        const assetPositions = Array.from(positions.entries())
          .filter(([coin, size]) => {
            if (Math.abs(size) < 1e-12) return false;
            return dex ? coin.startsWith(`${dex}:`) : !coin.includes(':');
          })
          .map(([coin, szi]) => ({
            position: {
              coin,
              szi: String(szi),
              positionValue: String(Math.abs(szi) * (this.prices[coin] ?? 0)),
              unrealizedPnl: '0',
              entryPx: String(this.prices[coin] ?? 0),
              leverage: { value: 10 },
            },
          }));
        return {
          marginSummary: { accountValue: '0' },
          assetPositions,
        };
      },
      userFillsByTime: async ({ user, startTime }: { user: string; startTime?: number }) =>
        user.toLowerCase() === MASTER.toLowerCase()
          ? this.fills.filter((f) => f.time >= Number(startTime ?? 0))
          : [],
      orderStatus: async ({ user, oid }: { user: string; oid: string | number }) => {
        if (user.toLowerCase() !== MASTER.toLowerCase()) return { status: 'unknownOid' };
        const record =
          typeof oid === 'string' && oid.startsWith('0x')
            ? this.registeredOrders.find(
                (o) => String(o.cloid ?? '').toLowerCase() === oid.toLowerCase()
              )
            : this.registeredOrders.find((o) => o.oid === Number(oid));
        if (!record) return { status: 'unknownOid' };
        return {
          status: 'order',
          order: {
            status: record.status,
            statusTimestamp: Date.now(),
            order: {
              coin: record.coin,
              side: record.isBuy ? 'B' : 'A',
              limitPx: String(record.limitPx),
              sz: String(Math.max(0, record.origSz - record.filledSz)),
              oid: record.oid,
              timestamp: record.timestamp,
              origSz: String(record.origSz),
              triggerCondition: '',
              isTrigger: false,
              triggerPx: '0',
              children: [],
              isPositionTpsl: false,
              reduceOnly: record.reduceOnly,
            },
          },
        };
      },
    };

    this.exchangeClient = {
      updateLeverage: async () => ({ status: 'ok' }),
      order: async (payload: any) => {
        const order = payload.orders[0];
        const coin = this.coinByAsset.get(order.a);
        if (!coin) throw new Error(`Unknown asset id ${order.a}`);
        if (
          order.c &&
          this.registeredOrders.some(
            (o) => String(o.cloid ?? '').toLowerCase() === String(order.c).toLowerCase()
          )
        ) {
          this.orders.push({
            coin,
            isBuy: Boolean(order.b),
            limitPx: String(order.p),
            size: Number(order.s),
            reduceOnly: Boolean(order.r),
            cloid: String(order.c),
            behavior: { type: 'duplicate_cloid' },
          });
          return {
            status: 'ok',
            response: {
              data: { statuses: [{ error: 'Client order id already used' }] },
            },
          };
        }
        const behavior = this.orderBehaviors.shift() ?? { type: 'fill', fraction: 1 };
        this.orders.push({
          coin,
          isBuy: Boolean(order.b),
          limitPx: String(order.p),
          size: Number(order.s),
          reduceOnly: Boolean(order.r),
          cloid: order.c ? String(order.c) : undefined,
          behavior,
        });

        if (behavior.type === 'fill' && behavior.gate) await behavior.gate;

        if (behavior.type === 'reject') {
          return {
            status: 'ok',
            response: { data: { statuses: [{ error: behavior.message ?? 'rejected' }] } },
          };
        }
        if (behavior.type === 'throw_before') throw new Error('simulated network failure before acceptance');

        const fraction = behavior.fraction ?? 1;
        const filledSz = Number(order.s) * fraction;
        const avgPx = behavior.avgPx ?? this.prices[coin];
        const oid = this.nextOid++;
        if (filledSz > 0) {
          const signed = (order.b ? 1 : -1) * filledSz;
          this.masterPositions.set(coin, (this.masterPositions.get(coin) ?? 0) + signed);
          this.fills.push({
            coin,
            side: order.b ? 'B' : 'A',
            px: String(avgPx),
            sz: String(filledSz),
            time: Date.now(),
            oid,
            cloid: order.c,
            tid: `sim-fill-${oid}`,
          });
          this.registeredOrders.push({
            cloid: order.c,
            oid,
            coin,
            isBuy: Boolean(order.b),
            limitPx: Number(order.p),
            origSz: Number(order.s),
            filledSz,
            reduceOnly: Boolean(order.r),
            timestamp: Date.now(),
            status: filledSz < Number(order.s) - 1e-12 ? 'canceled' : 'filled',
          });
        }
        if (behavior.type === 'throw_after') {
          throw new Error('simulated timeout after exchange accepted the order');
        }
        if (filledSz <= 0) {
          return {
            status: 'ok',
            response: { data: { statuses: [{ error: 'IOC order did not fill' }] } },
          };
        }
        return {
          status: 'ok',
          response: {
            data: {
              statuses: [
                {
                  filled: {
                    totalSz: String(filledSz),
                    avgPx: String(avgPx),
                    oid,
                    cloid: order.c,
                  },
                },
              ],
            },
          },
        };
      },
    };
  }

  public setLeaderPosition(leader: string, coin: string, size: number): void {
    const key = leader.toLowerCase();
    let positions = this.leaderPositions.get(key);
    if (!positions) {
      positions = new Map<string, number>();
      this.leaderPositions.set(key, positions);
    }
    positions.set(coin, size);
  }

  public assetId(coin: string): number | undefined {
    return this.assetByCoin.get(coin);
  }
}

interface HarnessOptions {
  virtual?: Record<string, number>;
  master?: Record<string, number>;
  ratio?: number;
  prices?: Record<string, number>;
}

function createHarness(options: HarnessOptions = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dashen3-engine-sim-'));
  const originalConsoleLog = console.log;
  console.log = () => {};
  const prices = options.prices ?? { BTC: 100, ETH: 2000, 'xyz:XYZ100': 200 };
  const market = new FakeMarket(prices);
  for (const [coin, size] of Object.entries(options.master ?? {})) {
    market.masterPositions.set(coin, size);
  }
  for (const [coin, size] of Object.entries(options.virtual ?? {})) {
    market.setLeaderPosition(LEADER, coin, 0);
    // Virtual position is our copied exposure; it does not imply the leader
    // still holds the same size. Tests set the leader's live position explicitly.
    void size;
  }

  const engine = new HyperliquidCopyEngine({
    workDir: dir,
    infoClient: market.infoClient,
    exchangeClient: market.exchangeClient,
  });
  const e = wireEngine(engine, market, options);

  return {
    dir,
    market,
    engine,
    e,
    cleanup() {
      console.log = originalConsoleLog;
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function wireEngine(
  engine: HyperliquidCopyEngine,
  market: FakeMarket,
  options: HarnessOptions = {}
): any {
  const e: any = engine;
  e.dryRun = false;
  e.followXyz = true;
  e.masterAddress = MASTER;
  e.agentPrivateKey = '0x' + '11'.repeat(32);
  e.accountAbstractionMode = 'unifiedAccount';
  e.minSessionIngestMs = 0;
  e.symbolConverter = {
    getAssetId: (coin: string) => market.assetId(coin),
    getSzDecimals: () => 2,
  };
  e.liveWeights = {
    [A_ADDR]: 0.3,
    [B_ADDR]: 0.25,
    [C_ADDR]: 0.25,
    [E_ADDR]: 0.2,
  };
  e.liveRatios = { [LEADER]: options.ratio ?? 1 };
  e.leaderLiveEquities = { [LEADER]: 100000 };
  e.leaderLastFetchSuccessMs = { [LEADER]: Date.now() };
  for (const coin of Object.keys(market.prices)) {
    e.coinMaxLeverage.set(coin, 10);
    e.leverageSetCoins.add(coin);
  }
  for (const [coin, size] of Object.entries(options.virtual ?? {})) {
    e.state.virtualPos[LEADER][coin] = size;
  }
  return e;
}

function enqueueFill(e: any, fill: Record<string, unknown>, leader = LEADER): void {
  e.ingestFill(leader, fill, 'ws');
  const key = `${leader}::${fill.coin}`;
  const stale = Date.now() / 1000 - 10;
  e.bufferFirstArrival.set(key, stale);
  e.bufferLastArrival.set(key, stale);
}

test('engine simulation: partial full-close keeps residual and orphan retry flattens it', async () => {
  const h = createHarness({ virtual: { BTC: 1 }, master: { BTC: 1 } });
  try {
    await h.e.refreshMySnapshot(false);
    h.market.orderBehaviors.push({ type: 'fill', fraction: 0.4 });
    enqueueFill(h.e, {
      tid: 'sim-partial-close-1',
      time: Date.now(),
      coin: 'BTC',
      px: 100,
      sz: 1,
      side: 'A',
      dir: 'Close Long',
      startPosition: 1,
    });
    await h.e.flushBatchBuffer();

    assert.equal(h.market.orders.length, 1);
    assert.equal(h.e.state.virtualPos[LEADER].BTC, 0.6);
    assert.equal(h.e.state.pendingDelta[LEADER].BTC, -0.6);
    assert.equal(h.market.masterPositions.get('BTC'), 0.6);
    let audits = h.e.auditStore.getAllRecords();
    assert.equal(audits.at(-1).outcome, 'FILLED');
    assert.equal(audits.at(-1).afterVirtualPos, 0.6);
    assert.equal(audits.at(-1).pendAfter, -0.6);

    h.market.orderBehaviors.push({ type: 'fill', fraction: 1 });
    await h.e.retryOrphanPendingCloses();

    assert.equal(h.market.orders.length, 2);
    assert.equal(h.market.masterPositions.get('BTC'), 0);
    assert.equal(h.e.state.virtualPos[LEADER].BTC, undefined);
    assert.equal(h.e.state.pendingDelta[LEADER].BTC, undefined);
    audits = h.e.auditStore.getAllRecords();
    assert.equal(audits.at(-1).category, 'ORPHAN_CLOSE');
    assert.equal(audits.at(-1).outcome, 'FILLED');
  } finally {
    h.cleanup();
  }
});

test('engine simulation: rejected reversal queues old-close leg and retries after leader flips', async () => {
  const h = createHarness({ virtual: { BTC: 1 }, master: { BTC: 1 } });
  try {
    await h.e.refreshMySnapshot(false);
    h.market.setLeaderPosition(LEADER, 'BTC', -1);
    h.market.orderBehaviors.push({ type: 'reject', message: 'simulated IOC rejection' });
    enqueueFill(h.e, {
      tid: 'sim-reversal-1',
      time: Date.now(),
      coin: 'BTC',
      px: 100,
      sz: 2,
      side: 'A',
      dir: 'Long > Short',
      startPosition: 1,
    });
    await h.e.flushBatchBuffer();

    assert.equal(h.market.orders.length, 1);
    assert.equal(h.e.state.virtualPos[LEADER].BTC, 1);
    assert.equal(h.e.state.pendingDelta[LEADER].BTC, -1);
    assert.equal(h.market.masterPositions.get('BTC'), 1);
    let audit = h.e.auditStore.getAllRecords().at(-1);
    assert.equal(audit.outcome, 'REJECTED');
    assert.match(audit.myActionLabel, /旧仓待补平/);

    h.market.orderBehaviors.push({ type: 'fill', fraction: 1 });
    await h.e.retryOrphanPendingCloses();

    assert.equal(h.market.orders.length, 2);
    assert.equal(h.market.masterPositions.get('BTC'), 0);
    assert.equal(h.e.state.virtualPos[LEADER].BTC, undefined);
    assert.equal(h.e.state.pendingDelta[LEADER].BTC, undefined);
    audit = h.e.auditStore.getAllRecords().at(-1);
    assert.equal(audit.category, 'ORPHAN_CLOSE');
    assert.equal(audit.outcome, 'FILLED');
  } finally {
    h.cleanup();
  }
});

test('engine simulation: startup ledger mismatch persists a global new-risk pause', async () => {
  const h = createHarness({ master: { BTC: 0.5 } });
  try {
    await h.e.refreshMySnapshot(false);
    h.e.reconcileOnStartup();

    assert.equal(h.e.state.globalManualPause, true);
    assert.match(h.e.state.globalPauseReason, /启动对账发现 1 个币种账实不一致/);
    assert.equal(h.e.isOpenBlocked(LEADER), true);
    assert.equal(fs.existsSync(path.join(h.dir, 'copy_state_live.json')), true);
    assert.equal(h.market.orders.length, 0);
  } finally {
    h.cleanup();
  }
});

test('engine simulation: timeout after exchange acceptance is reconciled from actual fills', async () => {
  const h = createHarness();
  try {
    await h.e.refreshMySnapshot(false);
    h.market.orderBehaviors.push({ type: 'throw_after', fraction: 0.4 });
    enqueueFill(h.e, {
      tid: 'sim-timeout-filled-1',
      time: Date.now(),
      coin: 'BTC',
      px: 100,
      sz: 1,
      side: 'B',
      dir: 'Open Long',
      startPosition: 0,
    });
    await h.e.flushBatchBuffer();

    assert.equal(h.market.orders.length, 1);
    assert.match(String(h.market.orders[0].cloid), /^0x[0-9a-f]{32}$/);
    assert.equal(h.market.fills.length, 1);
    assert.equal(h.market.masterPositions.get('BTC'), 0.4);
    assert.equal(h.e.state.virtualPos[LEADER].BTC, 0.4);
    assert.equal(h.e.state.pendingDelta[LEADER].BTC, 0.6);
    assert.equal(h.e.state.globalManualPause, false);
    const audit = h.e.auditStore.getAllRecords().at(-1);
    assert.equal(audit.outcome, 'FILLED');
    assert.equal(audit.myFilledSz, 0.4);
    assert.match(audit.reason, /IOC 实盘成交 0.4\/1/);
  } finally {
    h.cleanup();
  }
});

test('engine simulation: unknown order outcome fails closed without inventing a fill', async () => {
  const h = createHarness();
  try {
    await h.e.refreshMySnapshot(false);
    h.market.orderBehaviors.push({ type: 'throw_before' });
    enqueueFill(h.e, {
      tid: 'sim-timeout-unknown-1',
      time: Date.now(),
      coin: 'BTC',
      px: 100,
      sz: 1,
      side: 'B',
      dir: 'Open Long',
      startPosition: 0,
    });
    await h.e.flushBatchBuffer();

    assert.equal(h.market.orders.length, 1);
    assert.equal(h.market.fills.length, 0);
    assert.equal(h.market.masterPositions.get('BTC'), undefined);
    assert.equal(h.e.state.virtualPos[LEADER].BTC, undefined);
    assert.equal(h.e.state.pendingDelta[LEADER].BTC, undefined);
    assert.equal(h.e.state.globalManualPause, true);
    assert.match(h.e.state.globalPauseReason, /订单结果未知 BTC cloid=0x/);
    const audit = h.e.auditStore.getAllRecords().at(-1);
    assert.equal(audit.outcome, 'ERROR');
    assert.match(audit.myActionLabel, /结果未知，已暂停/);

    // While an order outcome is unresolved, no further automated orders are sent.
    enqueueFill(h.e, {
      tid: 'sim-timeout-unknown-blocked-2',
      time: Date.now(),
      coin: 'ETH',
      px: 2000,
      sz: 1,
      side: 'B',
      dir: 'Open Long',
      startPosition: 0,
    });
    await h.e.flushBatchBuffer();
    await h.e.retryOrphanPendingCloses();
    assert.equal(h.market.orders.length, 1);
    assert.equal(h.market.fills.length, 0);
  } finally {
    h.cleanup();
  }
});

test('engine simulation: restart before state save reuses cloid and does not double-fill', async () => {
  const h = createHarness();
  try {
    await h.e.refreshMySnapshot(false);
    h.market.orderBehaviors.push({ type: 'throw_after', fraction: 1 });
    const originalFill = {
      tid: 'sim-restart-idempotent-1',
      time: Date.now(),
      coin: 'BTC',
      px: 100,
      sz: 1,
      side: 'B',
      dir: 'Open Long',
      startPosition: 0,
    };
    enqueueFill(h.e, originalFill);
    await h.e.flushBatchBuffer();

    assert.equal(h.market.orders.length, 1);
    assert.equal(h.market.fills.length, 1);
    assert.equal(h.market.masterPositions.get('BTC'), 1);
    assert.equal(h.e.state.virtualPos[LEADER].BTC, 1);

    // Simulate a crash after the exchange filled the order but before state
    // persistence. The fresh process has no processedTids/virtualPos for it.
    fs.rmSync(path.join(h.dir, 'copy_state_live.json'), { force: true });
    const engine2 = new HyperliquidCopyEngine({
      workDir: h.dir,
      infoClient: h.market.infoClient,
      exchangeClient: h.market.exchangeClient,
    });
    const e2 = wireEngine(engine2, h.market);
    await e2.refreshMySnapshot(false);
    enqueueFill(e2, { ...originalFill, time: Date.now() });
    await e2.flushBatchBuffer();

    assert.equal(h.market.orders.length, 2);
    assert.equal(h.market.orders[1].cloid, h.market.orders[0].cloid);
    assert.equal(h.market.orders[1].behavior.type, 'duplicate_cloid');
    assert.equal(h.market.fills.length, 1, 'must not create a second real fill');
    assert.equal(h.market.masterPositions.get('BTC'), 1);
    assert.equal(e2.state.virtualPos[LEADER].BTC, 1);
    assert.equal(e2.state.pendingDelta[LEADER]?.BTC, undefined);
    const audit = e2.auditStore.getAllRecords().at(-1);
    assert.equal(audit.outcome, 'FILLED');
    assert.equal(audit.myFilledSz, 1);
  } finally {
    h.cleanup();
  }
});

test('engine simulation: continuous reconciliation detects on-chain drift and pauses new risk', async () => {
  const h = createHarness({ virtual: { BTC: 1 }, master: { BTC: 1 } });
  try {
    await h.e.refreshMySnapshot(false);
    h.market.masterPositions.set('BTC', 0.2);
    await new Promise((resolve) => setTimeout(resolve, 2));
    await h.e.reconcileLiveLedgerNow('持续对账');

    assert.equal(h.e.state.globalManualPause, true);
    assert.match(h.e.state.globalPauseReason, /持续对账发现 1 个币种账实不一致/);
    assert.equal(h.e.isOpenBlocked(LEADER), true);
    assert.notEqual(h.e.lastReconciliationSignature, '');

    // Even after the real position matches again, resuming new risk stays an
    // explicit operator action; reconciliation only clears its alert signature.
    h.market.masterPositions.set('BTC', 1);
    await new Promise((resolve) => setTimeout(resolve, 2));
    await h.e.reconcileLiveLedgerNow('持续对账');
    assert.equal(h.e.state.globalManualPause, true);
    assert.equal(h.e.lastReconciliationSignature, '');
    assert.equal(h.market.orders.length, 0);
  } finally {
    h.cleanup();
  }
});

test('engine simulation: changing weights with kept old positions pauses new risk', async () => {
  const h = createHarness({ virtual: { BTC: 1 }, master: { BTC: 1 } });
  try {
    await h.e.refreshMySnapshot(false);
    h.e.connectWebSocket = async () => {};
    h.e.refreshAll = async () => {};
    await h.engine.updateLeaders([
      { address: A_ADDR, name: 'A', weightPct: 20 },
      { address: B_ADDR, name: 'B', weightPct: 35 },
      { address: C_ADDR, name: 'C', weightPct: 25 },
      { address: E_ADDR, name: 'E', weightPct: 20 },
    ]);

    assert.equal(h.e.state.globalManualPause, true);
    assert.match(h.e.state.globalPauseReason, /权重配置已变更/);
    assert.equal(h.e.state.virtualPos[LEADER].BTC, 1);
    assert.equal(h.market.orders.length, 0);
  } finally {
    h.cleanup();
  }
});

test('engine simulation: missed 09:00 report window is caught up later the same day', async () => {
  const h = createHarness();
  try {
    let generated = 0;
    let savedReports: any[] = [];
    h.e.generateAndSendDailyReport = async () => {
      generated += 1;
      h.e.state.lastHeartbeatDate = '2026-12-19';
      savedReports = [{ id: 'daily-2026-12-19' }];
      return {};
    };
    h.e.auditStore.getDailyReports = () => savedReports;
    // Simulate a stale marker left by an earlier failed save: the archive is
    // empty, so catch-up must still regenerate instead of trusting the marker.
    h.e.state.lastHeartbeatDate = '2026-12-19';

    await h.e.checkDailyHeartbeat(new Date('2026-12-19T08:30:00+08:00'));
    assert.equal(generated, 0);
    await h.e.checkDailyHeartbeat(new Date('2026-12-19T11:05:00+08:00'));
    assert.equal(generated, 1);
    await h.e.checkDailyHeartbeat(new Date('2026-12-19T11:06:00+08:00'));
    assert.equal(generated, 1);
  } finally {
    h.cleanup();
  }
});

test('engine simulation: closing one leader nets correctly against an opposite leader position', async () => {
  const h = createHarness({ virtual: { BTC: 1 }, master: { BTC: 0.5 } });
  try {
    h.e.state.virtualPos[A_ADDR].BTC = -0.5;
    h.e.liveRatios[A_ADDR] = 1;
    h.e.leaderLiveEquities[A_ADDR] = 100000;
    h.market.setLeaderPosition(LEADER, 'BTC', 0);
    await h.e.refreshMySnapshot(false);
    h.market.orderBehaviors.push({ type: 'fill', fraction: 1 });
    enqueueFill(h.e, {
      tid: 'sim-multi-leader-net-1',
      time: Date.now(),
      coin: 'BTC',
      px: 100,
      sz: 1,
      side: 'A',
      dir: 'Close Long',
      startPosition: 1,
    });
    await h.e.flushBatchBuffer();

    assert.equal(h.market.orders.length, 1);
    assert.equal(h.market.orders[0].size, 1);
    assert.equal(h.market.orders[0].isBuy, false);
    assert.equal(h.market.orders[0].reduceOnly, false);
    assert.equal(h.market.masterPositions.get('BTC'), -0.5);
    assert.equal(h.e.state.virtualPos[LEADER].BTC, undefined);
    assert.equal(h.e.state.virtualPos[A_ADDR].BTC, -0.5);
    assert.equal(h.e.state.pendingDelta[LEADER].BTC, undefined);
    const audit = h.e.auditStore.getAllRecords().at(-1);
    assert.equal(audit.outcome, 'FILLED');
    assert.equal(audit.afterVirtualPos, 0);
  } finally {
    h.cleanup();
  }
});

test('engine simulation: emergency close partial fill keeps residual attribution and pauses', async () => {
  const h = createHarness({ virtual: { BTC: 1 }, master: { BTC: 1 } });
  try {
    await h.e.refreshMySnapshot(false);
    h.market.orderBehaviors.push({ type: 'fill', fraction: 0.4 });
    await assert.rejects(() => h.engine.emergencyCloseAll(), /部分仓位未能立即全平/);

    assert.equal(h.market.orders.length, 1);
    assert.equal(h.market.masterPositions.get('BTC'), 0.6);
    assert.equal(h.e.state.virtualPos[LEADER].BTC, 0.6);
    assert.equal(h.e.state.pendingDelta[LEADER].BTC, undefined);
    assert.equal(h.e.state.globalManualPause, true);
    assert.match(h.e.state.globalPauseReason, /紧急全平未完全成功/);
    const audit = h.e.auditStore.getAllRecords().at(-1);
    assert.equal(audit.category, 'EMERGENCY_CLOSE');
    assert.equal(audit.afterVirtualPos, 0.6);
    assert.equal(audit.myFilledSz, 0.4);
    assert.match(audit.myActionLabel, /部分成交待人工处理/);
  } finally {
    h.cleanup();
  }
});

test('engine simulation: incomplete account snapshot blocks new risk until fresh data returns', async () => {
  const h = createHarness();
  try {
    h.market.failSpotQueries = true;
    await h.e.refreshMySnapshot(false);
    assert.equal(h.e.accountSnapshotComplete, false);

    enqueueFill(h.e, {
      tid: 'sim-stale-snapshot-blocked-1',
      time: Date.now(),
      coin: 'BTC',
      px: 100,
      sz: 1,
      side: 'B',
      dir: 'Open Long',
      startPosition: 0,
    });
    await h.e.flushBatchBuffer();

    assert.equal(h.market.orders.length, 0, 'stale spot data must not authorize risk');
    const skipped = h.e.auditStore.getAllRecords().at(-1);
    assert.equal(skipped.outcome, 'SKIPPED_RISK');
    assert.match(skipped.myActionLabel, /账户快照不完整/);

    // After data sources recover, a fresh snapshot permits normal execution.
    h.market.failSpotQueries = false;
    await new Promise((resolve) => setTimeout(resolve, 2));
    await h.e.refreshMySnapshot(false);
    assert.equal(h.e.accountSnapshotComplete, true);
    h.market.orderBehaviors.push({ type: 'fill', fraction: 1 });
    enqueueFill(h.e, {
      tid: 'sim-stale-snapshot-recovered-2',
      time: Date.now(),
      coin: 'ETH',
      px: 2000,
      sz: 1,
      side: 'B',
      dir: 'Open Long',
      startPosition: 0,
    });
    await h.e.flushBatchBuffer();
    assert.equal(h.market.orders.length, 1);
    assert.equal(h.market.masterPositions.get('ETH'), 1);
  } finally {
    h.cleanup();
  }
});

test('engine simulation: partial perp DEX snapshot failure blocks new risk', async () => {
  const h = createHarness();
  try {
    h.market.failingPerpDexes.add('xyz');
    await h.e.refreshMySnapshot(false);
    assert.equal(h.e.accountSnapshotComplete, false);
    enqueueFill(h.e, {
      tid: 'sim-partial-dex-snapshot-blocked-1',
      time: Date.now(),
      coin: 'BTC',
      px: 100,
      sz: 1,
      side: 'A',
      dir: 'Open Short',
      startPosition: 0,
    });
    await h.e.flushBatchBuffer();
    assert.equal(h.market.orders.length, 0);
    const skipped = h.e.auditStore.getAllRecords().at(-1);
    assert.equal(skipped.outcome, 'SKIPPED_RISK');
    assert.match(skipped.reason, /任一永续 DEX 仓位刷新失败/);
  } finally {
    h.cleanup();
  }
});

test('engine simulation: stale or failed leader NAV data blocks new opens but recovers on success', async () => {
  const h = createHarness();
  try {
    h.e.leaderLastFetchSuccessMs[LEADER] = Date.now() - 181_000;
    assert.equal(h.e.isOpenBlocked(LEADER), true);
    assert.match(h.e.getLeaderDataGuardReason(LEADER), /超过 3 分钟未成功刷新/);

    enqueueFill(h.e, {
      tid: 'sim-stale-leader-blocked-1',
      time: Date.now(),
      coin: 'BTC',
      px: 100,
      sz: 1,
      side: 'B',
      dir: 'Open Long',
      startPosition: 0,
    });
    await h.e.flushBatchBuffer();
    assert.equal(h.market.orders.length, 0);
    let audit = h.e.auditStore.getAllRecords().at(-1);
    assert.equal(audit.outcome, 'SKIPPED_PAUSED');
    assert.match(audit.reason, /大神净值数据超过 3 分钟未成功刷新/);

    h.e.leaderLastFetchSuccessMs[LEADER] = Date.now();
    h.e.leaderFetchErrors[LEADER] = 'simulated leader API failure';
    assert.equal(h.e.isOpenBlocked(LEADER), true);
    assert.match(h.e.getLeaderDataGuardReason(LEADER), /大神数据刷新失败/);
    enqueueFill(h.e, {
      tid: 'sim-failed-leader-blocked-2',
      time: Date.now(),
      coin: 'ETH',
      px: 2000,
      sz: 1,
      side: 'B',
      dir: 'Open Long',
      startPosition: 0,
    });
    await h.e.flushBatchBuffer();
    assert.equal(h.market.orders.length, 0);
    audit = h.e.auditStore.getAllRecords().at(-1);
    assert.equal(audit.outcome, 'SKIPPED_PAUSED');
    assert.match(audit.reason, /大神数据刷新失败/);

    // A fresh successful NAV snapshot clears the guard for subsequent fills.
    h.e.leaderFetchErrors[LEADER] = null;
    h.e.leaderLastFetchSuccessMs[LEADER] = Date.now();
    h.market.orderBehaviors.push({ type: 'fill', fraction: 1 });
    enqueueFill(h.e, {
      tid: 'sim-fresh-leader-allowed-3',
      time: Date.now(),
      coin: 'BTC',
      px: 100,
      sz: 1,
      side: 'B',
      dir: 'Open Long',
      startPosition: 0,
    });
    await h.e.flushBatchBuffer();
    assert.equal(h.market.orders.length, 1);
    assert.equal(h.market.masterPositions.get('BTC'), 1);
  } finally {
    h.cleanup();
  }
});

test('engine snapshot exposes the latest backend restart time in Beijing time', () => {
  const h = createHarness();
  try {
    const expectedStartMs = Date.parse('2026-12-19T14:40:05+08:00');
    h.e.startTimeMs = expectedStartMs;
    const snapshot = h.engine.getStatusSnapshot();
    assert.equal(snapshot.lastRestartAtMs, expectedStartMs);
    assert.equal(snapshot.lastRestartAt, '2026-12-19 14:40:05');
    assert.match(snapshot.uptime, /\d+小时/);
  } finally {
    h.cleanup();
  }
});

test('engine simulation: unresolved duplicate cloid fails closed and pauses new risk', async () => {
  const h = createHarness();
  try {
    const orderKey = 'duplicate-unresolved';
    const cloid = `0x${createHash('sha256').update(orderKey).digest('hex').slice(0, 32)}`;
    h.market.registeredOrders.push({
      cloid,
      oid: 77777,
      coin: 'BTC',
      isBuy: true,
      limitPx: 100,
      origSz: 1,
      filledSz: 0,
      reduceOnly: false,
      timestamp: Date.now(),
      status: 'open',
    });
    const result = await h.e.executeTrade('BTC', true, 1, 100, false, 0, orderKey);
    assert.equal(result.outcome, 'ERROR');
    assert.equal(result.statusLabel, 'outcome_unknown');
    assert.equal(h.e.state.globalManualPause, true);
    assert.match(h.e.state.globalPauseReason, /订单结果未知 BTC cloid=0x/);
    assert.equal(h.market.masterPositions.get('BTC') ?? 0, 0);
    assert.equal(h.e.state.virtualPos[LEADER]?.BTC, undefined);
    assert.equal(h.market.fills.length, 0);
  } finally {
    h.cleanup();
  }
});

test('engine simulation: partial full-close from a flat net account keeps copied residual attribution', async () => {
  const h = createHarness();
  try {
    // A is long 10, B is short 10: the master net position is flat before A's
    // close. Closing A must sell 10, and a partial sell of 4 leaves master -4.
    h.e.liveRatios[A_ADDR] = 1;
    h.e.leaderLiveEquities[A_ADDR] = 100000;
    h.e.leaderLastFetchSuccessMs[A_ADDR] = Date.now();
    h.e.state.virtualPos[A_ADDR].BTC = 10;
    h.e.state.virtualPos[LEADER].BTC = -10;
    h.market.orderBehaviors.push({ type: 'fill', fraction: 0.4 });
    enqueueFill(
      h.e,
      {
        tid: 'sim-offset-partial-close-1',
        time: Date.now(),
        coin: 'BTC',
        px: 100,
        sz: 10,
        side: 'A',
        dir: 'Close Long',
        startPosition: 10,
      },
      A_ADDR
    );
    await h.e.flushBatchBuffer();
    assert.equal(h.market.orders.length, 1);
    assert.equal(h.market.orders[0].isBuy, false);
    assert.equal(h.market.masterPositions.get('BTC'), -4);
    assert.equal(h.e.state.virtualPos[A_ADDR].BTC, 6);
    assert.equal(h.e.state.pendingDelta[A_ADDR].BTC, -6);
    assert.equal(h.e.state.virtualPos[LEADER].BTC, -10);
    assert.equal(h.e.auditStore.getAllRecords().at(-1).afterVirtualPos, 6);
  } finally {
    h.cleanup();
  }
});

test('engine simulation: emergency close refuses incomplete snapshots and clears orphan seeds on success', async () => {
  const h = createHarness({ virtual: { BTC: 1 }, master: { BTC: 1 } });
  try {
    await h.e.refreshMySnapshot(false);
    h.market.failSpotQueries = true;
    await assert.rejects(() => h.e.emergencyCloseAll(), /快照不完整/);
    assert.equal(h.market.orders.length, 0);
    assert.equal(h.e.state.virtualPos[LEADER].BTC, 1);
    assert.equal(h.e.state.globalManualPause, true);
    h.market.failSpotQueries = false;
    await h.e.refreshMySnapshot(false);
    h.e.state.orderClientIds[`orphan:${LEADER}:BTC`] = 'legacy-seed';
    await h.e.emergencyCloseAll();
    assert.equal(h.market.orders.length, 1);
    assert.equal(h.market.masterPositions.get('BTC') ?? 0, 0);
    assert.equal(h.e.state.virtualPos[LEADER].BTC, undefined);
    assert.equal(Object.keys(h.e.state.orderClientIds).length, 0);
  } finally {
    h.cleanup();
  }
});

test('engine simulation: emergency close waits for an in-flight fill and the fill is still booked', async () => {
  const h = createHarness({ virtual: { BTC: 1 }, master: { BTC: 1 } });
  try {
    let releaseFill!: () => void;
    const fillGate = new Promise<void>((resolve) => {
      releaseFill = resolve;
    });
    h.market.orderBehaviors.push({ type: 'fill', fraction: 1, gate: fillGate });
    enqueueFill(h.e, {
      tid: 'sim-inflight-emergency-close-1',
      time: Date.now(),
      coin: 'BTC',
      px: 100,
      sz: 1,
      side: 'A',
      dir: 'Close Long',
      startPosition: 1,
    });
    const flushPromise = h.e.flushBatchBuffer();
    while (h.market.orders.length === 0) await new Promise((resolve) => setTimeout(resolve, 1));
    const epochBefore = h.e.stateEpoch;
    const emergencyPromise = h.e.emergencyCloseAll();
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(h.e.stateEpoch, epochBefore, 'emergency must wait before invalidating in-flight work');
    assert.equal(h.market.orders.length, 1, 'emergency must not submit a second order while fill is in flight');
    releaseFill();
    await flushPromise;
    await emergencyPromise;
    assert.equal(h.market.masterPositions.get('BTC') ?? 0, 0);
    assert.equal(h.e.auditStore.getAllRecords().at(-1)?.outcome, 'FILLED');
    assert.equal(
      h.e.state.processedTids[`${LEADER.toLowerCase()}:sim-inflight-emergency-close-1`] !== undefined,
      true
    );
    assert.equal(h.e.state.virtualPos[LEADER].BTC, undefined);
  } finally {
    h.cleanup();
  }
});

test('engine simulation: runtime settings persist atomically and invalid updates change nothing', async () => {
  const h = createHarness();
  try {
    const settingsFile = path.join(h.dir, 'runtime_settings.json');
    await h.e.updateSettings({
      tgBotToken: 'test-only-token',
      tgChatId: '12345',
      notifyWebhookUrl: 'https://example.com/hook',
      followXyz: true,
    });
    assert.equal(fs.existsSync(settingsFile), true);
    const saved = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    assert.equal(saved.tgBotToken, 'test-only-token');
    assert.equal(saved.tgChatId, '12345');
    assert.equal(saved.notifyWebhookUrl, 'https://example.com/hook');

    const dryBefore = h.e.dryRun;
    const followBefore = h.e.followXyz;
    await assert.rejects(
      () =>
        h.e.updateSettings({
          dryRun: true,
          followXyz: false,
          notifyWebhookUrl: 'ftp://example.com/not-allowed',
        }),
      /Webhook/
    );
    assert.equal(h.e.dryRun, dryBefore, 'failed validation must not partially switch mode');
    assert.equal(h.e.followXyz, followBefore, 'failed validation must not partially change XYZ');
    assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).tgBotToken, 'test-only-token');
  } finally {
    h.cleanup();
  }
});

test('engine simulation: persisted runtime settings override environment defaults on restart', () => {
  const h = createHarness();
  const previousDryRun = process.env.DRY_RUN;
  try {
    fs.writeFileSync(
      path.join(h.dir, 'runtime_settings.json'),
      JSON.stringify({
        version: 1,
        dryRun: true,
        followXyz: false,
        notifyWebhookUrl: '',
        tgBotToken: '',
        tgChatId: '',
        updatedAtMs: Date.now(),
      })
    );
    process.env.DRY_RUN = 'false';
    const reopened: any = new HyperliquidCopyEngine({
      workDir: h.dir,
      infoClient: h.market.infoClient,
      exchangeClient: h.market.exchangeClient,
    });
    assert.equal(reopened.dryRun, true);
    assert.equal(reopened.followXyz, false);
  } finally {
    if (previousDryRun === undefined) delete process.env.DRY_RUN;
    else process.env.DRY_RUN = previousDryRun;
    h.cleanup();
  }
});

test('engine simulation: state is wallet-bound and clearing a wallet archives the ledger', async () => {
  const h = createHarness();
  try {
    h.e.state.virtualPos[LEADER].BTC = 1;
    h.e.state.pendingDelta[LEADER].BTC = -1;
    assert.equal(h.e.saveState(), true);
    const saved = JSON.parse(fs.readFileSync(path.join(h.dir, 'copy_state_live.json'), 'utf8'));
    assert.equal(saved.ownerAddress, MASTER.toLowerCase());
    assert.equal(saved.stateMode, 'LIVE');

    h.e.masterAddress = '0x' + 'cd'.repeat(20);
    h.e.loadState();
    assert.equal(h.e.state.virtualPos[LEADER]?.BTC, undefined);

    h.e.masterAddress = MASTER;
    h.e.loadState();
    h.e.state.virtualPos[LEADER].BTC = 1;
    h.e.state.pendingDelta[LEADER].BTC = -1;
    assert.equal(h.e.saveState(), true);
    await h.e.configureWallet({ clear: true });
    assert.equal(h.e.state.virtualPos[LEADER]?.BTC, undefined);
    assert.equal(fs.existsSync(path.join(h.dir, 'copy_state_live.json')), false);
    const archived = fs.readdirSync(path.join(h.dir, '.cache', 'state-archive'));
    assert.equal(archived.some((name) => name.startsWith('copy_state_live.json.cleared.')), true);
  } finally {
    h.cleanup();
  }
});

test('engine simulation: state write failure blocks new risk and clears after recovery', () => {
  const h = createHarness();
  try {
    const originalPathFn = h.e.getStateFilePath.bind(h.e);
    h.e.getStateFilePath = () => path.join(h.dir, 'missing-parent', 'state.json');
    assert.equal(h.e.saveState(), false);
    assert.equal(h.e.statePersistenceFailed, true);
    assert.equal(h.e.isOpenBlocked(LEADER), true);
    assert.equal(h.e.getStatusSnapshot().leaders.find((l: any) => l.address === LEADER).pauseReason, '状态持久化失败，暂停新开仓');

    h.e.getStateFilePath = originalPathFn;
    assert.equal(h.e.saveState(), true);
    assert.equal(h.e.statePersistenceFailed, false);
    assert.equal(h.e.isOpenBlocked(LEADER), false);
  } finally {
    h.cleanup();
  }
});

test('engine simulation: notification channel failures are truthful and do not set success cooldown', async () => {
  const h = createHarness();
  const originalFetch = globalThis.fetch;
  let calls = 0;
  try {
    h.e.notifyWebhookUrl = 'https://example.com/hook';
    h.e.tgBotToken = 'secret-test-token';
    h.e.tgChatId = '42';
    globalThis.fetch = (async (input: any) => {
      calls++;
      if (String(input).includes('api.telegram.org')) {
        return new Response(JSON.stringify({ ok: false, description: 'Unauthorized' }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ errcode: 310000, errmsg: 'bad webhook' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    const failed = await h.e.sendPhoneNotify('hello', 'alert', 60);
    assert.equal(failed.length, 2);
    assert.equal(failed.every((r: any) => r.delivered === false), true);
    assert.equal(failed.some((r: any) => String(r.error).includes('secret-test-token')), false);
    await h.e.sendPhoneNotify('hello', 'alert', 60);
    assert.equal(calls, 4, 'failed delivery must be retryable rather than treated as sent');

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ok: true, errcode: 0, code: 0 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;
    const ok = await h.e.sendPhoneNotify('hello', 'alert', 60);
    assert.equal(ok.length, 2);
    assert.equal(ok.every((r: any) => r.delivered === true), true);
    const suppressed = await h.e.sendPhoneNotify('hello', 'alert', 60);
    assert.equal(suppressed.length, 0);
  } finally {
    globalThis.fetch = originalFetch;
    h.cleanup();
  }
});

test('engine simulation: daily report records notification failure and manual trigger is single-flight', async () => {
  const h = createHarness();
  const originalFetch = globalThis.fetch;
  try {
    h.e.notifyWebhookUrl = 'https://example.com/hook';
    h.e.refreshAll = async () => undefined;
    h.e.getSyncedLeaderFillsMap = async () => new Map();
    let releaseFetch!: () => void;
    let fetchCalled = false;
    globalThis.fetch = (async () => {
      fetchCalled = true;
      return await new Promise<Response>((resolve) => {
        releaseFetch = () => resolve(new Response('{"ok":false}', { status: 500 }));
      });
    }) as typeof fetch;
    const first = h.e.generateAndSendDailyReport(true);
    while (!fetchCalled) await new Promise((resolve) => setTimeout(resolve, 1));
    await assert.rejects(() => h.e.generateAndSendDailyReport(true), /正在生成/);
    releaseFetch();
    const report = await first;
    assert.equal(report.notifiedChannels.delivered, false);
    assert.equal(report.notifiedChannels.telegram, false);
    assert.equal(report.notifiedChannels.webhook, false);
    assert.equal(report.notifiedChannels.results[0].httpStatus, 500);
    assert.match(report.notifiedChannels.message, /外部通知发送未完全成功/);
    const stored = h.e.auditStore.getDailyReports().find((r: any) => r.id === report.id);
    assert.equal(stored.notifiedChannels.delivered, false);
  } finally {
    globalThis.fetch = originalFetch;
    h.cleanup();
  }
});

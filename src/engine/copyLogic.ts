export interface LeaderConfig {
  address: string;
  name: string;
  triWeight: number; // 4-core target weight (kept as triWeight / multiWeight for full compatibility)
  dualWeight: number; // Defensive / middle tier weight
  initEquity: number;
}

export const A_ADDR = '0x2312171890250347dbf1b082bdf7950504909e92';
export const B_ADDR = '0x7f1e97d8eb3ddb8659cb59d611becc438f89b7a2';
export const C_ADDR = '0xd46979f07f5d1e86ae2dcc5e6e0f3af5fe270471';
export const E_ADDR = '0xf04ac903c91a028c9a6de6dcb86875920f02206c';
export const ANCHOR_ADDR = A_ADDR;

// Backwards compatibility aliases
export const L15_ADDR = C_ADDR;
export const L7_ADDR = E_ADDR;

export const LEADERS: Record<string, LeaderConfig> = {
  [A_ADDR]: {
    address: A_ADDR,
    name: '【稳健底仓】A_3.3年均衡猎手',
    triWeight: 0.30,
    dualWeight: 0.33,
    initEquity: 693337.0,
  },
  [B_ADDR]: {
    address: B_ADDR,
    name: '【宏观空头】B_加密大空头',
    triWeight: 0.25,
    dualWeight: 0.34,
    initEquity: 836678.0,
  },
  [C_ADDR]: {
    address: C_ADDR,
    name: '【震荡常青】C_短波段减震器',
    triWeight: 0.25,
    dualWeight: 0.33,
    initEquity: 122137.0,
  },
  [E_ADDR]: {
    address: E_ADDR,
    name: '【美股特种】E_美股科技爆发核',
    triWeight: 0.20,
    dualWeight: 0.00,
    initEquity: 74736.0,
  },
};

export const ENGINE_CONSTANTS = {
  ENTER_DUAL_EQUITY: 500.0,
  EXIT_DUAL_EQUITY: 450.0,
  ENTER_TRI_EQUITY: 1200.0,
  EXIT_TRI_EQUITY: 1000.0,
  ENTER_MULTI_EQUITY: 1200.0,
  EXIT_MULTI_EQUITY: 1000.0,
  FOLLOW_XYZ: true,
  MAX_ORDER_LEVERAGE: 10,
  MAX_ACCOUNT_LEVERAGE: 11.0,
  LEADER_MIN_EQUITY: 30000.0,
  MAX_RATIO_MULT: 1.5,
  PAUSE_ON_BIG_DEPOSIT: true,
  MAX_OPENS_PER_HOUR: 15,
  MAX_SINGLE_ORDER_MULT: 4.0,
  BATCH_WINDOW_SEC: 0.5,
  DEBOUNCE_IDLE_SEC: 1.5,
  MAX_BATCH_WINDOW_SEC: 4.0,
  MAX_VWAP_DEVIATION: 0.012,
  REST_POLL_SEC: 12.0,
  MAX_RESTART_BACKFILL_MS: 900000,
  MIN_ORDER_USD: 10.5,
  SLIPPAGE: 0.01,
};

export const STRATEGY_PROFILE = {
  TITLE: '2,000 U 4核全天候旗舰舰队 (零短板最优配比)',
  ALLOCATION_BADGE: '30% A + 25% B + 25% C + 20% E',
  CAPITAL_SPLIT_SUMMARY: '2,000 U 起配（$600 A + $500 B + $500 C + $400 E）',
  ANNUAL_RETURN_PCT: 354.3,
  MAX_MONTHLY_DRAWDOWN_PCT: 8.7,
  MONTHLY_WIN_RATE_PCT: 78.6,
  FILL_PASS_RATE_PCT: 98.9, // A: 100%, B: 98.5%, C: 100%, E: 97.0%
  EST_MONTHLY_FEE_USD: 24.5,
  TARGET_CAPITAL_USD: 2000,
  STAGE1_EQUITY_USD: 3000,
  STAGE1_WITHDRAW_USD: 1000,
  STAGE2_EQUITY_USD: 4000,
  STAGE2_WITHDRAW_USD: 1000,
};

export interface WithdrawalMilestoneState {
  stage: 'unconfigured' | 'building' | 'stage1_ready' | 'stage2_ready';
  label: string;
  nextTargetUsd: number | null;
  progressPct: number;
  recommendedWithdrawUsd: number;
}

export function getWithdrawalMilestoneState(equity: number | null): WithdrawalMilestoneState {
  if (equity === null || !Number.isFinite(equity)) {
    return {
      stage: 'unconfigured',
      label: '待连接主地址后实时追踪 $3,000 / $4,000 出金里程碑',
      nextTargetUsd: STRATEGY_PROFILE.STAGE1_EQUITY_USD,
      progressPct: 0,
      recommendedWithdrawUsd: 0,
    };
  }
  if (equity >= STRATEGY_PROFILE.STAGE2_EQUITY_USD) {
    return {
      stage: 'stage2_ready',
      label: '已达 $4,000 终极里程碑：建议手动再提 $1,000（累计已提 $2,000，100% 完全回收初始本金，纯利润无压力复利）',
      nextTargetUsd: null,
      progressPct: 100,
      recommendedWithdrawUsd: STRATEGY_PROFILE.STAGE2_WITHDRAW_USD,
    };
  }
  if (equity >= STRATEGY_PROFILE.STAGE1_EQUITY_USD) {
    const pct = Math.min(
      100,
      Math.max(
        0,
        ((equity - STRATEGY_PROFILE.STAGE1_EQUITY_USD) /
          (STRATEGY_PROFILE.STAGE2_EQUITY_USD - STRATEGY_PROFILE.STAGE1_EQUITY_USD)) *
          100
      )
    );
    return {
      stage: 'stage1_ready',
      label: '已突破 $3,000 (+1,000 U 利润)：建议提取 $1,000 锁定本金利润，下一阶段 $4,000 达成全回收',
      nextTargetUsd: STRATEGY_PROFILE.STAGE2_EQUITY_USD,
      progressPct: Number(pct.toFixed(1)),
      recommendedWithdrawUsd: STRATEGY_PROFILE.STAGE1_WITHDRAW_USD,
    };
  }
  const pct = Math.min(
    100,
    Math.max(0, (equity / STRATEGY_PROFILE.STAGE1_EQUITY_USD) * 100)
  );
  return {
    stage: 'building',
    label: `距离首笔出金目标 $3,000（提 $1,000）还差 $${Math.max(
      0,
      STRATEGY_PROFILE.STAGE1_EQUITY_USD - equity
    ).toFixed(0)}`,
    nextTargetUsd: STRATEGY_PROFILE.STAGE1_EQUITY_USD,
    progressPct: Number(pct.toFixed(1)),
    recommendedWithdrawUsd: 0,
  };
}

export interface FillEvent {
  tid: string | number;
  time: number;
  coin: string;
  px: string | number;
  sz: string | number;
  side: 'B' | 'A' | string;
  dir: string;
  startPosition?: string | number;
}

export interface LedgerUpdateEvent {
  delta?: {
    type?: string;
    usdc?: string | number;
    amount?: string | number;
    usdcValue?: string | number;
    token?: string;
    user?: string;
    destination?: string;
  };
}

export interface AutoWeightsResult {
  liveWeights: Record<string, number>;
  onlyReduce: Record<string, boolean>;
  tier: 1 | 2 | 3;
  wasDual: boolean;
  autoModeDesc: string;
  changed: boolean;
}

export interface ManualLeaderInput {
  address: string;
  name: string;
  weightPct: number;
  initEquity?: number;
}

export function getDefaultLeadersList(): ManualLeaderInput[] {
  return Object.values(LEADERS).map((cfg) => ({
    address: cfg.address,
    name: cfg.name,
    weightPct: Number((cfg.triWeight * 100).toFixed(2)),
    initEquity: cfg.initEquity,
  }));
}

export function isValidEvmAddress(addr: string): boolean {
  return /^0x[0-9a-fA-F]{40}$/.test(addr.trim());
}

export function normalizeLeaderConfigs(
  inputs: ManualLeaderInput[],
  existingLeaders?: Record<string, LeaderConfig>
): { leadersMap: Record<string, LeaderConfig>; leaderOrder: string[] } {
  if (!Array.isArray(inputs) || inputs.length === 0) {
    throw new Error('请至少配置 1 位大神地址');
  }
  if (inputs.length > 10) {
    throw new Error('最多同时配置 10 位大神地址');
  }

  const seen = new Set<string>();
  const cleaned: { address: string; name: string; weightPct: number; initEquity: number }[] = [];

  for (let i = 0; i < inputs.length; i++) {
    const item = inputs[i];
    const rawAddr = String(item?.address ?? '').trim();
    if (!isValidEvmAddress(rawAddr)) {
      throw new Error(`第 ${i + 1} 行钱包地址无效，请输入 42 位 0x 开头的地址`);
    }
    const addr = rawAddr.toLowerCase();
    if (seen.has(addr)) {
      throw new Error(`存在重复的大神地址: ${addr}`);
    }
    seen.add(addr);

    const name = String(item?.name ?? '').trim().slice(0, 40);
    if (!name) {
      throw new Error(`第 ${i + 1} 行 (${addr.slice(0, 6)}...${addr.slice(-4)}) 请填写大神别名`);
    }

    const weightPct = Number(item?.weightPct ?? 0);
    if (!Number.isFinite(weightPct) || weightPct < 0) {
      throw new Error(`大神 [${name}] 的跟单比例必须为非负数字`);
    }

    const providedInit = Number(item?.initEquity ?? 0);
    const prevInit = existingLeaders?.[addr]?.initEquity ?? LEADERS[addr]?.initEquity ?? 0;
    const initEquity =
      Number.isFinite(providedInit) && providedInit > 0
        ? providedInit
        : Number.isFinite(prevInit) && prevInit > 0
          ? prevInit
          : 0;

    cleaned.push({ address: addr, name, weightPct, initEquity });
  }

  const totalPct = cleaned.reduce((acc, item) => acc + item.weightPct, 0);
  if (totalPct <= 0) {
    throw new Error('所有大神的跟单比例合计必须大于 0%');
  }

  const leadersMap: Record<string, LeaderConfig> = {};
  const leaderOrder: string[] = [];
  for (const item of cleaned) {
    const normWeight = Number((item.weightPct / totalPct).toFixed(6));
    leadersMap[item.address] = {
      address: item.address,
      name: item.name,
      triWeight: normWeight,
      dualWeight: normWeight,
      initEquity: item.initEquity,
    };
    leaderOrder.push(item.address);
  }

  return { leadersMap, leaderOrder };
}

export function determineAutoWeights(
  myEq: number,
  params: {
    virtualPos: Record<string, Record<string, number>>;
    pendingDelta: Record<string, Record<string, number>>;
    tier?: number;
    prevTier?: number;
    prevWasDual?: boolean;
    prevOnlyReduce?: Record<string, boolean>;
    leaders?: Record<string, LeaderConfig>;
    useTieredHysteresis?: boolean;
  }
): AutoWeightsResult {
  const activeLeaders = params.leaders ?? LEADERS;
  const useTiered =
    params.useTieredHysteresis !== undefined
      ? params.useTieredHysteresis
      : params.leaders === undefined;

  const hasRealPos = (addr: string): boolean => {
    const vp = params.virtualPos[addr] || {};
    return Object.values(vp).some((v) => Math.abs(v) > 1e-8);
  };

  const prevTier: 1 | 2 | 3 =
    (params.prevTier as 1 | 2 | 3) ||
    (params.tier as 1 | 2 | 3) ||
    (params.prevWasDual ? 2 : 1);

  const liveWeights: Record<string, number> = {};
  const onlyReduce: Record<string, boolean> = {};
  let targetTier: 1 | 2 | 3 = prevTier;
  let autoModeDesc = '';
  let changed = false;

  const allTrackedAddrs = new Set<string>([
    ...Object.keys(activeLeaders),
    ...Object.keys(params.virtualPos),
    ...Object.keys(params.pendingDelta),
  ]);

  if (myEq < 50.0) {
    for (const a of allTrackedAddrs) {
      const cfg = activeLeaders[a];
      if (hasRealPos(a)) {
        const w = cfg ? (cfg.triWeight > 0 ? cfg.triWeight : cfg.dualWeight) : 0;
        liveWeights[a] = w > 0 ? w : 1.0;
        onlyReduce[a] = true;
      } else {
        liveWeights[a] = 0.0;
        onlyReduce[a] = false;
        if (params.pendingDelta[a] && Object.keys(params.pendingDelta[a]).length > 0) {
          changed = true;
        }
      }
    }
    autoModeDesc = `⚠️ 余额 $${myEq.toFixed(1)} 过低(或未充USDC)，待机/收尾中`;
  } else if (!useTiered) {
    targetTier = 3;
    const activeParts: string[] = [];
    const closingNames: string[] = [];

    for (const a of allTrackedAddrs) {
      const cfg = activeLeaders[a];
      if (cfg && cfg.triWeight > 0) {
        liveWeights[a] = cfg.triWeight;
        onlyReduce[a] = false;
        activeParts.push(`${cfg.name} ${(cfg.triWeight * 100).toFixed(0)}%`);
      } else if (hasRealPos(a)) {
        liveWeights[a] = 1.0;
        onlyReduce[a] = true;
        closingNames.push(cfg ? cfg.name : `${a.slice(0, 6)}..${a.slice(-4)}`);
      } else {
        liveWeights[a] = 0.0;
        onlyReduce[a] = false;
        if (params.pendingDelta[a] && Object.keys(params.pendingDelta[a]).length > 0) {
          changed = true;
        }
      }
    }

    const tailStr = closingNames.length > 0 ? ` (${closingNames.join('/')}仅平收尾中)` : '';
    autoModeDesc = `自定义组合 ${Object.keys(activeLeaders).length} 位大神 (余额 $${Math.round(
      myEq
    ).toLocaleString('en-US')} · ${activeParts.join(' + ')})${tailStr}`;
  } else {
    if (
      myEq >= ENGINE_CONSTANTS.ENTER_MULTI_EQUITY ||
      (prevTier === 3 && myEq >= ENGINE_CONSTANTS.EXIT_MULTI_EQUITY)
    ) {
      targetTier = 3;
    } else if (
      myEq >= ENGINE_CONSTANTS.ENTER_DUAL_EQUITY ||
      (prevTier >= 2 && myEq >= ENGINE_CONSTANTS.EXIT_DUAL_EQUITY)
    ) {
      targetTier = 2;
    } else {
      targetTier = 1;
    }

    if (targetTier === 3) {
      for (const [a, cfg] of Object.entries(activeLeaders)) {
        liveWeights[a] = cfg.triWeight;
        onlyReduce[a] = false;
      }
      autoModeDesc = `全天候4核旗舰 (余额 $${Math.round(myEq).toLocaleString('en-US')}，30%A + 25%B + 25%C + 20%E)`;
    } else if (targetTier === 2) {
      for (const [a, cfg] of Object.entries(activeLeaders)) {
        if (cfg.dualWeight > 0) {
          liveWeights[a] = cfg.dualWeight;
          onlyReduce[a] = false;
        } else if (hasRealPos(a)) {
          liveWeights[a] = cfg.triWeight;
          onlyReduce[a] = true;
        } else {
          liveWeights[a] = 0.0;
          onlyReduce[a] = false;
          if (params.pendingDelta[a] && Object.keys(params.pendingDelta[a]).length > 0) {
            changed = true;
          }
        }
      }
      const eClosing = onlyReduce[E_ADDR] ? ', E收尾中' : '';
      autoModeDesc = `核心均衡3核 (余额 $${Math.round(myEq).toLocaleString('en-US')}，33%A + 34%B + 33%C${eClosing})`;
    } else {
      const closingNames: string[] = [];
      for (const [a, cfg] of Object.entries(activeLeaders)) {
        if (a === ANCHOR_ADDR) {
          liveWeights[a] = 1.0;
          onlyReduce[a] = false;
        } else if (hasRealPos(a)) {
          liveWeights[a] = cfg.dualWeight > 0 ? cfg.dualWeight : cfg.triWeight;
          onlyReduce[a] = true;
          closingNames.push(cfg.name.slice(0, 1));
        } else {
          liveWeights[a] = 0.0;
          onlyReduce[a] = false;
          if (params.pendingDelta[a] && Object.keys(params.pendingDelta[a]).length > 0) {
            changed = true;
          }
        }
      }
      const tailStr = closingNames.length > 0 ? ` (${closingNames.join('/')}收尾中)` : '';
      autoModeDesc = `单核底仓 (余额 $${Math.round(myEq).toLocaleString('en-US')}，100% 专注 A_2312)${tailStr}`;
    }

    if (prevTier !== targetTier) {
      changed = true;
    }
  }

  if (params.prevOnlyReduce) {
    for (const a of Object.keys(activeLeaders)) {
      if (params.prevOnlyReduce[a] !== onlyReduce[a]) {
        changed = true;
      }
    }
  }

  return {
    liveWeights,
    onlyReduce,
    tier: targetTier,
    wasDual: targetTier >= 2,
    autoModeDesc,
    changed,
  };
}

export function computeSafeLeaderRatio(
  myEq: number,
  weight: number,
  liveLeaderEq: number,
  initLeaderEq: number,
  maxRatioMult = ENGINE_CONSTANTS.MAX_RATIO_MULT
): number {
  if (myEq <= 0 || weight <= 0) return 0;
  const safeLeaderEq = Math.max(liveLeaderEq, initLeaderEq / maxRatioMult);
  if (safeLeaderEq <= 0) return 0;
  return (myEq * weight) / safeLeaderEq;
}

export function compute24hNetInflow(events: LedgerUpdateEvent[], leaderAddr: string): number {
  const target = leaderAddr.toLowerCase();
  let netInflow = 0;
  for (const ev of events) {
    const d = ev.delta ?? {};
    const tp = d.type ?? '';
    if (tp === 'deposit') {
      netInflow += Number(d.usdc ?? 0);
    } else if (tp === 'withdraw') {
      netInflow -= Number(d.usdc ?? 0);
    } else if (
      (tp === 'send' || tp === 'internalTransfer') &&
      new Set(['USDC', 'USDH', 'USDT0']).has(d.token ?? 'USDC')
    ) {
      const src = String(d.user ?? '').toLowerCase();
      const dst = String(d.destination ?? '').toLowerCase();
      const amt = Number(d.usdc ?? d.amount ?? 0);
      if (dst === target && src !== target) {
        netInflow += amt;
      } else if (src === target && dst !== target) {
        netInflow -= amt;
      }
    }
  }
  return netInflow;
}

export function sortFillsChronologically<T extends Pick<FillEvent, 'time' | 'tid'>>(fills: T[]): T[] {
  return [...fills].sort((a, b) => {
    const dt = Number(a.time || 0) - Number(b.time || 0);
    if (dt !== 0) return dt;
    const tidA = Number(a.tid || 0);
    const tidB = Number(b.tid || 0);
    if (!Number.isNaN(tidA) && !Number.isNaN(tidB)) {
      return tidA - tidB;
    }
    return String(a.tid || '').localeCompare(String(b.tid || ''));
  });
}

export interface BatchAggregationInput {
  fills: FillEvent[];
  ratio: number;
  curV: number;
  pend: number;
  blocked: boolean;
}

export interface BatchAggregationResult {
  sortedFills: FillEvent[];
  lastPx: number;
  vwapPx: number;
  cleanedPend: number;
  pendWasCleaned: boolean;
  hasClose: boolean;
  batchOpenDelta: number;
  batchCloseDelta: number;
  totalNewDelta: number;
  skippedPureOpenWhenBlocked: boolean;
}

export function makeFillDedupKey(leader: string, tid: string | number): string {
  return `${leader.toLowerCase()}:${String(tid)}`;
}

export function isTradablePerpCoin(coin: string, followXyz: boolean): boolean {
  if (!coin || coin.startsWith('@') || coin.includes('/')) return false;
  if (!followXyz && coin.includes(':')) return false;
  return true;
}

export function aggregateBatchFills(input: BatchAggregationInput): BatchAggregationResult {
  const sortedFills = sortFillsChronologically(input.fills);
  let totalSzInBatch = 0;
  let totalUsdInBatch = 0;
  let lastPx = 0;
  for (const f of sortedFills) {
    const p = Number(f.px || 0);
    const s = Number(f.sz || 0);
    if (p > 0 && s > 0) {
      totalSzInBatch += s;
      totalUsdInBatch += p * s;
      lastPx = p;
    } else if (p > 0) {
      lastPx = p;
    }
  }
  const vwapPx = totalSzInBatch > 0 ? totalUsdInBatch / totalSzInBatch : lastPx;

  // Clear stale same-direction pending_delta BEFORE computing batch_close_delta when blocked
  let cleanedPend = input.pend;
  let pendWasCleaned = false;
  if (input.blocked && ((input.curV === 0 && Math.abs(cleanedPend) > 0) || input.curV * cleanedPend > 0)) {
    cleanedPend = 0;
    pendWasCleaned = true;
  }

  let hasClose = false;
  let sawBlockedOpen = false;
  let batchOpenDelta = 0;
  let batchCloseDelta = 0;

  for (const f of sortedFills) {
    const sz = Number(f.sz || 0);
    if (sz <= 0) continue;
    const side = f.side || '';
    const direction = f.dir || '';
    const sDelta = side === 'B' ? sz * input.ratio : -(sz * input.ratio);

    if (direction.includes('Open')) {
      if (input.blocked) {
        sawBlockedOpen = true;
      } else {
        batchOpenDelta += sDelta;
      }
    } else if (direction.includes('Close')) {
      hasClose = true;
      const avail = input.curV + cleanedPend + batchOpenDelta + batchCloseDelta;
      if (direction.includes('Close Long') && avail > 0) {
        batchCloseDelta += Math.max(sDelta, -avail);
      } else if (direction.includes('Close Short') && avail < 0) {
        batchCloseDelta += Math.min(sDelta, -avail);
      }
    } else if (direction.includes('>')) {
      hasClose = true;
      const startPos = Math.abs(Number(f.startPosition || 0));
      const openPart = Math.max(sz - startPos, 0);
      const avail = input.curV + cleanedPend + batchOpenDelta + batchCloseDelta;
      if (direction.includes('Long > Short')) {
        if (avail > 0) {
          batchCloseDelta += Math.max(-(startPos * input.ratio), -avail);
        }
        if (openPart > 0) {
          if (input.blocked) sawBlockedOpen = true;
          else batchOpenDelta -= openPart * input.ratio;
        }
      } else {
        if (avail < 0) {
          batchCloseDelta += Math.min(startPos * input.ratio, -avail);
        }
        if (openPart > 0) {
          if (input.blocked) sawBlockedOpen = true;
          else batchOpenDelta += openPart * input.ratio;
        }
      }
    } else if (f.startPosition !== undefined && !direction.toLowerCase().includes('settlement')) {
      // Fallback for liquidation / ADL / unexpected dir labels using signed startPosition + side
      const signedStart = Number(f.startPosition || 0);
      const avail = input.curV + cleanedPend + batchOpenDelta + batchCloseDelta;
      if (side === 'A' && signedStart > 0) {
        hasClose = true;
        const closePart = Math.min(sz, signedStart);
        const openPart = Math.max(sz - signedStart, 0);
        if (avail > 0) {
          batchCloseDelta += Math.max(-(closePart * input.ratio), -avail);
        }
        if (openPart > 0) {
          if (input.blocked) sawBlockedOpen = true;
          else batchOpenDelta -= openPart * input.ratio;
        }
      } else if (side === 'B' && signedStart < 0) {
        hasClose = true;
        const closePart = Math.min(sz, Math.abs(signedStart));
        const openPart = Math.max(sz - Math.abs(signedStart), 0);
        if (avail < 0) {
          batchCloseDelta += Math.min(closePart * input.ratio, -avail);
        }
        if (openPart > 0) {
          if (input.blocked) sawBlockedOpen = true;
          else batchOpenDelta += openPart * input.ratio;
        }
      } else if (side === 'B' || side === 'A') {
        if (input.blocked) sawBlockedOpen = true;
        else batchOpenDelta += sDelta;
      }
    }
  }

  const skippedPureOpenWhenBlocked =
    input.blocked && sawBlockedOpen && !hasClose && Math.abs(batchCloseDelta) < 1e-9;

  return {
    sortedFills,
    lastPx,
    vwapPx,
    cleanedPend,
    pendWasCleaned,
    hasClose,
    batchOpenDelta,
    batchCloseDelta,
    totalNewDelta: batchOpenDelta + batchCloseDelta,
    skippedPureOpenWhenBlocked,
  };
}

export function isCloseOnlyBatch(fills: Pick<FillEvent, 'dir'>[]): boolean {
  if (fills.length === 0) return false;
  let sawClose = false;
  for (const f of fills) {
    const d = f.dir || '';
    if (d.includes('Open') || d.includes('>')) return false;
    if (d.includes('Close')) sawClose = true;
  }
  return sawClose;
}

export function prioritizeBatchesForFlush<T extends [string, FillEvent[]]>(batches: T[]): T[] {
  return [...batches].sort((a, b) => {
    const aClose = isCloseOnlyBatch(a[1]) ? 0 : 1;
    const bClose = isCloseOnlyBatch(b[1]) ? 0 : 1;
    return aClose - bClose;
  });
}

export interface FullClosePlan {
  action: 'skip_already_flat_onchain' | 'execute' | 'defer_dust';
  closeSz: number;
  canReduce: boolean;
  isFullOnchainDust: boolean;
}

export function planFullCloseOnLeaderFlat(params: {
  dryRun: boolean;
  curV: number;
  flooredCurV: number;
  onchainSz: number | null;
  totalV: number;
  lastPx: number;
  minOrderUsd: number;
  szDecimals: number;
}): FullClosePlan {
  const { dryRun, curV, flooredCurV, onchainSz, totalV, lastPx, minOrderUsd, szDecimals } = params;
  const epsilon = 1e-8;
  // Removing this leader's virtual position must leave the sum of the other
  // leaders' virtual positions. That is the target for the master account's
  // real net position after this close. Using curV alone is wrong when two
  // leaders hold opposite sides of the same coin (the account only has one net
  // position, so closing one leg may have to flip the real net position).
  const desiredTotalAfter = totalV - curV;

  if (!dryRun && onchainSz !== null) {
    if (Math.abs(onchainSz) <= epsilon && Math.abs(desiredTotalAfter) <= epsilon) {
      return {
        action: 'skip_already_flat_onchain',
        closeSz: 0,
        canReduce: false,
        isFullOnchainDust: false,
      };
    }

    const signedOrder = desiredTotalAfter - onchainSz;
    if (Math.abs(signedOrder) <= epsilon) {
      // The real account already equals the remaining leaders' net exposure;
      // no trade is needed, only clear this leader's virtual attribution.
      return {
        action: 'skip_already_flat_onchain',
        closeSz: 0,
        canReduce: false,
        isFullOnchainDust: false,
      };
    }
    if (signedOrder * curV >= 0) {
      // A full close of this leader must trade opposite to curV. If ledger /
      // account drift would require the opposite direction, fail closed and
      // leave the mismatch for reconciliation instead of guessing.
      return { action: 'defer_dust', closeSz: 0, canReduce: false, isFullOnchainDust: false };
    }

    const rawCloseSz = Math.abs(signedOrder);
    const isClosingToFlatTarget = Math.abs(desiredTotalAfter) <= 1e-6;
    const isFullOnchainDust = isClosingToFlatTarget && rawCloseSz * lastPx < minOrderUsd;
    // Strip binary floating-point noise (e.g. 0.019999999999999997) before
    // flooring, otherwise a legitimate exchange-step size loses one tick.
    const normalizedCloseSz = Number(rawCloseSz.toPrecision(12));
    const closeSz = isFullOnchainDust ? rawCloseSz : floorSize(normalizedCloseSz, szDecimals);
    if (closeSz <= 0) {
      return { action: 'defer_dust', closeSz: 0, canReduce: false, isFullOnchainDust: false };
    }
    const signedClose = curV < 0 ? closeSz : -closeSz;
    const afterTotal = onchainSz + signedClose;
    const canReduce =
      isFullOnchainDust ||
      (Math.abs(afterTotal) < Math.abs(totalV) - 1e-10 &&
        (totalV * afterTotal >= -1e-12 || Math.abs(afterTotal) < epsilon));

    if (isFullOnchainDust || closeSz * lastPx >= minOrderUsd) {
      return { action: 'execute', closeSz, canReduce, isFullOnchainDust };
    }
    return { action: 'defer_dust', closeSz, canReduce, isFullOnchainDust: false };
  }

  // DRY_RUN / unavailable on-chain value: operate only on virtual attribution.
  if (!dryRun) {
    // A LIVE full close must never guess from the virtual ledger when the
    // authoritative on-chain position could not be queried. Doing so can emit
    // an order that increases rather than reduces real exposure.
    return { action: 'defer_dust', closeSz: 0, canReduce: false, isFullOnchainDust: false };
  }

  // DRY_RUN: operate only on virtual attribution.
  const closeSz = flooredCurV;
  if (closeSz <= 0) {
    return { action: 'defer_dust', closeSz: 0, canReduce: false, isFullOnchainDust: false };
  }
  const signedClose = curV < 0 ? closeSz : -closeSz;
  const afterCloseV = totalV + signedClose;
  const canReduce =
    Math.abs(afterCloseV) < Math.abs(totalV) - 1e-10 &&
    (totalV * afterCloseV >= -1e-12 || Math.abs(afterCloseV) < epsilon);
  if (dryRun || closeSz * lastPx >= minOrderUsd) {
    return { action: 'execute', closeSz, canReduce, isFullOnchainDust: false };
  }
  return { action: 'defer_dust', closeSz, canReduce, isFullOnchainDust: false };
}

export interface FullCloseFillLedgerUpdate {
  nextVirtualPos: number;
  pendingCloseDelta: number;
  fullyClosed: boolean;
}

/**
 * Apply an actual full-close fill to one leader's signed virtual position.
 *
 * `filledSz` is the unsigned quantity reported by the exchange. A full-close
 * order can fill only partially (especially an IOC order), so the caller must
 * never clear the whole virtual position merely because filledSz > 0. Any
 * residual stays on the original side and queues an opposite-signed delta for
 * the orphan-close retry loop.
 */
export function applyFullCloseFillToLedger(params: {
  curV: number;
  filledSz: number;
  epsilon?: number;
}): FullCloseFillLedgerUpdate {
  const epsilon = params.epsilon ?? 1e-8;
  if (!Number.isFinite(params.curV) || Math.abs(params.curV) <= epsilon) {
    return { nextVirtualPos: 0, pendingCloseDelta: 0, fullyClosed: true };
  }

  const side = Math.sign(params.curV);
  const filled = Number.isFinite(params.filledSz) ? Math.max(0, params.filledSz) : 0;
  let next = params.curV - side * filled;

  // An overfill must not silently flip this leader's book in the full-close
  // path; any opposite-side exposure needs a separate, explicit open flow.
  if (!Number.isFinite(next) || Math.abs(next) <= epsilon || Math.sign(next) !== side) {
    next = 0;
  }
  next = Number(next.toFixed(8));
  const pendingCloseDelta = next === 0 ? 0 : Number((-next).toFixed(8));

  return {
    nextVirtualPos: next,
    pendingCloseDelta,
    fullyClosed: next === 0,
  };
}

/**
 * Build the signed close-side delta that should be retried after a reversal or
 * close batch is explicitly rejected/unfilled. Open-side exposure is never
 * queued here: recovery must first reduce the old position, capped at flat.
 */
export function computeCloseRetryPendingDelta(params: {
  curV: number;
  existingPending: number;
  batchCloseDelta: number;
  epsilon?: number;
}): number {
  const epsilon = params.epsilon ?? 1e-8;
  if (!Number.isFinite(params.curV) || Math.abs(params.curV) <= epsilon) return 0;

  const existing = Number.isFinite(params.existingPending) ? params.existingPending : 0;
  const batchClose = Number.isFinite(params.batchCloseDelta) ? params.batchCloseDelta : 0;
  let target = existing + batchClose;

  // No net reduction of the current virtual position -> no close retry.
  if (!Number.isFinite(target) || target * params.curV >= -epsilon) return 0;

  // A reversal may intend to open a larger opposite position. On failure only
  // the leg that closes the existing position is safe to retry automatically.
  if (Math.abs(target) > Math.abs(params.curV) + epsilon) target = -params.curV;
  return Number(target.toFixed(8));
}

/**
 * Gate automatic orphan-close retries. A normal pending close is retried when
 * the leader is flat. A failed reversal is the exception: the leader has
 * flipped, so a pending delta that flattens our old virtual position may be
 * retried to remove stale exposure. Partial closes still require onlyReduce,
 * and even then a reversed leader only permits a full-close pending delta.
 */
export function shouldRetryOrphanClose(params: {
  curV: number;
  pendingDelta: number;
  leaderPosition: number;
  onlyReduce?: boolean;
  epsilon?: number;
  fullCloseTolerance?: number;
}): boolean {
  const epsilon = params.epsilon ?? 1e-8;
  const fullCloseTolerance = params.fullCloseTolerance ?? 1e-6;
  const { curV, pendingDelta, leaderPosition } = params;
  if (
    !Number.isFinite(curV) ||
    !Number.isFinite(pendingDelta) ||
    !Number.isFinite(leaderPosition) ||
    Math.abs(curV) <= epsilon ||
    curV * pendingDelta >= 0
  ) {
    return false;
  }

  const targetsFullClose = Math.abs(curV + pendingDelta) <= fullCloseTolerance;
  if (!targetsFullClose && !params.onlyReduce) return false;

  const leaderFlat = Math.abs(leaderPosition) <= epsilon;
  const leaderReversed = leaderPosition * curV < 0;
  return leaderFlat || (leaderReversed && targetsFullClose);
}

export interface LedgerReconciliationDifference {
  coin: string;
  virtualSize: number;
  onchainSize: number;
  difference: number;
}

/**
 * Compare the sum of per-leader virtual positions with the real master
 * account's signed positions. A non-empty result means the engine must not
 * silently keep opening risk on top of a ledger/account mismatch.
 */
export function findLedgerReconciliationDifferences(params: {
  virtualByCoin: Record<string, number>;
  onchainByCoin: Record<string, number>;
  tolerance?: number;
}): LedgerReconciliationDifference[] {
  const tolerance = params.tolerance ?? 1e-5;
  const coins = new Set([
    ...Object.keys(params.virtualByCoin),
    ...Object.keys(params.onchainByCoin),
  ]);
  const out: LedgerReconciliationDifference[] = [];

  for (const coin of coins) {
    const rawVirtual = Number(params.virtualByCoin[coin] ?? 0);
    const rawOnchain = Number(params.onchainByCoin[coin] ?? 0);
    const virtualSize = Number.isFinite(rawVirtual) ? rawVirtual : 0;
    const onchainSize = Number.isFinite(rawOnchain) ? rawOnchain : 0;
    const difference = Number((virtualSize - onchainSize).toFixed(8));
    if (Math.abs(difference) > tolerance) {
      out.push({ coin, virtualSize, onchainSize, difference });
    }
  }
  return out.sort((a, b) => a.coin.localeCompare(b.coin));
}

export function checkAndRecordOpenWave(params: {
  coin: string;
  nowSec: number;
  openTimestamps: number[];
  lastCoinWave: Record<string, number>;
  maxOpensPerHour?: number;
  waveWindowSec?: number;
}): {
  allowed: boolean;
  openTimestamps: number[];
  lastCoinWave: Record<string, number>;
} {
  const maxOpens = params.maxOpensPerHour ?? ENGINE_CONSTANTS.MAX_OPENS_PER_HOUR;
  const waveSec = params.waveWindowSec ?? 180;
  const pruned = params.openTimestamps.filter((t) => params.nowSec - t <= 3600);
  const nextCoinWave: Record<string, number> = {};
  for (const [k, ts] of Object.entries(params.lastCoinWave)) {
    if (params.nowSec - ts <= 3600) {
      nextCoinWave[k] = ts;
    }
  }

  const lastWave = nextCoinWave[params.coin] ?? 0;
  const isNewWave = params.nowSec - lastWave > waveSec;

  if (isNewWave && pruned.length >= maxOpens) {
    return {
      allowed: false,
      openTimestamps: pruned,
      lastCoinWave: nextCoinWave,
    };
  }

  if (isNewWave) {
    pruned.push(params.nowSec);
    nextCoinWave[params.coin] = params.nowSec;
  }

  return {
    allowed: true,
    openTimestamps: pruned,
    lastCoinWave: nextCoinWave,
  };
}

export function floorSize(rawSize: number, szDecimals: number): number {
  const factor = 10 ** szDecimals;
  const scaled = Math.abs(rawSize) * factor;
  if (!Number.isFinite(scaled)) return 0;
  // Decimal inputs such as 0.29 are stored in binary as 0.289999999...;
  // multiplying by 100 yields 28.999999999999996 and a naive floor loses a
  // whole lot. Allow only a few floating-point ULPs, not a meaningful economic
  // rounding tolerance, before flooring to the exchange step.
  const ulpTolerance = Number.EPSILON * Math.max(1, scaled) * 8;
  return Math.floor(scaled + ulpTolerance) / factor;
}

export function roundHlPrice(rawPx: number, szDecimals = 2): number {
  const maxDec = Math.max(6 - szDecimals, 0);
  const sig = Number(rawPx.toPrecision(5));
  const factor = 10 ** maxDec;
  return Math.round(sig * factor) / factor;
}

export function shouldAdvanceRestPoll(pollOutcomes: boolean[]): boolean {
  return pollOutcomes.length > 0 && pollOutcomes.every(Boolean);
}

export function buildBarkNotifyUrl(baseUrl: string, title: string, body: string): string {
  return `${baseUrl.trim().replace(/\/+$/, '')}/${encodeURIComponent(title)}/${encodeURIComponent(body)}`;
}

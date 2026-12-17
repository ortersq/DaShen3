import type { FillEvent } from './copyLogic';

export type CopyAuditMode = 'LIVE' | 'DRY_RUN';

export type CopyAuditCategory =
  | 'OPEN'
  | 'ADD'
  | 'REDUCE'
  | 'CLOSE'
  | 'FLIP'
  | 'ORPHAN_CLOSE'
  | 'EMERGENCY_CLOSE'
  | 'RECONCILE';

export type CopyAuditOutcome =
  | 'FILLED'
  | 'DRY_FILLED'
  | 'QUEUED_DUST'
  | 'SKIPPED_PAUSED'
  | 'SKIPPED_RISK'
  | 'SKIPPED_UNSUPPORTED'
  | 'SKIPPED_FLAT'
  | 'REJECTED'
  | 'ERROR';

export interface AuditLeaderFillItem {
  tid: string;
  oid: number;
  hash: string;
  time: number;
  timeStr: string;
  dir: string;
  side: 'B' | 'A';
  px: number;
  sz: number;
  notional: number;
  startPosition: number;
  closedPnl: number;
  fee: number;
  crossed: boolean;
  source: 'ws' | 'rest' | 'unknown';
  explorerUrl: string;
}

export interface CopyAuditRecord {
  id: string;
  seq: number;
  createdAtMs: number;
  createdAtStr: string;
  mode: CopyAuditMode;
  leaderAddress: string;
  leaderName: string;
  leaderWeightPct: number;
  leaderInitEquityUsd: number;
  leaderLiveEquityUsd: number;
  myEquityUsd: number;
  ratio: number;
  coin: string;
  isXyz: boolean;
  category: CopyAuditCategory;
  outcome: CopyAuditOutcome;

  // Triggering leader on-chain fills
  leaderFillCount: number;
  leaderFirstFillMs: number;
  leaderLastFillMs: number;
  leaderFirstFillStr: string;
  leaderLastFillStr: string;
  leaderNetSz: number; // signed sum of leader sz
  leaderVwapPx: number;
  leaderLastPx: number;
  leaderTotalNotionalUsd: number;
  leaderClosedPnlUsd: number;
  leaderTotalFeeUsd: number;
  leaderTidsSummary: string;
  leaderOidsSummary: string;
  leaderFills: AuditLeaderFillItem[];

  // Latency from leader's last fill in batch to bot decision/order
  latencyMs: number | null;
  orderRttMs: number | null;

  // Local ledger & sizing calculation
  curVirtualPos: number;
  afterVirtualPos: number;
  pendBefore: number;
  cleanedPend: number;
  pendAfter: number;
  batchOpenDelta: number;
  batchCloseDelta: number;
  totalNewDelta: number;
  targetScaledSz: number;
  flooredExecSz: number;
  targetNotionalUsd: number;
  totalVirtualPosBefore: number;
  canReduce: boolean;

  // Bot execution vs leader price comparison
  mySide: 'B' | 'A' | null;
  myActionLabel: string;
  myMidPx: number;
  myLimitPx: number;
  myAvgPx: number;
  myFilledSz: number;
  myFilledNotionalUsd: number;
  myOid: number | null;
  slippageVsLeaderBps: number | null;
  slippageVsLeaderUsd: number | null;
  slippageVsMidBps: number | null;
  actualSizeRatio: number | null;
  ratioDriftPct: number | null;
  estFeeBps: number;
  estFeeUsd: number;

  reason: string;
}

export interface ExtendedFillInput extends FillEvent {
  oid?: number | string;
  hash?: string;
  fee?: number | string;
  closedPnl?: number | string;
  crossed?: boolean;
  _ingestSource?: 'ws' | 'rest';
}

export interface BuildCopyAuditInput {
  seq: number;
  nowMs?: number;
  mode: CopyAuditMode;
  leaderAddress: string;
  leaderName: string;
  leaderWeightPct: number;
  leaderInitEquityUsd: number;
  leaderLiveEquityUsd: number;
  myEquityUsd: number;
  ratio: number;
  coin: string;
  category: CopyAuditCategory;
  outcome: CopyAuditOutcome;
  fills: ExtendedFillInput[];

  curVirtualPos: number;
  afterVirtualPos: number;
  pendBefore: number;
  cleanedPend: number;
  pendAfter: number;
  batchOpenDelta?: number;
  batchCloseDelta?: number;
  totalNewDelta?: number;
  targetScaledSz?: number;
  flooredExecSz?: number;
  targetNotionalUsd?: number;
  totalVirtualPosBefore?: number;
  canReduce?: boolean;

  mySide: 'B' | 'A' | null;
  myActionLabel: string;
  myMidPx?: number;
  myLimitPx?: number;
  myAvgPx?: number;
  myFilledSz?: number;
  myOid?: number | null;
  orderRttMs?: number | null;
  reason: string;
}

export function formatUtc8DateTimeMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '--';
  const d = new Date(ms + 8 * 3600 * 1000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  const ss = String(d.getUTCSeconds()).padStart(2, '0');
  const msPart = String(d.getUTCMilliseconds()).padStart(3, '0');
  return `${y}-${m}-${day} ${hh}:${mm}:${ss}.${msPart}`;
}

export function buildCopyAuditRecord(input: BuildCopyAuditInput): CopyAuditRecord {
  const nowMs = input.nowMs ?? Date.now();
  const isXyz = input.coin.includes(':');
  const leaderFills: AuditLeaderFillItem[] = input.fills.map((f) => {
    const px = Number(f.px ?? 0);
    const sz = Math.abs(Number(f.sz ?? 0));
    const time = Number(f.time ?? 0);
    const side: 'B' | 'A' = f.side === 'B' ? 'B' : 'A';
    const hash = String(f.hash ?? '');
    return {
      tid: String(f.tid ?? ''),
      oid: Number(f.oid ?? 0) || 0,
      hash,
      time,
      timeStr: formatUtc8DateTimeMs(time),
      dir: String(f.dir ?? ''),
      side,
      px,
      sz,
      notional: Number((px * sz).toFixed(4)),
      startPosition: Number(f.startPosition ?? 0) || 0,
      closedPnl: Number(f.closedPnl ?? 0) || 0,
      fee: Number(f.fee ?? 0) || 0,
      crossed: Boolean(f.crossed),
      source: f._ingestSource ?? 'unknown',
      explorerUrl: hash ? `https://app.hyperliquid.xyz/explorer/tx/${hash}` : '',
    };
  });

  let leaderNetSz = 0;
  let leaderAbsSz = 0;
  let leaderNotional = 0;
  let leaderClosedPnl = 0;
  let leaderFee = 0;
  let leaderLastPx = 0;
  let firstFillMs = 0;
  let lastFillMs = 0;

  for (const lf of leaderFills) {
    leaderNetSz += lf.side === 'B' ? lf.sz : -lf.sz;
    leaderAbsSz += lf.sz;
    leaderNotional += lf.px * lf.sz;
    leaderClosedPnl += lf.closedPnl;
    leaderFee += lf.fee;
    if (lf.px > 0) leaderLastPx = lf.px;
    if (lf.time > 0) {
      if (firstFillMs === 0 || lf.time < firstFillMs) firstFillMs = lf.time;
      if (lf.time > lastFillMs) lastFillMs = lf.time;
    }
  }

  const leaderVwapPx = leaderAbsSz > 0 ? leaderNotional / leaderAbsSz : leaderLastPx;
  const tidSet = Array.from(new Set(leaderFills.map((f) => f.tid).filter(Boolean)));
  const oidSet = Array.from(new Set(leaderFills.map((f) => f.oid).filter((o) => o > 0)));
  const leaderTidsSummary =
    tidSet.length <= 3 ? tidSet.join(', ') : `${tidSet.slice(0, 2).join(', ')} 等${tidSet.length}笔`;
  const leaderOidsSummary =
    oidSet.length <= 3 ? oidSet.join(', ') : `${oidSet.slice(0, 2).join(', ')} 等${oidSet.length}单`;

  const latencyMs = lastFillMs > 0 ? Math.max(0, Math.round(nowMs - lastFillMs)) : null;

  const myMidPx = Number(input.myMidPx ?? 0);
  const myLimitPx = Number(input.myLimitPx ?? 0);
  const myAvgPx = Number(input.myAvgPx ?? 0);
  const myFilledSz = Number(input.myFilledSz ?? 0);
  const myFilledNotionalUsd = Number((myFilledSz * (myAvgPx || leaderLastPx || myMidPx)).toFixed(4));

  let slippageVsLeaderBps: number | null = null;
  let slippageVsLeaderUsd: number | null = null;
  if (myFilledSz > 0 && myAvgPx > 0 && leaderVwapPx > 0 && input.mySide) {
    const signedDiff = input.mySide === 'B' ? myAvgPx - leaderVwapPx : leaderVwapPx - myAvgPx;
    slippageVsLeaderBps = Number(((signedDiff / leaderVwapPx) * 10000).toFixed(2));
    slippageVsLeaderUsd = Number((signedDiff * myFilledSz).toFixed(4));
  }

  let slippageVsMidBps: number | null = null;
  if (myFilledSz > 0 && myAvgPx > 0 && myMidPx > 0 && input.mySide) {
    const signedMidDiff = input.mySide === 'B' ? myAvgPx - myMidPx : myMidPx - myAvgPx;
    slippageVsMidBps = Number(((signedMidDiff / myMidPx) * 10000).toFixed(2));
  }

  let actualSizeRatio: number | null = null;
  let ratioDriftPct: number | null = null;
  if (myFilledSz > 0 && Math.abs(leaderNetSz) > 1e-12) {
    actualSizeRatio = Number((myFilledSz / Math.abs(leaderNetSz)).toFixed(8));
    if (input.ratio > 0) {
      ratioDriftPct = Number((((actualSizeRatio - input.ratio) / input.ratio) * 100).toFixed(2));
    }
  }

  const estFeeBps = myFilledSz > 0 ? (isXyz ? 7.0 : 4.5) : 0;
  const estFeeUsd =
    myFilledSz > 0 ? Number(((myFilledNotionalUsd * estFeeBps) / 10000).toFixed(4)) : 0;

  return {
    id: `aud_${nowMs}_${input.seq}`,
    seq: input.seq,
    createdAtMs: nowMs,
    createdAtStr: formatUtc8DateTimeMs(nowMs),
    mode: input.mode,
    leaderAddress: input.leaderAddress,
    leaderName: input.leaderName,
    leaderWeightPct: Number(input.leaderWeightPct.toFixed(2)),
    leaderInitEquityUsd: Number(input.leaderInitEquityUsd.toFixed(2)),
    leaderLiveEquityUsd: Number(input.leaderLiveEquityUsd.toFixed(2)),
    myEquityUsd: Number(input.myEquityUsd.toFixed(2)),
    ratio: Number(input.ratio.toFixed(8)),
    coin: input.coin,
    isXyz,
    category: input.category,
    outcome: input.outcome,

    leaderFillCount: leaderFills.length,
    leaderFirstFillMs: firstFillMs,
    leaderLastFillMs: lastFillMs,
    leaderFirstFillStr: formatUtc8DateTimeMs(firstFillMs),
    leaderLastFillStr: formatUtc8DateTimeMs(lastFillMs),
    leaderNetSz: Number(leaderNetSz.toFixed(8)),
    leaderVwapPx: Number(leaderVwapPx.toFixed(6)),
    leaderLastPx: Number(leaderLastPx.toFixed(6)),
    leaderTotalNotionalUsd: Number(leaderNotional.toFixed(2)),
    leaderClosedPnlUsd: Number(leaderClosedPnl.toFixed(4)),
    leaderTotalFeeUsd: Number(leaderFee.toFixed(4)),
    leaderTidsSummary,
    leaderOidsSummary,
    leaderFills,

    latencyMs,
    orderRttMs: input.orderRttMs ?? null,

    curVirtualPos: Number(input.curVirtualPos.toFixed(8)),
    afterVirtualPos: Number(input.afterVirtualPos.toFixed(8)),
    pendBefore: Number(input.pendBefore.toFixed(8)),
    cleanedPend: Number(input.cleanedPend.toFixed(8)),
    pendAfter: Number(input.pendAfter.toFixed(8)),
    batchOpenDelta: Number((input.batchOpenDelta ?? 0).toFixed(8)),
    batchCloseDelta: Number((input.batchCloseDelta ?? 0).toFixed(8)),
    totalNewDelta: Number((input.totalNewDelta ?? 0).toFixed(8)),
    targetScaledSz: Number((input.targetScaledSz ?? 0).toFixed(8)),
    flooredExecSz: Number((input.flooredExecSz ?? 0).toFixed(8)),
    targetNotionalUsd: Number((input.targetNotionalUsd ?? 0).toFixed(2)),
    totalVirtualPosBefore: Number((input.totalVirtualPosBefore ?? 0).toFixed(8)),
    canReduce: Boolean(input.canReduce),

    mySide: input.mySide,
    myActionLabel: input.myActionLabel,
    myMidPx: Number(myMidPx.toFixed(6)),
    myLimitPx: Number(myLimitPx.toFixed(6)),
    myAvgPx: Number(myAvgPx.toFixed(6)),
    myFilledSz: Number(myFilledSz.toFixed(8)),
    myFilledNotionalUsd: Number(myFilledNotionalUsd.toFixed(2)),
    myOid: input.myOid ?? null,
    slippageVsLeaderBps,
    slippageVsLeaderUsd,
    slippageVsMidBps,
    actualSizeRatio,
    ratioDriftPct,
    estFeeBps,
    estFeeUsd,
    reason: input.reason,
  };
}

export function formatAuditRecordLogLine(r: CopyAuditRecord): string {
  const slipStr =
    r.slippageVsLeaderBps !== null
      ? `滑点=${r.slippageVsLeaderBps >= 0 ? '+' : ''}${r.slippageVsLeaderBps.toFixed(1)}bps($${
          (r.slippageVsLeaderUsd ?? 0) >= 0 ? '+' : ''
        }${(r.slippageVsLeaderUsd ?? 0).toFixed(3)})`
      : '滑点=--';
  const latStr = r.latencyMs !== null ? `延迟=${r.latencyMs}ms` : '延迟=--';
  const oidStr = r.myOid ? ` | 我方OID=${r.myOid}` : '';
  const tidStr = r.leaderTidsSummary ? ` | 大神TID=[${r.leaderTidsSummary}]` : '';
  const leaderOidStr = r.leaderOidsSummary ? ` 大神OID=[${r.leaderOidsSummary}]` : '';

  return (
    `[对账审计#${r.seq}][${r.mode}][${r.outcome}] ${r.leaderName} ${r.coin} (${r.myActionLabel}) | ` +
    `大神:${r.leaderFillCount}笔 净=${r.leaderNetSz >= 0 ? '+' : ''}${r.leaderNetSz} VWAP=$${r.leaderVwapPx} ($${r.leaderTotalNotionalUsd.toFixed(2)})${tidStr}${leaderOidStr} | ` +
    `比例=${r.ratio.toFixed(6)} (我$${r.myEquityUsd.toFixed(1)} / 鲸$${r.leaderLiveEquityUsd.toFixed(0)} × ${r.leaderWeightPct}%) | ` +
    `目标=${r.flooredExecSz} 成交=${r.myFilledSz} @均价$${r.myAvgPx || r.myMidPx || r.leaderLastPx} ($${r.myFilledNotionalUsd.toFixed(2)}) | ` +
    `V:${r.curVirtualPos}->${r.afterVirtualPos} Pend:${r.pendBefore}->${r.pendAfter} | ` +
    `${slipStr} | ${latStr}${oidStr} | 详情:${r.reason}`
  );
}

export interface AuditLogFilterQuery {
  days?: number;
  mode?: string;
  leader?: string;
  market?: string;
  outcome?: string;
  q?: string;
  page?: number;
  pageSize?: number;
}

export interface AuditLogSummary {
  totalRecords: number;
  totalLeaderSourceFills: number;
  executedCount: number;
  liveExecutedCount: number;
  dryExecutedCount: number;
  queuedDustCount: number;
  skippedCount: number;
  failedCount: number;
  totalLeaderMatchedVolumeUsd: number;
  totalMyCopyVolumeUsd: number;
  avgLatencyMs: number | null;
  maxLatencyMs: number | null;
  avgSlippageVsLeaderBps: number | null;
  totalSlippageVsLeaderUsd: number;
  totalEstFeeUsd: number;
}

export function filterAuditRecords(
  records: CopyAuditRecord[],
  filters?: AuditLogFilterQuery,
  nowMs = Date.now()
): CopyAuditRecord[] {
  let list = [...records].sort((a, b) => b.createdAtMs - a.createdAtMs || b.seq - a.seq);

  const days = Number(filters?.days ?? 0);
  if (Number.isFinite(days) && days > 0) {
    const cutoff = nowMs - days * 86400_000;
    list = list.filter((r) => r.createdAtMs >= cutoff);
  }

  const mode = filters?.mode ?? 'all';
  if (mode === 'LIVE' || mode === 'DRY_RUN') {
    list = list.filter((r) => r.mode === mode);
  }

  const leader = filters?.leader ?? 'all';
  if (leader && leader !== 'all') {
    list = list.filter((r) => r.leaderAddress.toLowerCase() === leader.toLowerCase());
  }

  const market = filters?.market ?? 'all';
  if (market === 'main') {
    list = list.filter((r) => !r.isXyz);
  } else if (market === 'xyz') {
    list = list.filter((r) => r.isXyz);
  }

  const outcome = filters?.outcome ?? 'all';
  if (outcome === 'executed') {
    list = list.filter((r) => r.outcome === 'FILLED' || r.outcome === 'DRY_FILLED');
  } else if (outcome === 'queued') {
    list = list.filter((r) => r.outcome === 'QUEUED_DUST');
  } else if (outcome === 'skipped') {
    list = list.filter(
      (r) =>
        r.outcome === 'SKIPPED_PAUSED' ||
        r.outcome === 'SKIPPED_RISK' ||
        r.outcome === 'SKIPPED_UNSUPPORTED' ||
        r.outcome === 'SKIPPED_FLAT'
    );
  } else if (outcome === 'failed') {
    list = list.filter((r) => r.outcome === 'REJECTED' || r.outcome === 'ERROR');
  } else if (outcome && outcome !== 'all') {
    list = list.filter((r) => r.outcome === outcome);
  }

  const q = (filters?.q ?? '').trim().toLowerCase();
  if (q) {
    list = list.filter(
      (r) =>
        r.coin.toLowerCase().includes(q) ||
        r.leaderName.toLowerCase().includes(q) ||
        r.leaderAddress.toLowerCase().includes(q) ||
        r.reason.toLowerCase().includes(q) ||
        r.myActionLabel.toLowerCase().includes(q) ||
        String(r.myOid ?? '').includes(q) ||
        r.leaderFills.some(
          (f) =>
            f.tid.toLowerCase().includes(q) ||
            String(f.oid).includes(q) ||
            f.hash.toLowerCase().includes(q)
        )
    );
  }

  return list;
}

export function summarizeAuditRecords(records: CopyAuditRecord[]): AuditLogSummary {
  let totalLeaderSourceFills = 0;
  let liveExecutedCount = 0;
  let dryExecutedCount = 0;
  let queuedDustCount = 0;
  let skippedCount = 0;
  let failedCount = 0;
  let totalLeaderMatchedVolumeUsd = 0;
  let totalMyCopyVolumeUsd = 0;
  let latencySum = 0;
  let latencyCount = 0;
  let maxLatencyMs: number | null = null;
  let slipWeightSum = 0;
  let slipWeightDenom = 0;
  let totalSlippageVsLeaderUsd = 0;
  let totalEstFeeUsd = 0;

  for (const r of records) {
    totalLeaderSourceFills += r.leaderFillCount;
    totalLeaderMatchedVolumeUsd += r.leaderTotalNotionalUsd;

    if (r.outcome === 'FILLED') {
      liveExecutedCount += 1;
      totalMyCopyVolumeUsd += r.myFilledNotionalUsd;
    } else if (r.outcome === 'DRY_FILLED') {
      dryExecutedCount += 1;
      totalMyCopyVolumeUsd += r.myFilledNotionalUsd;
    } else if (r.outcome === 'QUEUED_DUST') {
      queuedDustCount += 1;
    } else if (r.outcome === 'REJECTED' || r.outcome === 'ERROR') {
      failedCount += 1;
    } else {
      skippedCount += 1;
    }

    if (r.latencyMs !== null && Number.isFinite(r.latencyMs)) {
      latencySum += r.latencyMs;
      latencyCount += 1;
      if (maxLatencyMs === null || r.latencyMs > maxLatencyMs) {
        maxLatencyMs = r.latencyMs;
      }
    }

    if (r.slippageVsLeaderBps !== null && r.myFilledNotionalUsd > 0) {
      slipWeightSum += r.slippageVsLeaderBps * r.myFilledNotionalUsd;
      slipWeightDenom += r.myFilledNotionalUsd;
    }
    if (r.slippageVsLeaderUsd !== null) {
      totalSlippageVsLeaderUsd += r.slippageVsLeaderUsd;
    }
    totalEstFeeUsd += r.estFeeUsd;
  }

  return {
    totalRecords: records.length,
    totalLeaderSourceFills,
    executedCount: liveExecutedCount + dryExecutedCount,
    liveExecutedCount,
    dryExecutedCount,
    queuedDustCount,
    skippedCount,
    failedCount,
    totalLeaderMatchedVolumeUsd: Number(totalLeaderMatchedVolumeUsd.toFixed(2)),
    totalMyCopyVolumeUsd: Number(totalMyCopyVolumeUsd.toFixed(2)),
    avgLatencyMs: latencyCount > 0 ? Math.round(latencySum / latencyCount) : null,
    maxLatencyMs,
    avgSlippageVsLeaderBps:
      slipWeightDenom > 0 ? Number((slipWeightSum / slipWeightDenom).toFixed(2)) : null,
    totalSlippageVsLeaderUsd: Number(totalSlippageVsLeaderUsd.toFixed(2)),
    totalEstFeeUsd: Number(totalEstFeeUsd.toFixed(2)),
  };
}

function csvCell(v: string | number | boolean | null | undefined): string {
  const s = v === null || v === undefined ? '' : String(v);
  return `"${s.replace(/"/g, '""')}"`;
}

export function exportAuditRecordsCsv(records: CopyAuditRecord[]): string {
  const headers = [
    '审计序号',
    '触发决策时间(UTC+8)',
    '运行模式',
    '大神名称',
    '大神地址',
    '市场分类',
    '币种',
    '事件类别',
    '执行结果',
    '我方动作',
    '大神首笔成交时间',
    '大神末笔成交时间',
    '跟单延迟(ms)',
    '接口耗时(ms)',
    '大神成交笔数',
    '大神净变动数量',
    '大神VWAP均价(USD)',
    '大神成交额(USD)',
    '大神已实现盈亏(USD)',
    '大神手续费(USD)',
    '大神TID列表',
    '大神OID列表',
    '我方净值(USD)',
    '大神净值(USD)',
    '配额权重(%)',
    '理论跟随比例',
    '本地虚拟仓位(前)',
    '本地虚拟仓位(后)',
    '蓄水池Pend(前)',
    '蓄水池Pend(后)',
    '目标下单量',
    '实盘/模拟成交量',
    '我方成交额(USD)',
    '盘口参考价(USD)',
    '限价滑点上限(USD)',
    '我方成交均价(USD)',
    '相对大神滑点(bps)',
    '相对大神滑点(USD)',
    '相对盘口滑点(bps)',
    '实际成交比例',
    '比例偏差(%)',
    '预估手续费(USD)',
    '我方订单OID',
    '详情与风控说明',
  ];

  const lines = [headers.join(',')];
  for (const r of records) {
    lines.push(
      [
        r.seq,
        csvCell(r.createdAtStr),
        csvCell(r.mode),
        csvCell(r.leaderName),
        csvCell(r.leaderAddress),
        csvCell(r.isXyz ? 'XYZ美股合约' : '主合约'),
        csvCell(r.coin),
        csvCell(r.category),
        csvCell(r.outcome),
        csvCell(r.myActionLabel),
        csvCell(r.leaderFirstFillStr),
        csvCell(r.leaderLastFillStr),
        r.latencyMs ?? '',
        r.orderRttMs ?? '',
        r.leaderFillCount,
        r.leaderNetSz,
        r.leaderVwapPx,
        r.leaderTotalNotionalUsd,
        r.leaderClosedPnlUsd,
        r.leaderTotalFeeUsd,
        csvCell(r.leaderFills.map((f) => f.tid).join(';')),
        csvCell(r.leaderFills.map((f) => f.oid).filter(Boolean).join(';')),
        r.myEquityUsd,
        r.leaderLiveEquityUsd,
        r.leaderWeightPct,
        r.ratio,
        r.curVirtualPos,
        r.afterVirtualPos,
        r.pendBefore,
        r.pendAfter,
        r.flooredExecSz,
        r.myFilledSz,
        r.myFilledNotionalUsd,
        r.myMidPx,
        r.myLimitPx,
        r.myAvgPx,
        r.slippageVsLeaderBps ?? '',
        r.slippageVsLeaderUsd ?? '',
        r.slippageVsMidBps ?? '',
        r.actualSizeRatio ?? '',
        r.ratioDriftPct ?? '',
        r.estFeeUsd,
        csvCell(r.myOid ?? ''),
        csvCell(r.reason),
      ].join(',')
    );
  }

  return '\uFEFF' + lines.join('\n');
}

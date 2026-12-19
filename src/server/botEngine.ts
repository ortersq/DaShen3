import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  ExchangeClient,
  HttpTransport,
  InfoClient,
  SubscriptionClient,
  WebSocketTransport,
} from '@nktkas/hyperliquid';
import { formatPrice, formatSize, SymbolConverter } from '@nktkas/hyperliquid/utils';
import { isAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import WebSocket from 'ws';
import {
  ENGINE_CONSTANTS,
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
  getDefaultLeadersList,
  isTradablePerpCoin,
  makeFillDedupKey,
  normalizeLeaderConfigs,
  planFullCloseOnLeaderFlat,
  prioritizeBatchesForFlush,
  roundHlPrice,
  shouldAdvanceRestPoll,
  shouldRetryOrphanClose,
  type FillEvent,
  type LeaderConfig,
  type LedgerUpdateEvent,
  type ManualLeaderInput,
} from '../engine/copyLogic';
import {
  alignLeaderCurves,
  computeLeader1yStats,
  extractDetailedLedgerEvents,
  mergePortfolioAllTimeWithMonth,
  parseLedgerCashflows,
  type Leader1yStats,
} from '../engine/performanceCurve';
import {
  replayLeaderFills,
  type LeaderTradeReplayStats,
} from '../engine/tradeReplay';
import { LeaderFillsStore, type StoredRawFill } from './fillsStore';
import { CopyAuditStore } from './auditStore';
import {
  buildCopyAuditRecord,
  exportAuditRecordsCsv,
  filterAuditRecords,
  formatAuditRecordLogLine,
  formatUtc8DateTimeMs,
  summarizeAuditRecords,
  type AuditLogFilterQuery,
  type CopyAuditCategory,
  type CopyAuditOutcome,
  type CopyAuditRecord,
  type ExtendedFillInput,
} from '../engine/auditLogger';
import {
  buildDailyDiagnosticConclusion,
  computeLeaderCycleStat,
  computePortfolioCycleStat,
  formatDailyReportText,
  formatTz8Second,
  isMorning9Am,
  isOpenFill,
  type NotificationDeliveryResult,
} from '../engine/dailyReport';
import type {
  CopyAuditLogsResponse,
  DailyReportData,
  DailyReportLeaderItem,
  DailyReportsResponse,
  DetailedTradeFill,
  DetailedTradesResponse,
  LeaderCycleStat,
  LeaderFillCoverage,
  LeaderPerformance1yResponse,
  LeaderTradesSummary,
  PortfolioCycleStat,
  RawRuntimeLogsResponse,
} from '../types/console';

interface TradeExecutionOutcome {
  filledSz: number;
  avgPx: number;
  midPx: number;
  limitPx: number;
  oid: number | null;
  orderRttMs: number;
  statusLabel: string;
  errorMsg: string;
  outcome: 'FILLED' | 'DRY_FILLED' | 'REJECTED' | 'ERROR' | 'SKIPPED_PAUSED' | 'SKIPPED_UNSUPPORTED';
}

export type KeyMode = 'unconfigured' | 'readonly' | 'full';

export interface HyperliquidCopyEngineOptions {
  /** Isolate state, logs and caches for deterministic tests or a sandboxed instance. */
  workDir?: string;
  infoClient?: InfoClient<any>;
  exchangeClient?: ExchangeClient | null;
}

export interface PositionSnapshot {
  dex: string;
  coin: string;
  side: '多' | '空';
  szi: number;
  entryPx: number;
  notional: number;
  upnl: number;
  lev: string | number;
}

export interface AccountSnapshot {
  configured: boolean;
  equity: number | null;
  notional: number | null;
  upnl: number | null;
  spotStables: number | null;
  perpAv: number | null;
  leverage: number | null;
  positions: PositionSnapshot[];
  updatedAt: string | null;
  updatedTs: number;
}

export interface RecentLeaderFill {
  tid: string;
  time: number;
  coin: string;
  side: string;
  dir: string;
  sz: number;
  px: number;
  notional: number;
  closedPnl: number;
}

export interface LeaderSnapshot {
  address: string;
  name: string;
  triWeight: number;
  dualWeight: number;
  weight: number;
  initEquity: number;
  liveEquity: number | null;
  inflow24h: number | null;
  ratio: number;
  paused: boolean;
  onlyReduce: boolean;
  manualPaused: boolean;
  autoPaused: boolean;
  pauseReason: string;
  virtualPos: Record<string, number>;
  pendingDelta: Record<string, number>;
  onchainPositions: PositionSnapshot[];
  recentFills: RecentLeaderFill[];
  lastFetchedAt: string | null;
  fetchError: string | null;
}

interface PersistedBotState {
  /** Wallet that owns this ledger; prevents cross-wallet attribution leakage. */
  ownerAddress?: string;
  stateMode?: 'DRY_RUN' | 'LIVE';
  savedAtMs?: number;
  virtualPos: Record<string, Record<string, number>>;
  pendingDelta: Record<string, Record<string, number>>;
  lastRestPoll: number;
  processedTids: Record<string, number>;
  onlyReduce: Record<string, boolean>;
  manualPaused: Record<string, boolean>;
  globalManualPause: boolean;
  globalPauseReason: string;
  openTimestamps: number[];
  lastCoinWave: Record<string, number>;
  orderClientIds: Record<string, string>;
  lastHeartbeatDate: string;
  tier?: number;
  wasDual: boolean;
}

interface PersistedRuntimeSettings {
  version: 1;
  dryRun: boolean;
  followXyz: boolean;
  notifyWebhookUrl: string;
  tgBotToken: string;
  tgChatId: string;
  updatedAtMs: number;
}

function isSafeWebhookUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '0.0.0.0' ||
      host === '::1' ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      host.startsWith('169.254.') ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function maskAddress(addr: string): string {
  if (!addr || addr.length < 12) return '';
  return `${addr.slice(0, 6)}...${addr.slice(-4)}`;
}

function makeClientOrderId(seed: string): `0x${string}` {
  // Hyperliquid cloid is a 16-byte hex value. A deterministic seed lets the
  // same unresolved batch/retry reuse the same client order ID after a crash.
  return `0x${crypto.createHash('sha256').update(seed).digest('hex').slice(0, 32)}` as `0x${string}`;
}

function createEmptyState(leaderAddresses: string[]): PersistedBotState {
  const virtualPos: Record<string, Record<string, number>> = {};
  const pendingDelta: Record<string, Record<string, number>> = {};
  const onlyReduce: Record<string, boolean> = {};
  const manualPaused: Record<string, boolean> = {};
  for (const a of leaderAddresses) {
    virtualPos[a] = {};
    pendingDelta[a] = {};
    onlyReduce[a] = false;
    manualPaused[a] = false;
  }
  return {
    virtualPos,
    pendingDelta,
    lastRestPoll: 0,
    processedTids: {},
    onlyReduce,
    manualPaused,
    globalManualPause: false,
    globalPauseReason: '',
    openTimestamps: [],
    lastCoinWave: {},
    orderClientIds: {},
    lastHeartbeatDate: '',
    tier: 1,
    wasDual: false,
  };
}

export class HyperliquidCopyEngine {
  private startTimeMs = Date.now();
  private dryRun = process.env.DRY_RUN !== 'false';
  private followXyz =
    process.env.FOLLOW_XYZ !== undefined
      ? process.env.FOLLOW_XYZ === 'true'
      : ENGINE_CONSTANTS.FOLLOW_XYZ;
  private notifyInDryRun = process.env.NOTIFY_IN_DRY_RUN === 'true';

  private masterAddress = '';
  private agentPrivateKey = '';
  private tgBotToken = (process.env.TG_BOT_TOKEN ?? '').trim();
  private tgChatId = (process.env.TG_CHAT_ID ?? '').trim();
  private notifyWebhookUrl = (process.env.NOTIFY_WEBHOOK_URL ?? '').trim();

  private httpTransport = new HttpTransport({ timeout: 15000 });
  private infoClient: InfoClient<any> = new InfoClient({ transport: this.httpTransport });
  private symbolConverter: SymbolConverter | null = null;
  private exchangeClient: ExchangeClient | null = null;
  private wsTransport: WebSocketTransport | null = null;
  private subClient: SubscriptionClient | null = null;
  private wsConnected = false;

  private leadersMap: Record<string, LeaderConfig> = {};
  private leaderOrder: string[] = [];
  private state: PersistedBotState = createEmptyState([]);
  private minSessionIngestMs = Date.now();
  private seenTids = new Map<string, number>();
  private fillBuffer = new Map<string, FillEvent[]>();
  private bufferFirstArrival = new Map<string, number>();
  private bufferLastArrival = new Map<string, number>();
  private leverageSetCoins = new Set<string>();
  private coinMaxLeverage = new Map<string, number>();
  private lastSymbolReloadMs = 0;
  private stateEpoch = 0;
  private isReconciling = false;
  private lastReconciliationSignature = '';
  private lastOrphanCloseRetryMs = new Map<string, number>();
  private notifyCooldown = new Map<string, number>();
  private recentLogs: string[] = [];

  private accountAbstractionMode = '未配置';
  private autoModeDesc = '未配置主钱包地址（只读监控公开大神，不展示虚假账户数据）';
  private liveWeights: Record<string, number> = {};
  private liveRatios: Record<string, number> = {};
  private leaderLiveEquities: Record<string, number | null> = {};
  private leaderInflow24h: Record<string, number | null> = {};
  private leaderAutoPaused: Record<string, boolean> = {};
  private leaderPauseReason: Record<string, string> = {};
  private leaderOnchainPositions: Record<string, PositionSnapshot[]> = {};
  private leaderRecentFills: Record<string, RecentLeaderFill[]> = {};
  private leaderLastFetchedAt: Record<string, string | null> = {};
  private leaderLastFetchSuccessMs: Record<string, number> = {};
  private leaderFetchErrors: Record<string, string | null> = {};

  private accountSnapshot: AccountSnapshot = {
    configured: false,
    equity: null,
    notional: null,
    upnl: null,
    spotStables: null,
    perpAv: null,
    leverage: null,
    positions: [],
    updatedAt: null,
    updatedTs: 0,
  };
  private accountSnapshotComplete = false;

  private batchTimer: NodeJS.Timeout | null = null;
  private snapshotTimer: NodeJS.Timeout | null = null;
  private ratioTimer: NodeJS.Timeout | null = null;
  private restPollTimer: NodeJS.Timeout | null = null;
  private cleanupTimer: NodeJS.Timeout | null = null;
  private isFlushing = false;
  private isPolling = false;
  private wsConnecting = false;
  private lastWsReconnectAttemptMs = 0;
  private isGeneratingDailyReport = false;
  private dailyReportInFlight: Promise<DailyReportData> | null = null;
  private tradeLockTail: Promise<void> = Promise.resolve();
  private tradeLockHeld = false;
  private statePersistenceFailed = false;
  private started = false;
  private readonly workDir: string;
  private readonly fillsStore: LeaderFillsStore;
  private readonly auditStore: CopyAuditStore;
  private portfolioHistoryCache = new Map<
    string,
    {
      timestamp: number;
      port: any[];
      ledgerEvents: any[];
    }
  >();
  private detailedTradesCache: {
    timestamp: number;
    days: number;
    allTrades: DetailedTradeFill[];
    summaryAll: LeaderTradesSummary;
    summaries: Record<string, LeaderTradesSummary>;
    coverageByLeader: Record<string, LeaderFillCoverage>;
  } | null = null;
  private performance1yCache: Record<
    string,
    {
      timestamp: number;
      data: LeaderPerformance1yResponse;
    }
  > = {};

  constructor(options: HyperliquidCopyEngineOptions = {}) {
    this.workDir = path.resolve(options.workDir ?? process.cwd());
    this.fillsStore = new LeaderFillsStore(path.join(this.workDir, '.cache', 'hl_fills'));
    this.auditStore = new CopyAuditStore(path.join(this.workDir, '.cache'));
    if (options.infoClient) this.infoClient = options.infoClient;
    if (options.exchangeClient !== undefined) this.exchangeClient = options.exchangeClient;
    this.loadLeadersConfig();
    this.state = createEmptyState(this.leaderOrder);
    this.auditStore.init();
    this.recentLogs = this.auditStore.readRuntimeLogTail(500);
    this.loadRuntimeSettings();
  }

  private getRuntimeSettingsFilePath(): string {
    return path.resolve(this.workDir, 'runtime_settings.json');
  }

  private loadRuntimeSettings(): void {
    const filePath = this.getRuntimeSettingsFilePath();
    if (!fs.existsSync(filePath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as Partial<PersistedRuntimeSettings>;
      if (!raw || raw.version !== 1) throw new Error('unsupported settings version');
      const nextDryRun = typeof raw.dryRun === 'boolean' ? raw.dryRun : this.dryRun;
      const nextFollowXyz = typeof raw.followXyz === 'boolean' ? raw.followXyz : this.followXyz;
      let nextWebhook = this.notifyWebhookUrl;
      if (typeof raw.notifyWebhookUrl === 'string') {
        const url = raw.notifyWebhookUrl.trim();
        if (url && !isSafeWebhookUrl(url)) throw new Error('invalid persisted webhook URL');
        nextWebhook = url;
      }
      const nextTgToken = typeof raw.tgBotToken === 'string' ? raw.tgBotToken.trim() : this.tgBotToken;
      const nextTgChatId = typeof raw.tgChatId === 'string' ? raw.tgChatId.trim() : this.tgChatId;
      // Assign only after the whole file passed validation.
      this.dryRun = nextDryRun;
      this.followXyz = nextFollowXyz;
      this.notifyWebhookUrl = nextWebhook;
      this.tgBotToken = nextTgToken;
      this.tgChatId = nextTgChatId;
      this.logMsg(
        `[运行设置] 已载入持久化覆盖: 模式=${this.dryRun ? 'DRY_RUN' : 'LIVE'} | XYZ=${this.followXyz ? '开启' : '关闭'}`
      );
    } catch (e) {
      // Do not silently trust a partially corrupted file or disable safety
      // switches from it. Fall back to environment defaults and make the
      // degraded startup visible in the runtime log.
      this.logMsg(
        `[运行设置] 持久化文件无效，已使用环境变量默认值: ${e instanceof Error ? e.message : String(e)}`
      );
    }
  }

  private saveRuntimeSettings(next: Pick<PersistedRuntimeSettings, 'dryRun' | 'followXyz' | 'notifyWebhookUrl' | 'tgBotToken' | 'tgChatId'>): boolean {
    const filePath = this.getRuntimeSettingsFilePath();
    const data: PersistedRuntimeSettings = {
      version: 1,
      ...next,
      updatedAtMs: Date.now(),
    };
    try {
      const tmp = `${filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
      try {
        fs.chmodSync(tmp, 0o600);
      } catch {
        // Windows may not support POSIX modes; file remains local to the app owner.
      }
      fs.renameSync(tmp, filePath);
      try {
        fs.chmodSync(filePath, 0o600);
      } catch {
        // best effort
      }
      return true;
    } catch (e) {
      this.logMsg(
        `[运行设置] 持久化失败，本次设置未生效: ${e instanceof Error ? e.message : String(e)}`
      );
      return false;
    }
  }

  private getLeadersConfigFilePath(): string {
    return path.resolve(this.workDir, 'leaders_config.json');
  }

  private getOrderedLeaders(): LeaderConfig[] {
    return this.leaderOrder.map((addr) => this.leadersMap[addr]).filter(Boolean);
  }

  private getAllTrackedAddresses(): string[] {
    return Array.from(
      new Set([...this.leaderOrder, ...Object.keys(this.state.virtualPos ?? {})])
    );
  }

  private syncLeaderTrackingMaps(preserveExisting = false): void {
    const tracked = this.getAllTrackedAddresses();
    const nextWeights: Record<string, number> = {};
    const nextRatios: Record<string, number> = {};
    const nextEquities: Record<string, number | null> = {};
    const nextInflows: Record<string, number | null> = {};
    const nextAutoPaused: Record<string, boolean> = {};
    const nextPauseReason: Record<string, string> = {};
    const nextPositions: Record<string, PositionSnapshot[]> = {};
    const nextFills: Record<string, RecentLeaderFill[]> = {};
    const nextFetchedAt: Record<string, string | null> = {};
    const nextErrors: Record<string, string | null> = {};

    for (const addr of tracked) {
      const cfg = this.leadersMap[addr];
      nextWeights[addr] = cfg ? cfg.triWeight : (this.liveWeights[addr] ?? 0);
      nextRatios[addr] = preserveExisting ? (this.liveRatios[addr] ?? 0) : 0;
      nextEquities[addr] = preserveExisting ? (this.leaderLiveEquities[addr] ?? null) : null;
      nextInflows[addr] = preserveExisting ? (this.leaderInflow24h[addr] ?? null) : null;
      nextAutoPaused[addr] = preserveExisting ? (this.leaderAutoPaused[addr] ?? false) : false;
      nextPauseReason[addr] = preserveExisting ? (this.leaderPauseReason[addr] ?? '') : '';
      nextPositions[addr] = preserveExisting ? (this.leaderOnchainPositions[addr] ?? []) : [];
      nextFills[addr] = preserveExisting ? (this.leaderRecentFills[addr] ?? []) : [];
      nextFetchedAt[addr] = preserveExisting ? (this.leaderLastFetchedAt[addr] ?? null) : null;
      nextErrors[addr] = preserveExisting ? (this.leaderFetchErrors[addr] ?? null) : null;
    }

    this.liveWeights = nextWeights;
    this.liveRatios = nextRatios;
    this.leaderLiveEquities = nextEquities;
    this.leaderInflow24h = nextInflows;
    this.leaderAutoPaused = nextAutoPaused;
    this.leaderPauseReason = nextPauseReason;
    this.leaderOnchainPositions = nextPositions;
    this.leaderRecentFills = nextFills;
    this.leaderLastFetchedAt = nextFetchedAt;
    this.leaderFetchErrors = nextErrors;
  }

  private loadLeadersConfig(): void {
    const filePath = this.getLeadersConfigFilePath();
    let inputs: ManualLeaderInput[] | null = null;
    try {
      if (fs.existsSync(filePath)) {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
        if (Array.isArray(parsed) && parsed.length > 0) {
          inputs = parsed as ManualLeaderInput[];
        }
      }
    } catch {
      inputs = null;
    }

    try {
      const normalized = normalizeLeaderConfigs(inputs ?? getDefaultLeadersList());
      this.leadersMap = normalized.leadersMap;
      this.leaderOrder = normalized.leaderOrder;
    } catch {
      const fallback = normalizeLeaderConfigs(getDefaultLeadersList());
      this.leadersMap = fallback.leadersMap;
      this.leaderOrder = fallback.leaderOrder;
    }
    this.syncLeaderTrackingMaps(false);
  }

  private saveLeadersConfig(): void {
    const filePath = this.getLeadersConfigFilePath();
    try {
      const payload: ManualLeaderInput[] = this.getOrderedLeaders().map((cfg) => ({
        address: cfg.address,
        name: cfg.name,
        weightPct: Number((cfg.triWeight * 100).toFixed(4)),
        initEquity: cfg.initEquity,
      }));
      const tmp = `${filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf-8');
      fs.renameSync(tmp, filePath);
    } catch {
      // ignore disk write issues in read-only containers
    }
  }

  private getStateFilePath(): string {
    return path.resolve(this.workDir, this.dryRun ? 'copy_state_dry.json' : 'copy_state_live.json');
  }

  private getPerpDexs(): string[] {
    return this.followXyz ? ['', 'xyz'] : [''];
  }

  private formatTsTz8(date = new Date()): string {
    return date.toLocaleString('zh-CN', {
      timeZone: 'Asia/Shanghai',
      hour12: false,
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  }

  private formatHmsTz8(date = new Date()): string {
    return date.toLocaleTimeString('zh-CN', {
      timeZone: 'Asia/Shanghai',
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  }

  private logMsg(msg: string): void {
    const line = `[${formatUtc8DateTimeMs(Date.now())}] ${msg}`;
    console.log(line);
    this.recentLogs.push(line);
    if (this.recentLogs.length > 500) {
      this.recentLogs.shift();
    }
    this.auditStore.appendRuntimeLogLine(line);

    if (
      msg.includes('[实际成交]') ||
      msg.includes('[紧急]') ||
      msg.includes('[熔断]') ||
      msg.includes('对账差异') ||
      msg.includes('[对账保护]') ||
      msg.includes('[调权保护]') ||
      msg.includes('[订单结果未知]')
    ) {
      void this.sendPhoneNotify(line);
    } else if (msg.includes('[模拟下单]') && this.notifyInDryRun) {
      void this.sendPhoneNotify(line);
    } else if (msg.includes('[下单被拒]') || msg.includes('[执行异常]')) {
      void this.sendPhoneNotify(line, 'err_reject', 60);
    } else if (msg.includes('[总杠杆封顶]')) {
      void this.sendPhoneNotify(line, 'lev_block', 60);
    }
  }

  private inferAuditCategory(
    fills: ExtendedFillInput[],
    curV: number,
    isIncreasingRisk: boolean,
    afterVirtualPos: number
  ): CopyAuditCategory {
    const hasFlip = fills.some((f) => String(f.dir ?? '').includes('>'));
    if (hasFlip || (Math.abs(curV) > 1e-8 && curV * afterVirtualPos < -1e-8)) {
      return 'FLIP';
    }
    if (Math.abs(curV) <= 1e-8) {
      return 'OPEN';
    }
    if (isIncreasingRisk) {
      return 'ADD';
    }
    if (Math.abs(afterVirtualPos) <= 1e-8) {
      return 'CLOSE';
    }
    return 'REDUCE';
  }

  private recordCopyAudit(params: {
    leaderAddress: string;
    leaderName: string;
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
  }): CopyAuditRecord {
    const cfg = this.leadersMap[params.leaderAddress];
    const weight = cfg ? (this.liveWeights[params.leaderAddress] ?? cfg.triWeight) : 0;
    const record = buildCopyAuditRecord({
      seq: this.auditStore.allocateSeq(),
      mode: this.dryRun ? 'DRY_RUN' : 'LIVE',
      leaderWeightPct: Number((weight * 100).toFixed(2)),
      leaderInitEquityUsd: cfg?.initEquity ?? 0,
      leaderLiveEquityUsd: this.leaderLiveEquities[params.leaderAddress] ?? 0,
      myEquityUsd: this.accountSnapshot.equity ?? 0,
      ratio: this.liveRatios[params.leaderAddress] ?? 0,
      ...params,
    });
    this.auditStore.appendRecord(record);
    this.logMsg(formatAuditRecordLogLine(record));
    return record;
  }

  public hasNotifyConfigured(): boolean {
    return Boolean(
      (this.tgBotToken && this.tgChatId) ||
        (this.notifyWebhookUrl && isSafeWebhookUrl(this.notifyWebhookUrl))
    );
  }

  private async deliverNotification(
    url: string,
    init: RequestInit | undefined,
    channel: 'telegram' | 'webhook',
    label: string
  ): Promise<NotificationDeliveryResult> {
    try {
      const resp = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(10000),
      });
      const rawText = await resp.text().catch(() => '');
      let body: any = null;
      try {
        body = rawText ? JSON.parse(rawText) : null;
      } catch {
        body = null;
      }
      let providerError = '';
      if (body && typeof body === 'object') {
        if (body.ok === false) providerError = String(body.description ?? body.message ?? 'provider returned ok=false');
        const code = body.errcode ?? body.code ?? body.StatusCode;
        if (!providerError && code !== undefined && code !== null) {
          const numericCode = Number(code);
          if (Number.isFinite(numericCode) && numericCode !== 0 && numericCode !== 200) {
            providerError = `provider code ${code}: ${String(body.errmsg ?? body.msg ?? body.message ?? '')}`;
          }
        }
      }
      if (!resp.ok) {
        return {
          channel,
          configured: true,
          delivered: false,
          httpStatus: resp.status,
          error: `${label}: HTTP ${resp.status}${providerError ? ` (${providerError})` : ''}`,
        };
      }
      if (providerError) {
        return { channel, configured: true, delivered: false, httpStatus: resp.status, error: `${label}: ${providerError}` };
      }
      return { channel, configured: true, delivered: true, httpStatus: resp.status };
    } catch (e) {
      return {
        channel,
        configured: true,
        delivered: false,
        error: `${label}: ${e instanceof Error ? e.message : String(e)}`,
      };
    }
  }

  /**
   * Attempts each configured channel and reports the actual delivery result.
   * Never throws: callers decide whether failure must pause/alert or just log.
   */
  private async sendPhoneNotify(
    text: string,
    cooldownKey?: string,
    cooldownSec = 60
  ): Promise<NotificationDeliveryResult[]> {
    const results: NotificationDeliveryResult[] = [];
    const tgConfigured = Boolean(this.tgBotToken && this.tgChatId);
    const webhookConfigured = Boolean(this.notifyWebhookUrl && isSafeWebhookUrl(this.notifyWebhookUrl));
    if (!tgConfigured && !webhookConfigured) return results;
    if (cooldownKey) {
      const nowS = Date.now() / 1000;
      const last = this.notifyCooldown.get(cooldownKey) ?? 0;
      if (nowS - last < cooldownSec) return results;
    }

    if (tgConfigured) {
      const rawToken = this.tgBotToken;
      const label = 'Telegram';
      // Redact the Bot Token from any error surfaced to the UI or logs.
      const safeLabel = `Telegram`;
      const result = await this.deliverNotification(
        `https://api.telegram.org/bot${rawToken}/sendMessage`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: this.tgChatId, text }),
        },
        'telegram',
        label
      );
      results.push(
        result.error
          ? { ...result, error: result.error.replaceAll(rawToken, '<redacted>').replace(label, safeLabel) }
          : result
      );
    }

    if (webhookConfigured) {
      const wh = this.notifyWebhookUrl.trim();
      const whLow = wh.toLowerCase();
      let result: NotificationDeliveryResult;
      if (whLow.includes('api.day.app')) {
        result = await this.deliverNotification(
          buildBarkNotifyUrl(wh, 'HL跟单提醒', text),
          undefined,
          'webhook',
          'Bark'
        );
      } else if (whLow.includes('dingtalk') || whLow.includes('qyapi.weixin.qq.com')) {
        result = await this.deliverNotification(
          wh,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ msgtype: 'text', text: { content: text } }),
          },
          'webhook',
          '钉钉/企业微信'
        );
      } else {
        result = await this.deliverNotification(
          wh,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ msg_type: 'text', content: { text } }),
          },
          'webhook',
          'Webhook'
        );
      }
      results.push(result);
    }

    if (cooldownKey) {
      const allConfiguredDelivered = results.length > 0 && results.every((r) => r.delivered);
      if (allConfiguredDelivered) this.notifyCooldown.set(cooldownKey, Date.now() / 1000);
    }
    return results;
  }

  private loadState(): void {
    const stateFile = this.getStateFilePath();
    let loaded: Partial<PersistedBotState> | null = null;
    try {
      if (fs.existsSync(stateFile)) {
        loaded = JSON.parse(fs.readFileSync(stateFile, 'utf-8')) as Partial<PersistedBotState>;
      }
    } catch {
      loaded = null;
    }

    const currentOwner = this.masterAddress.trim().toLowerCase();
    if (loaded) {
      const savedOwner = typeof loaded.ownerAddress === 'string' ? loaded.ownerAddress.toLowerCase() : '';
      const savedMode = loaded.stateMode;
      const currentMode = this.dryRun ? 'DRY_RUN' : 'LIVE';
      if (!savedOwner) {
        // Legacy unowned files cannot be safely attributed after a wallet or
        // mode change. Ignore them; startup reconciliation will fail closed if
        // there is any real on-chain exposure to explain.
        this.logMsg('[状态保护] 发现未绑定钱包的旧版状态文件，已忽略，不将其载入当前账户');
        loaded = null;
      } else if (!currentOwner || savedOwner !== currentOwner) {
        this.logMsg('[状态保护] 状态文件属于其他主钱包，已忽略，防止跨账户串用待补平队列');
        loaded = null;
      } else if (savedMode && savedMode !== currentMode) {
        this.logMsg('[状态保护] 状态文件模式与当前运行模式不符，已忽略');
        loaded = null;
      }
    }

    const base = createEmptyState(this.leaderOrder);
    if (loaded && loaded.virtualPos && loaded.pendingDelta) {
      const allAddrs = new Set<string>([
        ...this.leaderOrder,
        ...Object.keys(loaded.virtualPos).filter((a) =>
          Object.values(loaded.virtualPos?.[a] ?? {}).some((v) => Math.abs(v) > 1e-8)
        ),
      ]);
      const virtualPos: Record<string, Record<string, number>> = {};
      const pendingDelta: Record<string, Record<string, number>> = {};
      const onlyReduce: Record<string, boolean> = {};
      const manualPaused: Record<string, boolean> = {};
      for (const a of allAddrs) {
        virtualPos[a] = loaded.virtualPos[a] ?? {};
        pendingDelta[a] = loaded.pendingDelta[a] ?? {};
        onlyReduce[a] = Boolean(loaded.onlyReduce?.[a]);
        manualPaused[a] = Boolean(loaded.manualPaused?.[a]);
      }
      this.state = {
        ...base,
        ...loaded,
        virtualPos,
        pendingDelta,
        onlyReduce,
        manualPaused,
        processedTids: loaded.processedTids ?? {},
        openTimestamps: Array.isArray(loaded.openTimestamps) ? loaded.openTimestamps : [],
        lastCoinWave: loaded.lastCoinWave && typeof loaded.lastCoinWave === 'object' ? loaded.lastCoinWave : {},
        orderClientIds:
          loaded.orderClientIds && typeof loaded.orderClientIds === 'object'
            ? loaded.orderClientIds
            : {},
      };
    } else {
      this.state = base;
    }

    const nowMs = Date.now();
    const prevPollMs = Number(this.state.lastRestPoll || 0);
    if (
      prevPollMs > 0 &&
      nowMs - prevPollMs > 0 &&
      nowMs - prevPollMs <= ENGINE_CONSTANTS.MAX_RESTART_BACKFILL_MS
    ) {
      this.state.lastRestPoll = prevPollMs;
      this.minSessionIngestMs = prevPollMs - 120000;
    } else {
      this.state.lastRestPoll = nowMs;
      this.minSessionIngestMs = nowMs;
    }
  }

  private saveState(): boolean {
    if (this.getKeyMode() === 'unconfigured') return false;
    const stateFile = this.getStateFilePath();
    try {
      const tmp = `${stateFile}.tmp`;
      const payload: PersistedBotState = {
        ...this.state,
        ownerAddress: this.masterAddress.trim().toLowerCase(),
        stateMode: this.dryRun ? 'DRY_RUN' : 'LIVE',
        savedAtMs: Date.now(),
      };
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf-8');
      fs.renameSync(tmp, stateFile);
      if (this.statePersistenceFailed) {
        this.statePersistenceFailed = false;
        this.logMsg('[状态保护] 状态持久化已恢复；后续新增风险将按正常规则重新评估');
      }
      return true;
    } catch (e) {
      this.statePersistenceFailed = true;
      this.logMsg(
        `[状态保护] 状态落盘失败，已暂停新增风险并保留内存账本: ${e instanceof Error ? e.message : String(e)}`
      );
      return false;
    }
  }

  private getOrCreateOrderSeed(scopeKey: string, prefix: string): string {
    const existing = this.state.orderClientIds?.[scopeKey];
    if (existing) return existing;
    const seed = `${prefix}:${crypto.randomBytes(16).toString('hex')}`;
    if (!this.state.orderClientIds) this.state.orderClientIds = {};
    this.state.orderClientIds[scopeKey] = seed;
    // Persist the idempotency seed before submitting an order that has no
    // naturally unique leader tid (orphan-close retries).
    if (!this.saveState()) {
      delete this.state.orderClientIds[scopeKey];
      return '';
    }
    return seed;
  }

  private clearOrderSeed(scopeKey: string): boolean {
    if (!this.state.orderClientIds?.[scopeKey]) return false;
    delete this.state.orderClientIds[scopeKey];
    return true;
  }

  public getKeyMode(): KeyMode {
    if (!this.masterAddress) return 'unconfigured';
    if (!this.agentPrivateKey) return 'readonly';
    return 'full';
  }

  public async start(): Promise<void> {
    if (this.started) return;
    this.started = true;

    const envMaster = (process.env.MASTER_ADDRESS ?? '').trim();
    const envAgent = (process.env.AGENT_PRIVATE_KEY ?? '').trim();

    if (envMaster && isAddress(envMaster) && !envMaster.includes('你的')) {
      this.masterAddress = envMaster;
    }
    if (envAgent && !envAgent.includes('你的') && envAgent.length >= 64) {
      this.agentPrivateKey = envAgent.startsWith('0x') ? envAgent : `0x${envAgent}`;
    }

    this.loadState();
    await this.initClients();

    if (this.getKeyMode() === 'unconfigured') {
      this.logMsg('系统已就绪（未配置主钱包地址与 API 私钥 — 仅实时同步公开大神数据，不展示任何虚假个人账户数据）');
    } else {
      this.logMsg(
        `引擎启动 | 模式: ${this.dryRun ? '模拟演习 DRY_RUN' : '实盘 LIVE'} | 密钥状态: ${
          this.getKeyMode() === 'full' ? '完整签名就绪' : '只读主地址监控'
        } | XYZ: ${this.followXyz}`
      );
    }

    await this.refreshAll(true);
    this.reconcileOnStartup();
    this.setupSchedulers();

    if (this.getKeyMode() !== 'unconfigured') {
      await this.connectWebSocket();
    }
  }

  private async refreshCoinMaxLeverage(): Promise<void> {
    try {
      const mainMeta = await this.infoClient.meta();
      for (const item of mainMeta?.universe ?? []) {
        if (item.name && typeof item.maxLeverage === 'number' && item.maxLeverage > 0) {
          this.coinMaxLeverage.set(item.name, item.maxLeverage);
        }
      }
      if (this.followXyz) {
        const xyzMeta = await this.infoClient.meta({ dex: 'xyz' }).catch(() => null);
        for (const item of xyzMeta?.universe ?? []) {
          if (item.name && typeof item.maxLeverage === 'number' && item.maxLeverage > 0) {
            this.coinMaxLeverage.set(item.name, item.maxLeverage);
          }
        }
      }
    } catch {
      // keep existing leverage cache on transient meta error
    }
  }

  private async ensureSymbolLoaded(coin: string): Promise<boolean> {
    if (
      this.symbolConverter &&
      this.symbolConverter.getAssetId(coin) !== undefined &&
      this.symbolConverter.getSzDecimals(coin) !== undefined
    ) {
      return true;
    }
    const now = Date.now();
    if (now - this.lastSymbolReloadMs < 60_000) {
      return false;
    }
    this.lastSymbolReloadMs = now;
    try {
      if (this.symbolConverter) {
        await this.symbolConverter.reload();
      } else {
        this.symbolConverter = await SymbolConverter.create({
          transport: this.httpTransport,
          dexs: this.followXyz ? ['xyz'] : false,
        });
      }
      await this.refreshCoinMaxLeverage();
      return (
        this.symbolConverter.getAssetId(coin) !== undefined &&
        this.symbolConverter.getSzDecimals(coin) !== undefined
      );
    } catch {
      return false;
    }
  }

  private async initClients(): Promise<void> {
    try {
      this.symbolConverter = await SymbolConverter.create({
        transport: this.httpTransport,
        dexs: this.followXyz ? ['xyz'] : false,
      });
      this.lastSymbolReloadMs = Date.now();
      await this.refreshCoinMaxLeverage();
    } catch (e) {
      this.logMsg(`初始化币种精度表异常: ${e instanceof Error ? e.message : String(e)}`);
    }

    if (this.agentPrivateKey && this.masterAddress) {
      try {
        const wallet = privateKeyToAccount(this.agentPrivateKey as `0x${string}`);
        this.exchangeClient = new ExchangeClient({
          transport: this.httpTransport,
          wallet,
        });
      } catch (e) {
        this.exchangeClient = null;
        this.agentPrivateKey = '';
        this.logMsg(`API Wallet 私钥格式无效，已降级为只读模式: ${e instanceof Error ? e.message : String(e)}`);
      }
    } else {
      this.exchangeClient = null;
    }
  }

  private resetTransientBuffers(): void {
    this.fillBuffer.clear();
    this.bufferFirstArrival.clear();
    this.bufferLastArrival.clear();
    this.seenTids.clear();
    this.lastOrphanCloseRetryMs.clear();
  }

  /**
   * Move ledger files out of the active state namespace when ownership is
   * cleared or changes. They remain available for manual audit under .cache.
   */
  private archiveStateFiles(reason: string): boolean {
    const archiveDir = path.join(this.workDir, '.cache', 'state-archive');
    const stamp = new Date().toISOString().replace(/[-:.]/g, '');
    try {
      fs.mkdirSync(archiveDir, { recursive: true, mode: 0o700 });
      for (const name of ['copy_state_dry.json', 'copy_state_live.json']) {
        const src = path.join(this.workDir, name);
        if (!fs.existsSync(src)) continue;
        fs.renameSync(src, path.join(archiveDir, `${name}.${reason}.${stamp}.bak`));
      }
      return true;
    } catch (e) {
      this.logMsg(
        `[状态保护] 归档旧账本失败，已取消钱包变更: ${e instanceof Error ? e.message : String(e)}`
      );
      return false;
    }
  }

  public async configureWallet(params: {
    masterAddress?: string;
    agentPrivateKey?: string;
    clear?: boolean;
  }): Promise<{ keyMode: KeyMode; message: string }> {
    const releaseTradeLock = await this.acquireTradeLock();
    try {
      return await this.configureWalletLocked(params);
    } finally {
      releaseTradeLock();
    }
  }

  private async configureWalletLocked(params: {
    masterAddress?: string;
    agentPrivateKey?: string;
    clear?: boolean;
  }): Promise<{ keyMode: KeyMode; message: string }> {
    if (params.clear) {
      if (!this.archiveStateFiles('cleared')) {
        throw new Error('旧账本归档失败，钱包未被清除，请检查磁盘权限');
      }
      this.stateEpoch += 1;
      this.resetTransientBuffers();
      this.leverageSetCoins.clear();
      this.masterAddress = '';
      this.agentPrivateKey = '';
      this.exchangeClient = null;
      this.state = createEmptyState(this.leaderOrder);
      this.accountAbstractionMode = '未配置';
      this.accountSnapshotComplete = false;
      this.statePersistenceFailed = false;
      this.leaderLastFetchSuccessMs = {};
      this.autoModeDesc = '未配置主钱包地址（只读监控公开大神，不展示虚假账户数据）';
      this.accountSnapshot = {
        configured: false,
        equity: null,
        notional: null,
        upnl: null,
        spotStables: null,
        perpAv: null,
        leverage: null,
        positions: [],
        updatedAt: null,
        updatedTs: 0,
      };
      this.liveRatios = Object.fromEntries(this.leaderOrder.map((addr) => [addr, 0]));
      await this.disconnectWebSocket();
      this.logMsg('已清除当前会话的主钱包地址与私钥配置，切换回未配置空状态');
      return { keyMode: 'unconfigured', message: '已断开钱包连接' };
    }

    const nextMaster = (params.masterAddress ?? '').trim();
    if (!nextMaster || !isAddress(nextMaster)) {
      throw new Error('请输入有效的 42 位 0x 开头 EVM 主钱包地址');
    }

    const nextKeyRaw = (params.agentPrivateKey ?? '').trim();
    let normalizedKey = '';
    if (nextKeyRaw) {
      normalizedKey = nextKeyRaw.startsWith('0x') ? nextKeyRaw : `0x${nextKeyRaw}`;
      // validate format via privateKeyToAccount
      privateKeyToAccount(normalizedKey as `0x${string}`);
    }

    const previousOwner = this.masterAddress.trim().toLowerCase();
    if (previousOwner && previousOwner !== nextMaster.toLowerCase()) {
      if (!this.archiveStateFiles('wallet-change')) {
        throw new Error('旧钱包账本归档失败，钱包未切换，请检查磁盘权限');
      }
    }
    this.stateEpoch += 1;
    this.resetTransientBuffers();
    this.leverageSetCoins.clear();
    this.accountAbstractionMode = 'unknown';
    this.statePersistenceFailed = false;

    this.masterAddress = nextMaster;
    // A wallet change requires fresh leader NAV data before new risk can open.
    this.leaderLastFetchSuccessMs = {};
    if (normalizedKey) {
      this.agentPrivateKey = normalizedKey;
    } else if (params.agentPrivateKey !== undefined && nextKeyRaw === '') {
      this.agentPrivateKey = '';
    }

    this.loadState();
    await this.initClients();
    await this.refreshAll(true);
    this.reconcileOnStartup();
    await this.connectWebSocket();

    const mode = this.getKeyMode();
    this.logMsg(
      `已绑定主地址 ${maskAddress(this.masterAddress)}（${
        mode === 'full' ? '完整跟单模式，私钥仅驻留服务端内存' : '只读实时监测模式'
      }）`
    );
    return {
      keyMode: mode,
      message: mode === 'full' ? '已连接主地址与 API 私钥（仅驻留内存）' : '已连接主地址（只读实时行情模式）',
    };
  }

  public async updateSettings(params: {
    dryRun?: boolean;
    followXyz?: boolean;
    notifyWebhookUrl?: string;
    tgBotToken?: string;
    tgChatId?: string;
  }): Promise<void> {
    const releaseTradeLock = await this.acquireTradeLock();
    try {
      await this.updateSettingsLocked(params);
    } finally {
      releaseTradeLock();
    }
  }

  private async updateSettingsLocked(params: {
    dryRun?: boolean;
    followXyz?: boolean;
    notifyWebhookUrl?: string;
    tgBotToken?: string;
    tgChatId?: string;
  }): Promise<void> {
    const next = {
      dryRun: this.dryRun,
      followXyz: this.followXyz,
      notifyWebhookUrl: this.notifyWebhookUrl,
      tgBotToken: this.tgBotToken,
      tgChatId: this.tgChatId,
    };

    // Validate every field before mutating any live runtime state.
    if (typeof params.dryRun === 'boolean') {
      if (!params.dryRun && this.getKeyMode() !== 'full') {
        throw new Error('切换到实盘模式 (LIVE) 前必须先配置有效的 MASTER_ADDRESS 和 AGENT_PRIVATE_KEY');
      }
      next.dryRun = params.dryRun;
    }
    if (typeof params.followXyz === 'boolean') next.followXyz = params.followXyz;
    if (typeof params.notifyWebhookUrl === 'string') {
      const url = params.notifyWebhookUrl.trim();
      if (url.length > 2048) throw new Error('通知 Webhook URL 过长');
      if (url && !isSafeWebhookUrl(url)) {
        throw new Error('通知 Webhook URL 必须为合法的公网 http/https 地址');
      }
      next.notifyWebhookUrl = url;
    }
    if (typeof params.tgBotToken === 'string') {
      const token = params.tgBotToken.trim();
      if (token.length > 4096) throw new Error('Telegram Token 过长');
      next.tgBotToken = token;
    }
    if (typeof params.tgChatId === 'string') {
      const chatId = params.tgChatId.trim();
      if (chatId.length > 256) throw new Error('Telegram Chat ID 过长');
      next.tgChatId = chatId;
    }

    const changed =
      next.dryRun !== this.dryRun ||
      next.followXyz !== this.followXyz ||
      next.notifyWebhookUrl !== this.notifyWebhookUrl ||
      next.tgBotToken !== this.tgBotToken ||
      next.tgChatId !== this.tgChatId;
    if (!changed) return;

    // Persist the complete candidate BEFORE applying it. If atomic write fails,
    // surface an error and leave all in-memory settings untouched.
    if (!this.saveRuntimeSettings(next)) {
      throw new Error('运行设置持久化失败，本次修改未生效');
    }

    const modeChanged = next.dryRun !== this.dryRun;
    const xyzChanged = next.followXyz !== this.followXyz;
    if (modeChanged) {
      this.stateEpoch += 1;
      this.resetTransientBuffers();
      this.dryRun = next.dryRun;
      this.loadState();
      this.logMsg(`运行模式已切换为: ${this.dryRun ? '模拟演习 DRY_RUN' : '实盘交易 LIVE'}`);
    }
    this.followXyz = next.followXyz;
    this.notifyWebhookUrl = next.notifyWebhookUrl;
    this.tgBotToken = next.tgBotToken;
    this.tgChatId = next.tgChatId;

    if (modeChanged && this.masterAddress) {
      await this.refreshAll(true);
      this.reconcileOnStartup();
    }
    if (xyzChanged) {
      await this.initClients();
      await this.refreshAll(false);
      this.logMsg(`XYZ 美股合约监听开关已设为: ${this.followXyz ? '开启' : '关闭'}`);
    }
    this.logMsg(
      `[运行设置] 已持久化: 模式=${this.dryRun ? 'DRY_RUN' : 'LIVE'} | XYZ=${this.followXyz ? '开启' : '关闭'} | Telegram=${this.tgBotToken && this.tgChatId ? '已配置' : '未配置'} | Webhook=${this.notifyWebhookUrl ? '已配置' : '未配置'}`
    );
  }

  private async disconnectWebSocket(): Promise<void> {
    this.wsConnected = false;
    try {
      if (this.wsTransport) {
        await this.wsTransport.close();
      }
    } catch {
      // ignore
    }
    this.wsTransport = null;
    this.subClient = null;
  }

  private async connectWebSocket(): Promise<void> {
    if (this.wsConnecting) return;
    this.wsConnecting = true;
    this.lastWsReconnectAttemptMs = Date.now();
    await this.disconnectWebSocket();
    try {
      if (typeof globalThis.WebSocket === 'undefined') {
        globalThis.WebSocket = WebSocket as unknown as typeof globalThis.WebSocket;
      }
      const transport = new WebSocketTransport({
        resubscribe: true,
      });
      this.wsTransport = transport;
      transport.socket.addEventListener('open', () => {
        if (this.wsTransport === transport) {
          this.wsConnected = true;
        }
      });
      transport.socket.addEventListener('close', () => {
        if (this.wsTransport === transport) {
          this.wsConnected = false;
        }
      });
      transport.socket.addEventListener('error', () => {
        if (this.wsTransport === transport && transport.socket.readyState !== 1) {
          this.wsConnected = false;
        }
      });

      this.subClient = new SubscriptionClient({ transport });
      await transport.ready();
      this.wsConnected = true;

      for (const addr of this.getAllTrackedAddresses()) {
        await this.subClient.userFills({ user: addr }, (event) => {
          if (event.isSnapshot) return;
          for (const f of event.fills) {
            this.ingestFill(addr, f as unknown as ExtendedFillInput, 'ws');
          }
        });
      }
      const names = this.getOrderedLeaders()
        .map((l) => l.name)
        .join(' / ');
      this.logMsg(`WebSocket 实时成交订阅已建立（${this.leaderOrder.length} 位大神：${names}）`);
    } catch (e) {
      this.wsConnected = false;
      this.logMsg(`WebSocket 连接异常（已启用 12s REST 轮询兜底）: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      this.wsConnecting = false;
    }
  }

  private async ensureWebSocketHealthy(): Promise<void> {
    if (!this.masterAddress || this.wsConnected || this.wsConnecting) return;
    if (Date.now() - this.lastWsReconnectAttemptMs < 60_000) return;
    await this.connectWebSocket();
  }

  private setupSchedulers(): void {
    this.batchTimer = setInterval(() => {
      void this.flushBatchBuffer();
    }, ENGINE_CONSTANTS.BATCH_WINDOW_SEC * 1000);

    this.snapshotTimer = setInterval(() => {
      void this.refreshMySnapshot(false);
    }, 15000);

    this.restPollTimer = setInterval(() => {
      void this.pollLeadersRestFallback();
    }, ENGINE_CONSTANTS.REST_POLL_SEC * 1000);

    this.ratioTimer = setInterval(() => {
      void this.refreshAll(false);
    }, 60000);

    this.cleanupTimer = setInterval(() => {
      this.cleanupSeenAndOldTids();
      void this.ensureWebSocketHealthy();
      void this.checkDailyHeartbeat();
      void this.reconcileLiveLedgerNow('持续对账');
    }, 60000);
  }

  /**
   * Serializes every operation that can submit orders or replace the trading
   * ledger. Periodic flushes, orphan retries, wallet/mode switches, leader
   * reconfiguration and emergency close must never interleave mid-order.
   */
  private async acquireTradeLock(): Promise<() => void> {
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const previous = this.tradeLockTail;
    this.tradeLockTail = previous.then(() => gate);
    await previous;
    this.tradeLockHeld = true;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.tradeLockHeld = false;
      releaseGate();
    };
  }

  public stop(): void {
    if (this.batchTimer) clearInterval(this.batchTimer);
    if (this.snapshotTimer) clearInterval(this.snapshotTimer);
    if (this.restPollTimer) clearInterval(this.restPollTimer);
    if (this.ratioTimer) clearInterval(this.ratioTimer);
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
    this.saveState();
    void this.disconnectWebSocket();
  }

  private async detectAbstractionMode(): Promise<void> {
    if (!this.masterAddress) {
      this.accountAbstractionMode = '未配置';
      return;
    }
    try {
      const res = await this.infoClient.userAbstraction({ user: this.masterAddress });
      if (typeof res === 'string' && res) {
        this.accountAbstractionMode = res;
        return;
      }
    } catch {
      // fallback inference below
    }

    try {
      const [spot, st] = await Promise.all([
        this.infoClient.spotClearinghouseState({ user: this.masterAddress }),
        this.infoClient.clearinghouseState({ user: this.masterAddress }),
      ]);
      const spotU = (spot?.balances ?? [])
        .filter((b) => b.coin === 'USDC' || b.coin === 'USDH' || b.coin === 'USDT0')
        .reduce((acc, b) => acc + Number(b.total || 0), 0);
      const perpAv = Number(st?.marginSummary?.accountValue ?? 0);
      if (perpAv > 0 && spotU / perpAv < 0.1) {
        this.accountAbstractionMode = 'default';
        return;
      }
    } catch {
      // ignore
    }
    this.accountAbstractionMode = 'unifiedAccount';
  }

  public async refreshMySnapshot(debugLog = false): Promise<{ equity: number; notional: number }> {
    if (!this.masterAddress) {
      this.accountSnapshotComplete = false;
      return { equity: 0, notional: 0 };
    }
    this.accountSnapshotComplete = false;
    if (this.accountAbstractionMode === '未配置' || this.accountAbstractionMode === 'unknown') {
      await this.detectAbstractionMode();
    }

    let spotStables = this.accountSnapshot.spotStables ?? 0;
    let spotOk = false;
    try {
      const spot = await this.infoClient.spotClearinghouseState({ user: this.masterAddress });
      if (spot && Array.isArray(spot.balances)) {
        spotOk = true;
        spotStables = spot.balances
          .filter((b) => b.coin === 'USDC' || b.coin === 'USDH' || b.coin === 'USDT0')
          .reduce((acc, b) => acc + Number(b.total || 0), 0);
      }
    } catch (e) {
      this.logMsg(`查询现货稳定币异常: ${e instanceof Error ? e.message : String(e)}`);
    }

    let upnl = 0;
    let totalNtl = 0;
    let mainMsAv = 0;
    let xyzMsAv = 0;
    let hasXyzInMain = false;
    let perpOk = false;
    let perpFailures = 0;
    const posList: PositionSnapshot[] = [];
    const seenCoins = new Set<string>();

    for (const dex of this.getPerpDexs()) {
      try {
        const st = await this.infoClient.clearinghouseState(
          dex ? { user: this.masterAddress, dex } : { user: this.masterAddress }
        );
        if (!st) {
          perpFailures += 1;
          continue;
        }
        perpOk = true;
        const msAv = Number(st.marginSummary?.accountValue ?? 0);
        const apList = st.assetPositions ?? [];
        if (dex === '') {
          mainMsAv = msAv;
          hasXyzInMain = apList.some((ap) => String(ap.position?.coin ?? '').includes(':'));
        } else {
          xyzMsAv = msAv;
        }

        for (const ap of apList) {
          const p = ap.position;
          const c = p?.coin ?? '';
          if (!c || seenCoins.has(c)) continue;
          const szi = Number(p.szi ?? 0);
          if (Math.abs(szi) < 1e-10) continue;
          seenCoins.add(c);
          const ntl = Math.abs(Number(p.positionValue ?? 0));
          const u = Number(p.unrealizedPnl ?? 0);
          const epx = Number(p.entryPx ?? 0);
          const levVal = p.leverage?.value ?? '-';
          upnl += u;
          totalNtl += ntl;
          posList.push({
            dex: c.includes(':') ? 'XYZ市场' : '主合约',
            coin: c,
            side: szi > 0 ? '多' : '空',
            szi,
            entryPx: Number(epx.toFixed(4)),
            notional: Number(ntl.toFixed(2)),
            upnl: Number(u.toFixed(2)),
            lev: levVal,
          });
        }
      } catch {
        perpFailures += 1;
      }
    }
    const snapshotComplete = spotOk && perpOk && perpFailures === 0;

    let perpAvDisplay = this.accountSnapshot.perpAv ?? 0;
    let finalPositions = posList;
    if (!perpOk) {
      totalNtl = this.accountSnapshot.notional ?? 0;
      upnl = this.accountSnapshot.upnl ?? 0;
      finalPositions = [...(this.accountSnapshot.positions ?? [])];
      if (!spotOk && this.accountSnapshot.configured) {
        return {
          equity: this.accountSnapshot.equity ?? 0,
          notional: totalNtl,
        };
      }
    } else {
      if (
        this.accountAbstractionMode === 'unifiedAccount' ||
        this.accountAbstractionMode === 'portfolioMargin'
      ) {
        perpAvDisplay = Math.max(mainMsAv, xyzMsAv);
      } else {
        perpAvDisplay = hasXyzInMain ? mainMsAv : mainMsAv + xyzMsAv;
      }
    }

    const eqRt =
      this.accountAbstractionMode === 'unifiedAccount' ||
      this.accountAbstractionMode === 'portfolioMargin'
        ? Math.max(perpAvDisplay, spotStables)
        : perpAvDisplay + spotStables;

    let portEq = 0;
    if (debugLog || eqRt <= 0) {
      try {
        const port = await this.infoClient.portfolio({ user: this.masterAddress });
        const dayEntry = port.find(([k]) => k === 'day')?.[1];
        const avHist = dayEntry?.accountValueHistory ?? [];
        if (avHist.length > 0) {
          portEq = Number(avHist[avHist.length - 1][1] ?? 0);
        }
      } catch {
        // ignore
      }
    }

    const eq = eqRt > 0 ? eqRt : portEq;
    if (debugLog) {
      this.logMsg(
        `[净值校对] 模式=${this.accountAbstractionMode} | 实时eq=$${eqRt.toFixed(2)} (spot=$${spotStables.toFixed(
          2
        )}, perp_av=$${perpAvDisplay.toFixed(2)}, 浮盈=$${upnl.toFixed(2)}) | portfolio=$${portEq.toFixed(2)}`
      );
    }

    const effLev = eq > 0 ? totalNtl / eq : 0;
    this.accountSnapshot = {
      configured: true,
      equity: Number(eq.toFixed(2)),
      notional: Number(totalNtl.toFixed(2)),
      upnl: Number(upnl.toFixed(2)),
      spotStables: Number(spotStables.toFixed(2)),
      perpAv: Number(perpAvDisplay.toFixed(2)),
      leverage: Number(effLev.toFixed(2)),
      positions: finalPositions,
      updatedAt: this.formatHmsTz8(),
      updatedTs: Date.now(),
    };
    this.accountSnapshotComplete = snapshotComplete;

    return { equity: eq, notional: totalNtl };
  }

  private applyAutoWeights(myEq: number): void {
    const res = determineAutoWeights(myEq, {
      virtualPos: this.state.virtualPos,
      pendingDelta: this.state.pendingDelta,
      tier: this.state.tier,
      prevTier: this.state.tier,
      prevWasDual: this.state.wasDual,
      prevOnlyReduce: this.state.onlyReduce,
      leaders: this.leadersMap,
      useTieredHysteresis: false,
    });
    this.liveWeights = res.liveWeights;
    this.state.onlyReduce = res.onlyReduce;
    this.state.tier = res.tier;
    this.state.wasDual = res.wasDual;
    this.autoModeDesc = res.autoModeDesc;
    for (const a of this.getAllTrackedAddresses()) {
      if ((res.liveWeights[a] ?? 0) <= 0 && !res.onlyReduce[a]) {
        this.state.pendingDelta[a] = {};
      }
    }
    if (res.changed) {
      this.saveState();
    }
  }

  public async updateLeaders(inputs: ManualLeaderInput[]): Promise<void> {
    const releaseTradeLock = await this.acquireTradeLock();
    try {
      await this.updateLeadersLocked(inputs);
    } finally {
      releaseTradeLock();
    }
  }

  private async updateLeadersLocked(inputs: ManualLeaderInput[]): Promise<void> {
    const { leadersMap, leaderOrder } = normalizeLeaderConfigs(inputs, this.leadersMap);
    const weightsChanged =
      leaderOrder.length !== this.leaderOrder.length ||
      leaderOrder.some(
        (addr) =>
          Math.abs((this.leadersMap[addr]?.triWeight ?? 0) - (leadersMap[addr]?.triWeight ?? 0)) >
          1e-9
      );
    const keptLeadersWithPositions = leaderOrder.filter((addr) =>
      Object.values(this.state.virtualPos[addr] ?? {}).some((v) => Math.abs(v) > 1e-8)
    );

    const removedWithPos: string[] = [];
    for (const oldAddr of Object.keys(this.state.virtualPos)) {
      if (!leadersMap[oldAddr]) {
        const hasPos = Object.values(this.state.virtualPos[oldAddr] ?? {}).some(
          (v) => Math.abs(v) > 1e-8
        );
        if (hasPos) {
          removedWithPos.push(oldAddr);
          this.state.onlyReduce[oldAddr] = true;
        } else {
          delete this.state.virtualPos[oldAddr];
          delete this.state.pendingDelta[oldAddr];
          delete this.state.onlyReduce[oldAddr];
          delete this.state.manualPaused[oldAddr];
        }
      }
    }

    for (const addr of leaderOrder) {
      if (!this.state.virtualPos[addr]) this.state.virtualPos[addr] = {};
      if (!this.state.pendingDelta[addr]) this.state.pendingDelta[addr] = {};
      if (this.state.onlyReduce[addr] === undefined) this.state.onlyReduce[addr] = false;
      if (this.state.manualPaused[addr] === undefined) this.state.manualPaused[addr] = false;
    }

    this.leadersMap = leadersMap;
    this.leaderOrder = leaderOrder;
    this.saveLeadersConfig();
    if (weightsChanged && keptLeadersWithPositions.length > 0) {
      this.state.globalManualPause = true;
      if (!this.state.globalPauseReason.includes('订单结果未知')) {
        this.state.globalPauseReason =
          '权重配置已变更，保留中的大神仍有旧仓，已暂停新开仓待人工核对';
      }
    }
    this.saveState();

    this.stateEpoch += 1;
    this.detailedTradesCache = null;
    this.performance1yCache = {};
    this.syncLeaderTrackingMaps(true);

    const summaryStr = this.getOrderedLeaders()
      .map((l) => `${l.name}(${(l.triWeight * 100).toFixed(0)}%)`)
      .join(' + ');
    this.logMsg(`[前台操作] 已更新跟单大神配置 (${leaderOrder.length} 位): ${summaryStr}`);
    if (removedWithPos.length > 0) {
      this.logMsg(
        `[风控收尾] 被移除的大神仍有本地持仓记录 (${removedWithPos.join(', ')})，已自动锁定为仅平不开`
      );
    }
    if (weightsChanged && keptLeadersWithPositions.length > 0) {
      this.logMsg(
        `[调权保护] 权重已变化且 ${keptLeadersWithPositions.length} 位保留大神仍有旧仓；旧仓不会自动再平衡，已暂停新开仓，请人工核对或等待旧仓退出后恢复`
      );
    }

    if (this.getKeyMode() !== 'unconfigured') {
      await this.connectWebSocket();
    }
    await this.refreshAll(false);
  }

  public async refreshLeadersPublicData(myEq: number): Promise<void> {
    if (this.masterAddress) {
      this.applyAutoWeights(myEq);
    } else {
      this.liveWeights = Object.fromEntries(
        this.getOrderedLeaders().map((cfg) => [cfg.address, cfg.triWeight])
      );
      this.autoModeDesc = '未配置主钱包地址（只读监控公开大神，不展示虚假账户数据）';
    }

    const nowMs = Date.now();
    const dayAgoMs = nowMs - 86400 * 1000;
    let leadersConfigDirty = false;

    await Promise.all(
      this.getOrderedLeaders().map(async (cfg) => {
        const addr = cfg.address;
        try {
          const [port, events, mainState, xyzState, recentFills] = await Promise.all([
            this.infoClient.portfolio({ user: addr }),
            this.infoClient.userNonFundingLedgerUpdates({ user: addr, startTime: dayAgoMs }),
            this.infoClient.clearinghouseState({ user: addr }),
            this.followXyz
              ? this.infoClient.clearinghouseState({ user: addr, dex: 'xyz' }).catch(() => null)
              : Promise.resolve(null),
            this.infoClient.userFillsByTime({ user: addr, startTime: dayAgoMs }).catch(() => []),
          ]);

          const dayEntry = port.find(([k]) => k === 'day')?.[1];
          const avHist = dayEntry?.accountValueHistory ?? [];
          let liveEq = avHist.length > 0 ? Number(avHist[avHist.length - 1][1] ?? 0) : null;
          if (liveEq === null || liveEq <= 0) {
            const allTimeEntry = port.find(([k]) => k === 'allTime')?.[1];
            const allHist = allTimeEntry?.accountValueHistory ?? [];
            if (allHist.length > 0) {
              liveEq = Number(allHist[allHist.length - 1][1] ?? 0);
            }
          }
          if (liveEq === null || liveEq <= 0) {
            const mainMsAv = Number(mainState?.marginSummary?.accountValue ?? 0);
            const xyzMsAv = Number(xyzState?.marginSummary?.accountValue ?? 0);
            if (mainMsAv + xyzMsAv > 0) {
              liveEq = mainMsAv + xyzMsAv;
            }
          }
          this.leaderLiveEquities[addr] = liveEq;

          if (liveEq !== null && liveEq > 0 && cfg.initEquity <= 0) {
            cfg.initEquity = Math.round(liveEq);
            leadersConfigDirty = true;
          }

          const inflow = compute24hNetInflow((events ?? []) as LedgerUpdateEvent[], addr);
          this.leaderInflow24h[addr] = Number(inflow.toFixed(2));

          // Parse real on-chain positions of the leader
          const lPos: PositionSnapshot[] = [];
          const seen = new Set<string>();
          for (const st of [mainState, xyzState]) {
            if (!st) continue;
            for (const ap of st.assetPositions ?? []) {
              const p = ap.position;
              const c = p?.coin ?? '';
              if (!c || seen.has(c)) continue;
              const szi = Number(p.szi ?? 0);
              if (Math.abs(szi) < 1e-10) continue;
              seen.add(c);
              lPos.push({
                dex: c.includes(':') ? 'XYZ市场' : '主合约',
                coin: c,
                side: szi > 0 ? '多' : '空',
                szi,
                entryPx: Number(Number(p.entryPx ?? 0).toFixed(4)),
                notional: Number(Math.abs(Number(p.positionValue ?? 0)).toFixed(2)),
                upnl: Number(Number(p.unrealizedPnl ?? 0).toFixed(2)),
                lev: p.leverage?.value ?? '-',
              });
            }
          }
          this.leaderOnchainPositions[addr] = lPos;

          // Latest 12 real on-chain fills from Hyperliquid
          const fillsArr = Array.isArray(recentFills) ? recentFills : [];
          this.leaderRecentFills[addr] = fillsArr
            .slice(-12)
            .reverse()
            .map((f) => {
              const sz = Number(f.sz ?? 0);
              const px = Number(f.px ?? 0);
              return {
                tid: String(f.tid ?? ''),
                time: Number(f.time ?? 0),
                coin: String(f.coin ?? ''),
                side: f.side === 'B' ? '买入' : '卖出',
                dir: String(f.dir ?? ''),
                sz,
                px,
                notional: Number((sz * px).toFixed(2)),
                closedPnl: Number(Number(f.closedPnl ?? 0).toFixed(2)),
              };
            });

          const usableEquity =
            liveEq !== null && Number.isFinite(liveEq) && liveEq > 0 ? liveEq : null;
          if (usableEquity !== null) {
            this.leaderLastFetchedAt[addr] = this.formatHmsTz8();
            this.leaderLastFetchSuccessMs[addr] = Date.now();
            this.leaderFetchErrors[addr] = null;
          } else {
            this.leaderFetchErrors[addr] = '无法获取大神有效实时净值';
          }

          if (usableEquity !== null) {
            if (usableEquity < ENGINE_CONSTANTS.LEADER_MIN_EQUITY) {
              this.leaderAutoPaused[addr] = true;
              this.leaderPauseReason[addr] = `净值跌破 $${ENGINE_CONSTANTS.LEADER_MIN_EQUITY.toLocaleString('en-US')}`;
            } else {
              const bigInflow =
                ENGINE_CONSTANTS.PAUSE_ON_BIG_DEPOSIT && inflow > usableEquity * 0.25;
              this.leaderAutoPaused[addr] = bigInflow;
              this.leaderPauseReason[addr] = bigInflow
                ? `24h净充入 $${Math.round(inflow).toLocaleString('en-US')}`
                : '';
            }

            if (this.masterAddress && myEq > 0) {
              const w = this.liveWeights[addr] ?? 0;
              const baseInit = cfg.initEquity > 0 ? cfg.initEquity : usableEquity;
              this.liveRatios[addr] = computeSafeLeaderRatio(myEq, w, usableEquity, baseInit);
            } else {
              this.liveRatios[addr] = 0;
            }
          }
        } catch (e) {
          this.leaderFetchErrors[addr] = e instanceof Error ? e.message : String(e);
        }
      })
    );

    if (leadersConfigDirty) {
      this.saveLeadersConfig();
    }
  }

  public async refreshAll(debugLog = false): Promise<void> {
    let myEq = 0;
    if (this.masterAddress) {
      const snap = await this.refreshMySnapshot(debugLog);
      myEq = snap.equity;
    }
    await this.refreshLeadersPublicData(myEq);
  }

  private isOpenBlocked(addr: string): boolean {
    return (
      this.state.globalManualPause ||
      Boolean(this.state.manualPaused[addr]) ||
      Boolean(this.leaderAutoPaused[addr]) ||
      Boolean(this.state.onlyReduce[addr]) ||
      this.statePersistenceFailed ||
      Boolean(this.getLeaderDataGuardReason(addr)) ||
      (this.liveWeights[addr] ?? 0) <= 0
    );
  }

  private getLeaderDataGuardReason(addr: string, nowMs = Date.now()): string {
    if (this.leaderFetchErrors[addr]) {
      return '大神数据刷新失败，暂停新开仓';
    }
    const lastSuccessMs = this.leaderLastFetchSuccessMs[addr] ?? 0;
    if (lastSuccessMs <= 0 || nowMs - lastSuccessMs > 180_000) {
      return '大神净值数据超过 3 分钟未成功刷新，暂停新开仓';
    }
    return '';
  }

  private ingestFill(
    leader: string,
    fill: ExtendedFillInput,
    source: 'ws' | 'rest' = 'ws'
  ): void {
    const tid = String(fill.tid ?? '');
    if (!tid) return;
    if (Number(fill.time ?? 0) < this.minSessionIngestMs) return;
    const coin = fill.coin ?? '';
    if (!isTradablePerpCoin(coin, this.followXyz)) return;

    const dedupKey = makeFillDedupKey(leader, tid);
    if (dedupKey in this.state.processedTids) return;
    if (this.seenTids.has(dedupKey)) return;

    const nowS = Date.now() / 1000;
    this.seenTids.set(dedupKey, nowS);

    const enrichedFill: ExtendedFillInput = {
      ...fill,
      _ingestSource: source,
    };

    const cfg = this.leadersMap[leader];
    const leaderLabel = cfg?.name ?? `收尾_${leader.slice(0, 6)}..${leader.slice(-4)}`;
    const px = Number(fill.px ?? 0);
    const sz = Math.abs(Number(fill.sz ?? 0));
    const oid = Number(fill.oid ?? 0) || 0;
    const closedPnl = Number(fill.closedPnl ?? 0) || 0;
    const startPos = Number(fill.startPosition ?? 0) || 0;
    const fillTimeMs = Number(fill.time ?? 0);
    const sideLabel = fill.side === 'B' ? '买' : '卖';
    this.logMsg(
      `[大神成交通知][${source.toUpperCase()}][${leaderLabel}] ${coin} ${fill.dir || sideLabel} | 方向:${sideLabel} 数量:${sz} @ $${px} (名义:$${(
        sz * px
      ).toFixed(2)}) | 仓位前:${startPos} 平仓PnL:${closedPnl >= 0 ? '+' : ''}$${closedPnl.toFixed(
        2
      )} | tid=${tid} oid=${oid || '-'} 链上时间=${formatUtc8DateTimeMs(fillTimeMs)}`
    );

    const key = `${leader}::${coin}`;
    const list = this.fillBuffer.get(key) ?? [];
    list.push(enrichedFill);
    this.fillBuffer.set(key, list);
    if (!this.bufferFirstArrival.has(key)) {
      this.bufferFirstArrival.set(key, nowS);
    }
    this.bufferLastArrival.set(key, nowS);
  }

  private markFillsProcessed(leader: string, fills: FillEvent[]): void {
    const nowMs = Date.now();
    for (const f of fills) {
      const tid = String(f.tid ?? '');
      if (tid) this.state.processedTids[makeFillDedupKey(leader, tid)] = nowMs;
    }
  }

  private async getLivePosSafe(userAddr: string, coin: string): Promise<number | null> {
    const dex = coin.includes(':') ? coin.split(':')[0] : '';
    try {
      const st = await this.infoClient.clearinghouseState(
        dex ? { user: userAddr, dex } : { user: userAddr }
      );
      if (!st) return null;
      for (const ap of st.assetPositions ?? []) {
        if (ap.position?.coin === coin) {
          return Number(ap.position.szi ?? 0);
        }
      }
      return 0;
    } catch {
      return null;
    }
  }

  private async floorSizeCheckedAsync(
    coin: string,
    rawSz: number
  ): Promise<{ sz: number; szDec: number; supported: boolean }> {
    let dec = this.symbolConverter?.getSzDecimals(coin);
    if (dec === undefined) {
      await this.ensureSymbolLoaded(coin);
      dec = this.symbolConverter?.getSzDecimals(coin);
    }
    if (dec === undefined) {
      this.logMsg(`无法获取 ${coin} 精度(可能暂不支持该品种)`);
      return { sz: 0, szDec: 2, supported: false };
    }
    return { sz: floorSize(rawSz, dec), szDec: dec, supported: true };
  }

  private async resolveUncertainOrder(
    coin: string,
    cloid: `0x${string}`,
    orderStartMs: number,
    fallbackPx: number
  ): Promise<
    | { kind: 'filled'; filledSz: number; avgPx: number; oid: number | null; statusLabel: string }
    | { kind: 'unfilled'; statusLabel: string }
    | { kind: 'unknown'; statusLabel: string }
  > {
    let lastStatus = 'unknownOid';
    let knownOid: number | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 200));

      let orderResp: any = null;
      try {
        orderResp = await this.infoClient.orderStatus({ user: this.masterAddress, oid: cloid });
      } catch {
        // The fill lookup below may still prove execution even if status is unavailable.
      }
      if (orderResp?.status === 'order') {
        lastStatus = String(orderResp.order?.status ?? 'unknown');
        const reportedOid = Number(orderResp.order?.order?.oid ?? 0);
        if (Number.isFinite(reportedOid) && reportedOid > 0) knownOid = reportedOid;
      }

      let fills: any[] = [];
      try {
        const raw = await this.infoClient.userFillsByTime({
          user: this.masterAddress,
          startTime: Math.max(0, orderStartMs - 5000),
          aggregateByTime: false,
        });
        fills = Array.isArray(raw) ? raw : [];
      } catch {
        fills = [];
      }
      const matching = fills.filter(
        (f) =>
          String(f.cloid ?? '').toLowerCase() === cloid.toLowerCase() ||
          (knownOid !== null && Number(f.oid) === knownOid)
      );
      if (matching.length > 0) {
        let filledSz = 0;
        let notional = 0;
        let oid = knownOid;
        for (const f of matching) {
          const sz = Math.abs(Number(f.sz ?? 0));
          const px = Number(f.px ?? 0);
          if (sz > 0 && px > 0) {
            filledSz += sz;
            notional += sz * px;
          }
          if (oid === null && Number(f.oid ?? 0) > 0) oid = Number(f.oid);
        }
        if (filledSz > 0) {
          return {
            kind: 'filled',
            filledSz: Number(filledSz.toFixed(8)),
            avgPx: notional / filledSz,
            oid,
            statusLabel: `reconciled_fill_${lastStatus}`,
          };
        }
      }

      if (orderResp?.status === 'order') {
        const orderInfo = orderResp.order?.order ?? {};
        if (lastStatus === 'filled') {
          const originalSz = Number(orderInfo.origSz ?? 0);
          if (originalSz > 0) {
            return {
              kind: 'filled',
              filledSz: originalSz,
              avgPx: Number(orderInfo.limitPx) || fallbackPx,
              oid: knownOid,
              statusLabel: 'reconciled_status_filled',
            };
          }
        }
        if (!['open', 'triggered', 'filled'].includes(lastStatus)) {
          return { kind: 'unfilled', statusLabel: lastStatus };
        }
      }
    }
    return { kind: 'unknown', statusLabel: lastStatus };
  }

  private async reconcileAmbiguousOrder(
    coin: string,
    cloid: `0x${string}`,
    orderStartMs: number,
    midPx: number,
    limitPx: number,
    reason: string
  ): Promise<TradeExecutionOutcome> {
    const resolved = await this.resolveUncertainOrder(coin, cloid, orderStartMs, midPx);
    if (resolved.kind === 'filled') {
      this.logMsg(
        `[结果核对] ${coin} 已确认实际成交 ${resolved.filledSz} @ $${resolved.avgPx.toFixed(
          6
        )} | OID=${resolved.oid ?? '-'} | ${resolved.statusLabel}`
      );
      return {
        filledSz: resolved.filledSz,
        avgPx: resolved.avgPx,
        midPx,
        limitPx,
        oid: resolved.oid,
        orderRttMs: Date.now() - orderStartMs,
        statusLabel: resolved.statusLabel,
        errorMsg: '',
        outcome: 'FILLED',
      };
    }
    if (resolved.kind === 'unfilled') {
      this.logMsg(`[结果核对] ${coin} 已确认未成交 (${resolved.statusLabel})`);
      return {
        filledSz: 0,
        avgPx: 0,
        midPx,
        limitPx,
        oid: null,
        orderRttMs: Date.now() - orderStartMs,
        statusLabel: resolved.statusLabel,
        errorMsg: `交易所订单状态=${resolved.statusLabel}，未发现成交`,
        outcome: 'REJECTED',
      };
    }

    return this.markOutcomeUnknown(coin, cloid, orderStartMs, midPx, limitPx, reason);
  }

  private markOutcomeUnknown(
    coin: string,
    cloid: `0x${string}`,
    orderStartMs: number,
    midPx: number,
    limitPx: number,
    reason: string
  ): TradeExecutionOutcome {
    this.state.globalManualPause = true;
    this.state.globalPauseReason = `订单结果未知 ${coin} cloid=${cloid}，已暂停新开仓待人工核对`;
    this.saveState();
    this.logMsg(
      `[订单结果未知] ${coin} 请求异常且暂无法确认成交: ${reason}；已全局暂停新开仓并保留原账本`
    );
    return {
      filledSz: 0,
      avgPx: 0,
      midPx,
      limitPx,
      oid: null,
      orderRttMs: Date.now() - orderStartMs,
      statusLabel: 'outcome_unknown',
      errorMsg: `订单结果未知: ${reason}`,
      outcome: 'ERROR',
    };
  }

  private async executeTrade(
    coin: string,
    isBuy: boolean,
    sz: number,
    refPx: number,
    allowReduceClose: boolean,
    vwapRef = 0,
    orderKey?: string
  ): Promise<TradeExecutionOutcome> {
    if (sz <= 0) {
      return {
        filledSz: 0,
        avgPx: 0,
        midPx: refPx,
        limitPx: 0,
        oid: null,
        orderRttMs: 0,
        statusLabel: 'skip_zero_sz',
        errorMsg: '目标下单量为 0',
        outcome: 'SKIPPED_PAUSED',
      };
    }

    if (this.dryRun) {
      const dex = coin.includes(':') ? coin.split(':')[0] : '';
      let midPx = refPx;
      try {
        const mids = await this.infoClient.allMids(dex ? { dex } : undefined);
        const candidate = Number(mids[coin] ?? refPx);
        if (candidate > 0) midPx = candidate;
      } catch {
        // use refPx
      }
      const slip = ENGINE_CONSTANTS.SLIPPAGE * (coin.includes(':') ? 1.5 : 1.0);
      const limitPx = midPx * (isBuy ? 1 + slip : 1 - slip);
      this.logMsg(
        `[模拟下单] ${isBuy ? '买入/做多' : '卖出/做空'} ${sz} ${coin} | 盘口Mid=$${midPx.toFixed(
          4
        )} (巨鲸VWAP=$${(vwapRef || refPx).toFixed(4)}, 模拟名义$${(sz * midPx).toFixed(
          2
        )}, reduce_only=${allowReduceClose})`
      );
      return {
        filledSz: sz,
        avgPx: midPx,
        midPx,
        limitPx,
        oid: null,
        orderRttMs: 0,
        statusLabel: 'dry_filled',
        errorMsg: '',
        outcome: 'DRY_FILLED',
      };
    }

    if (!this.exchangeClient) {
      const errMsg = '未配置 API Wallet 私钥，无法执行实盘下单';
      this.logMsg(`[实盘跳过] ${errMsg} (${coin})`);
      return {
        filledSz: 0,
        avgPx: 0,
        midPx: refPx,
        limitPx: 0,
        oid: null,
        orderRttMs: 0,
        statusLabel: 'no_exchange_client',
        errorMsg: errMsg,
        outcome: 'SKIPPED_PAUSED',
      };
    }

    if (this.symbolConverter?.getAssetId(coin) === undefined) {
      await this.ensureSymbolLoaded(coin);
    }
    const assetId = this.symbolConverter?.getAssetId(coin);
    const szDec = this.symbolConverter?.getSzDecimals(coin) ?? 2;
    if (assetId === undefined) {
      const errMsg = `未找到 ${coin} 的资产编号`;
      this.logMsg(`[不支持品种] ${errMsg}`);
      return {
        filledSz: 0,
        avgPx: 0,
        midPx: refPx,
        limitPx: 0,
        oid: null,
        orderRttMs: 0,
        statusLabel: 'unsupported_asset',
        errorMsg: errMsg,
        outcome: 'SKIPPED_UNSUPPORTED',
      };
    }

    let midPx = refPx;
    let rawLimitPx = 0;
    const orderStartMs = Date.now();
    const cloid = makeClientOrderId(
      orderKey ??
        `unscoped:${coin}:${isBuy ? 'B' : 'A'}:${sz}:${orderStartMs}:${crypto.randomBytes(12).toString('hex')}`
    );
    try {
      if (!this.leverageSetCoins.has(coin)) {
        const targetLev = Math.max(
          1,
          Math.min(
            ENGINE_CONSTANTS.MAX_ORDER_LEVERAGE,
            this.coinMaxLeverage.get(coin) ?? ENGINE_CONSTANTS.MAX_ORDER_LEVERAGE
          )
        );
        try {
          await this.exchangeClient.updateLeverage({
            asset: assetId,
            isCross: true,
            leverage: targetLev,
          });
          this.leverageSetCoins.add(coin);
        } catch {
          try {
            await this.exchangeClient.updateLeverage({
              asset: assetId,
              isCross: false,
              leverage: targetLev,
            });
            this.leverageSetCoins.add(coin);
          } catch {
            // ignore leverage update error
          }
        }
      }

      const dex = coin.includes(':') ? coin.split(':')[0] : '';
      try {
        const mids = await this.infoClient.allMids(dex ? { dex } : undefined);
        const candidate = Number(mids[coin] ?? refPx);
        if (candidate > 0) midPx = candidate;
      } catch {
        // use refPx
      }

      if (midPx <= 0) {
        const errMsg = `${coin} 无有效参考价，放弃下单`;
        this.logMsg(`[无法定价] ${errMsg}`);
        return {
          filledSz: 0,
          avgPx: 0,
          midPx: 0,
          limitPx: 0,
          oid: null,
          orderRttMs: Date.now() - orderStartMs,
          statusLabel: 'no_price',
          errorMsg: errMsg,
          outcome: 'ERROR',
        };
      }

      if (!allowReduceClose && vwapRef > 0) {
        const priceDev = isBuy ? (midPx - vwapRef) / vwapRef : (vwapRef - midPx) / vwapRef;
        if (priceDev > ENGINE_CONSTANTS.MAX_VWAP_DEVIATION) {
          rawLimitPx =
            vwapRef *
            (isBuy ? 1 + ENGINE_CONSTANTS.MAX_VWAP_DEVIATION : 1 - ENGINE_CONSTANTS.MAX_VWAP_DEVIATION);
          this.logMsg(
            `[防扫盘锁价] ${coin} 盘口 $${midPx.toFixed(4)} 偏离巨鲸均价 $${vwapRef.toFixed(4)} 达 ${(
              priceDev * 100
            ).toFixed(2)}%，死锁限价 $${roundHlPrice(rawLimitPx, szDec)}`
          );
        } else {
          const slip = ENGINE_CONSTANTS.SLIPPAGE * (coin.includes(':') ? 1.5 : 1.0);
          rawLimitPx = midPx * (isBuy ? 1 + slip : 1 - slip);
        }
      } else {
        const slip = allowReduceClose
          ? Math.max(ENGINE_CONSTANTS.SLIPPAGE * 2.5, 0.03)
          : ENGINE_CONSTANTS.SLIPPAGE * (coin.includes(':') ? 1.5 : 1.0);
        rawLimitPx = midPx * (isBuy ? 1 + slip : 1 - slip);
      }

      const limitPxStr = formatPrice(rawLimitPx, szDec, 'perp');
      const szStr = formatSize(sz, szDec);
      const parsedLimitPx = Number(limitPxStr) || rawLimitPx;

      const res = await this.exchangeClient.order({
        orders: [
          {
            a: assetId,
            b: isBuy,
            p: limitPxStr,
            s: szStr,
            r: allowReduceClose,
            c: cloid,
            t: { limit: { tif: 'Ioc' } },
          },
        ],
        grouping: 'na',
      });
      const rttMs = Date.now() - orderStartMs;

      this.logMsg(
        `[实盘回执] ${coin} ${isBuy ? '买' : '卖'} ${szStr} @限价$${limitPxStr} (Mid=$${midPx.toFixed(
          4
        )}) -> ${res.status} (${rttMs}ms)`
      );
      const statuses = res.response?.data?.statuses ?? [];
      if (statuses.length === 0) {
        return await this.reconcileAmbiguousOrder(
          coin,
          cloid,
          orderStartMs,
          midPx,
          parsedLimitPx,
          '交易所返回空状态数组'
        );
      }
      const st0 = statuses[0] as unknown as Record<string, unknown>;
      if ('error' in st0) {
        const errMsg = String(st0.error);
        if (/cloid|client order|duplicate|already (used|exists)/i.test(errMsg)) {
          const resolved = await this.resolveUncertainOrder(coin, cloid, orderStartMs, midPx);
          if (resolved.kind === 'filled') {
            this.logMsg(
              `[结果核对] ${coin} 重复客户端订单号已对应实际成交 ${resolved.filledSz} @ $${resolved.avgPx.toFixed(
                6
              )} | OID=${resolved.oid ?? '-'}`
            );
            return {
              filledSz: resolved.filledSz,
              avgPx: resolved.avgPx,
              midPx,
              limitPx: parsedLimitPx,
              oid: resolved.oid,
              orderRttMs: rttMs,
              statusLabel: resolved.statusLabel,
              errorMsg: '',
              outcome: 'FILLED',
            };
          }
          // A duplicate client order id proves an earlier order with this id
          // exists, but not that it ended with zero fill. Even a terminal
          // 'canceled' status can hide a partial fill whose fill record is
          // lagging. Fail closed instead of downgrading to a definite reject.
          return this.markOutcomeUnknown(
            coin,
            cloid,
            orderStartMs,
            midPx,
            parsedLimitPx,
            `重复 cloid 无法确认原订单完整结果 (${resolved.statusLabel})`
          );
        }
        this.logMsg(`[下单被拒] ${errMsg}`);
        return {
          filledSz: 0,
          avgPx: 0,
          midPx,
          limitPx: parsedLimitPx,
          oid: null,
          orderRttMs: rttMs,
          statusLabel: 'rejected',
          errorMsg: errMsg,
          outcome: 'REJECTED',
        };
      }
      if ('filled' in st0 && st0.filled && typeof st0.filled === 'object') {
        const filled = st0.filled as { totalSz?: string; avgPx?: string; oid?: number };
        const filledSz = Number(filled.totalSz ?? sz);
        const avgPx = Number(filled.avgPx ?? midPx) || midPx;
        const oid = typeof filled.oid === 'number' ? filled.oid : Number(filled.oid ?? 0) || null;
        this.logMsg(
          `[实际成交] ${coin} ${isBuy ? '买' : '卖'} 数量: ${filledSz}/${szStr} @ 均价$${avgPx} (Mid=$${midPx.toFixed(
            4
          )}) | OID=${oid ?? '-'} | 耗时=${rttMs}ms`
        );
        return {
          filledSz,
          avgPx,
          midPx,
          limitPx: parsedLimitPx,
          oid,
          orderRttMs: rttMs,
          statusLabel: 'filled',
          errorMsg: '',
          outcome: 'FILLED',
        };
      }
      return await this.reconcileAmbiguousOrder(
        coin,
        cloid,
        orderStartMs,
        midPx,
        parsedLimitPx,
        `IOC 状态未明确成交: ${String(st0)}`
      );
    } catch (e) {
      const rttMs = Date.now() - orderStartMs;
      const errMsg = e instanceof Error ? e.message : String(e);
      this.logMsg(`[执行异常] ${coin}: ${errMsg}`);
      return await this.reconcileAmbiguousOrder(
        coin,
        cloid,
        orderStartMs,
        midPx,
        Number.isFinite(rawLimitPx) && rawLimitPx > 0 ? rawLimitPx : midPx,
        errMsg
      );
    }
  }

  private async flushBatchBuffer(): Promise<void> {
    if (this.fillBuffer.size === 0 || !this.masterAddress) return;
    const releaseTradeLock = await this.acquireTradeLock();
    try {
      await this.flushBatchBufferLocked();
    } finally {
      releaseTradeLock();
    }
  }

  private async flushBatchBufferLocked(): Promise<void> {
    if (this.isFlushing || this.fillBuffer.size === 0 || !this.masterAddress) return;
    if (this.state.globalPauseReason.includes('订单结果未知')) return;
    const nowS = Date.now() / 1000;
    const rawBatches: [string, ExtendedFillInput[]][] = [];
    for (const k of Array.from(this.fillBuffer.keys())) {
      const firstT = this.bufferFirstArrival.get(k) ?? nowS;
      const lastT = this.bufferLastArrival.get(k) ?? nowS;
      if (
        nowS - lastT >= ENGINE_CONSTANTS.DEBOUNCE_IDLE_SEC ||
        nowS - firstT >= ENGINE_CONSTANTS.MAX_BATCH_WINDOW_SEC
      ) {
        const list = this.fillBuffer.get(k) as ExtendedFillInput[] | undefined;
        if (list) rawBatches.push([k, list]);
        this.fillBuffer.delete(k);
        this.bufferFirstArrival.delete(k);
        this.bufferLastArrival.delete(k);
      }
    }
    if (rawBatches.length === 0) return;

    const batches = prioritizeBatchesForFlush(rawBatches);
    const flushEpoch = this.stateEpoch;
    this.isFlushing = true;

    let stateDirty = false;
    let didTrade = false;
    let batchAddedNtl = 0;

    try {
      for (const [key, fills] of batches) {
        if (this.stateEpoch !== flushEpoch) break;
        const [leader, coin] = key.split('::');
        const cfg = this.leadersMap[leader];
        const leaderLabel = cfg?.name ?? `收尾_${leader.slice(0, 6)}..${leader.slice(-4)}`;
        const extFills = fills as ExtendedFillInput[];

        try {
          const ratio = this.liveRatios[leader] ?? 0;
          const curV = this.state.virtualPos[leader]?.[coin] ?? 0;
          const pend = this.state.pendingDelta[leader]?.[coin] ?? 0;
          const totalVBefore = this.getAllTrackedAddresses().reduce(
            (acc, a) => acc + (this.state.virtualPos[a]?.[coin] ?? 0),
            0
          );

          if (!cfg && Math.abs(curV) < 1e-8 && Math.abs(pend) < 1e-8) {
            this.markFillsProcessed(leader, fills);
            stateDirty = true;
            continue;
          }

          if (ratio <= 0 && Math.abs(curV) < 1e-8 && Math.abs(pend) < 1e-8) {
            this.recordCopyAudit({
              leaderAddress: leader,
              leaderName: leaderLabel,
              coin,
              category: 'OPEN',
              outcome: 'SKIPPED_PAUSED',
              fills: extFills,
              curVirtualPos: curV,
              afterVirtualPos: curV,
              pendBefore: pend,
              cleanedPend: pend,
              pendAfter: pend,
              totalVirtualPosBefore: totalVBefore,
              mySide: null,
              myActionLabel: '比例为0跳过',
              reason: `当前比例 ratio=${ratio.toFixed(6)} <= 0 且本地无持仓，跳过跟随`,
            });
            this.markFillsProcessed(leader, fills);
            stateDirty = true;
            continue;
          }

          const blocked = this.isOpenBlocked(leader);
          const agg = aggregateBatchFills({ fills, ratio, curV, pend, blocked });

          if (agg.pendWasCleaned) {
            delete this.state.pendingDelta[leader][coin];
            stateDirty = true;
          }

          if (agg.lastPx <= 0) {
            this.recordCopyAudit({
              leaderAddress: leader,
              leaderName: leaderLabel,
              coin,
              category: 'OPEN',
              outcome: 'SKIPPED_UNSUPPORTED',
              fills: extFills,
              curVirtualPos: curV,
              afterVirtualPos: curV,
              pendBefore: pend,
              cleanedPend: agg.cleanedPend,
              pendAfter: agg.cleanedPend,
              totalVirtualPosBefore: totalVBefore,
              mySide: null,
              myActionLabel: '无有效价格跳过',
              reason: `${coin} 批次无有效成交参考价`,
            });
            this.markFillsProcessed(leader, fills);
            stateDirty = true;
            continue;
          }

          if (agg.skippedPureOpenWhenBlocked) {
            const leaderDataGuard = this.getLeaderDataGuardReason(leader);
            const pauseDesc = this.state.globalManualPause
              ? this.state.globalPauseReason || '全局手动暂停'
              : leaderDataGuard ||
                this.leaderPauseReason[leader] ||
                (this.statePersistenceFailed ? '状态持久化失败，暂停新开仓' : '') ||
                (this.state.onlyReduce[leader] ? '仅平不开收尾模式' : '保护暂停');
            this.recordCopyAudit({
              leaderAddress: leader,
              leaderName: leaderLabel,
              coin,
              category: 'OPEN',
              outcome: 'SKIPPED_PAUSED',
              fills: extFills,
              curVirtualPos: curV,
              afterVirtualPos: curV,
              pendBefore: pend,
              cleanedPend: agg.cleanedPend,
              pendAfter: agg.cleanedPend,
              totalVirtualPosBefore: totalVBefore,
              mySide: null,
              myActionLabel: '暂停/收尾跳过开仓',
              reason: `保护机制已拦截纯新开仓: ${pauseDesc}`,
            });
            this.markFillsProcessed(leader, fills);
            stateDirty = true;
            continue;
          }

          if (Math.abs(agg.totalNewDelta) < 1e-9 && !agg.hasClose) {
            this.markFillsProcessed(leader, fills);
            stateDirty = true;
            continue;
          }

          this.logMsg(
            `[${leaderLabel}] ${coin} 动态聚合 ${agg.sortedFills.length} 笔成交 | 净变动:${
              agg.totalNewDelta >= 0 ? '+' : ''
            }${agg.totalNewDelta.toFixed(6)} (开=${agg.batchOpenDelta.toFixed(6)}, 平=${agg.batchCloseDelta.toFixed(
              6
            )}) | 巨鲸VWAP:$${agg.vwapPx.toFixed(4)} | 比例:${ratio.toFixed(6)} | V前=${curV.toFixed(
              6
            )} Pend前=${pend.toFixed(6)}`
          );

          if (agg.hasClose && Math.abs(curV) > 1e-8 && Math.abs(agg.batchOpenDelta) < 1e-9) {
            const leaderRem = await this.getLivePosSafe(leader, coin);
            if (this.stateEpoch !== flushEpoch) break;
            if (leaderRem !== null && Math.abs(leaderRem) === 0) {
              const { sz: flooredCurV, szDec, supported } = await this.floorSizeCheckedAsync(
                coin,
                Math.abs(curV)
              );
              if (this.stateEpoch !== flushEpoch) break;
              if (!supported) {
                this.recordCopyAudit({
                  leaderAddress: leader,
                  leaderName: leaderLabel,
                  coin,
                  category: 'CLOSE',
                  outcome: 'SKIPPED_UNSUPPORTED',
                  fills: extFills,
                  curVirtualPos: curV,
                  afterVirtualPos: curV,
                  pendBefore: pend,
                  cleanedPend: agg.cleanedPend,
                  pendAfter: agg.cleanedPend,
                  batchOpenDelta: agg.batchOpenDelta,
                  batchCloseDelta: agg.batchCloseDelta,
                  totalNewDelta: agg.totalNewDelta,
                  totalVirtualPosBefore: totalVBefore,
                  mySide: curV < 0 ? 'B' : 'A',
                  myActionLabel: '币种精度不支持',
                  reason: `大神已清仓 ${coin}，但当前环境不支持该币种精度查询`,
                });
                this.markFillsProcessed(leader, fills);
                stateDirty = true;
                continue;
              }
              const onchainSz = await this.getLivePosSafe(this.masterAddress, coin);
              if (this.stateEpoch !== flushEpoch) break;
              const totalV = this.getAllTrackedAddresses().reduce(
                (acc, a) => acc + (this.state.virtualPos[a]?.[coin] ?? 0),
                0
              );

              const plan = planFullCloseOnLeaderFlat({
                dryRun: this.dryRun,
                curV,
                flooredCurV,
                onchainSz,
                totalV,
                lastPx: agg.lastPx,
                minOrderUsd: ENGINE_CONSTANTS.MIN_ORDER_USD,
                szDecimals: szDec,
              });

              if (plan.action === 'skip_already_flat_onchain') {
                delete this.state.virtualPos[leader][coin];
                delete this.state.pendingDelta[leader][coin];
                this.recordCopyAudit({
                  leaderAddress: leader,
                  leaderName: leaderLabel,
                  coin,
                  category: 'CLOSE',
                  outcome: 'SKIPPED_FLAT',
                  fills: extFills,
                  curVirtualPos: curV,
                  afterVirtualPos: 0,
                  pendBefore: pend,
                  cleanedPend: agg.cleanedPend,
                  pendAfter: 0,
                  batchOpenDelta: agg.batchOpenDelta,
                  batchCloseDelta: agg.batchCloseDelta,
                  totalNewDelta: agg.totalNewDelta,
                  totalVirtualPosBefore: totalV,
                  mySide: curV < 0 ? 'B' : 'A',
                  myActionLabel:
                    onchainSz !== null && Math.abs(onchainSz) <= 1e-8
                      ? '链上已平仓·清理账本'
                      : '目标净仓已对齐·清理账本',
                  reason:
                    onchainSz !== null && Math.abs(onchainSz) <= 1e-8
                      ? `大神已清仓且主账户链上 ${coin} 持仓为 0，直接核销本地虚拟账本`
                      : `移除该大神后其余大神净仓位已与主账户链上 ${coin} 持仓一致，无需下单，直接清理虚拟账本`,
                });
                this.markFillsProcessed(leader, fills);
                this.saveState();
                stateDirty = false;
                continue;
              }

              if (plan.action === 'execute') {
                const isBuy = curV < 0;
                const actionLabel = isBuy ? '买入全平空单' : '卖出全平多单';
                this.logMsg(`大神已清仓 ${coin}，全平名下残留 ${plan.closeSz}`);
                const execRes = await this.executeTrade(
                  coin,
                  isBuy,
                  plan.closeSz,
                  agg.lastPx,
                  plan.canReduce,
                  agg.vwapPx,
                  `fullclose:${leader}:${coin}:${extFills
                    .map((f) => String(f.tid))
                    .sort()
                    .join(',')}`
                );
                if (this.stateEpoch !== flushEpoch) break;

                // Only a zero-fill attempt may use the "already flat" shortcut.
                // When any quantity filled, the pre-trade on-chain value is
                // stale and must never clear the remaining attribution.
                const postOnchainSz =
                  execRes.filledSz === 0 && !this.dryRun
                    ? await this.getLivePosSafe(this.masterAddress, coin)
                    : null;
                if (this.stateEpoch !== flushEpoch) break;
                const onchainAlreadyZero =
                  !this.dryRun && postOnchainSz !== null && Math.abs(postOnchainSz) < 1e-8;

                if (execRes.filledSz > 0 || onchainAlreadyZero) {
                  const ledgerUpdate = applyFullCloseFillToLedger({
                    curV,
                    filledSz: execRes.filledSz,
                  });
                  const nextVirtualPos = onchainAlreadyZero ? 0 : ledgerUpdate.nextVirtualPos;
                  const nextPendingDelta = onchainAlreadyZero ? 0 : ledgerUpdate.pendingCloseDelta;
                  const fullyClosed = nextVirtualPos === 0;
                  if (fullyClosed) {
                    delete this.state.virtualPos[leader][coin];
                    delete this.state.pendingDelta[leader][coin];
                  } else {
                    this.state.virtualPos[leader][coin] = nextVirtualPos;
                    this.state.pendingDelta[leader][coin] = nextPendingDelta;
                  }
                  this.recordCopyAudit({
                    leaderAddress: leader,
                    leaderName: leaderLabel,
                    coin,
                    category: 'CLOSE',
                    outcome: execRes.filledSz > 0 ? execRes.outcome : 'SKIPPED_FLAT',
                    fills: extFills,
                    curVirtualPos: curV,
                    afterVirtualPos: nextVirtualPos,
                    pendBefore: pend,
                    cleanedPend: agg.cleanedPend,
                    pendAfter: nextPendingDelta,
                    batchOpenDelta: agg.batchOpenDelta,
                    batchCloseDelta: agg.batchCloseDelta,
                    totalNewDelta: agg.totalNewDelta,
                    targetScaledSz: Math.abs(curV),
                    flooredExecSz: plan.closeSz,
                    targetNotionalUsd: plan.closeSz * agg.lastPx,
                    totalVirtualPosBefore: totalV,
                    canReduce: plan.canReduce,
                    mySide: isBuy ? 'B' : 'A',
                    myActionLabel: fullyClosed
                      ? actionLabel
                      : `${actionLabel}(部分成交待补平)`,
                    myMidPx: execRes.midPx,
                    myLimitPx: execRes.limitPx,
                    myAvgPx: execRes.avgPx,
                    myFilledSz: execRes.filledSz,
                    myOid: execRes.oid,
                    orderRttMs: execRes.orderRttMs,
                    reason:
                      onchainAlreadyZero
                        ? '下单未成交但复核链上持仓已为0，已清理虚拟账本'
                        : fullyClosed
                          ? `大神清仓触发全平 (${execRes.statusLabel})`
                          : `大神清仓触发全平仅成交 ${execRes.filledSz}/${plan.closeSz}，剩余 ${nextVirtualPos} 已保留并排队补平`,
                  });
                  this.markFillsProcessed(leader, fills);
                  this.saveState();
                  stateDirty = false;
                  didTrade = execRes.filledSz > 0 || didTrade;
                } else {
                  const fallbackPend = Number((-curV).toFixed(8));
                  this.state.pendingDelta[leader][coin] = fallbackPend;
                  this.recordCopyAudit({
                    leaderAddress: leader,
                    leaderName: leaderLabel,
                    coin,
                    category: 'CLOSE',
                    outcome: execRes.outcome === 'ERROR' ? 'ERROR' : 'REJECTED',
                    fills: extFills,
                    curVirtualPos: curV,
                    afterVirtualPos: curV,
                    pendBefore: pend,
                    cleanedPend: agg.cleanedPend,
                    pendAfter: fallbackPend,
                    batchOpenDelta: agg.batchOpenDelta,
                    batchCloseDelta: agg.batchCloseDelta,
                    totalNewDelta: agg.totalNewDelta,
                    targetScaledSz: Math.abs(curV),
                    flooredExecSz: plan.closeSz,
                    targetNotionalUsd: plan.closeSz * agg.lastPx,
                    totalVirtualPosBefore: totalV,
                    canReduce: plan.canReduce,
                    mySide: isBuy ? 'B' : 'A',
                    myActionLabel: `${actionLabel}(未成交待补平)`,
                    myMidPx: execRes.midPx,
                    myLimitPx: execRes.limitPx,
                    myOid: execRes.oid,
                    orderRttMs: execRes.orderRttMs,
                    reason: execRes.errorMsg || `全平单未能成交(${execRes.statusLabel})，已写入待补平队列`,
                  });
                  this.markFillsProcessed(leader, fills);
                  stateDirty = true;
                }
              } else {
                const fallbackPend = Number((-curV).toFixed(8));
                this.state.pendingDelta[leader][coin] = fallbackPend;
                this.recordCopyAudit({
                  leaderAddress: leader,
                  leaderName: leaderLabel,
                  coin,
                  category: 'CLOSE',
                  outcome: 'QUEUED_DUST',
                  fills: extFills,
                  curVirtualPos: curV,
                  afterVirtualPos: curV,
                  pendBefore: pend,
                  cleanedPend: agg.cleanedPend,
                  pendAfter: fallbackPend,
                  batchOpenDelta: agg.batchOpenDelta,
                  batchCloseDelta: agg.batchCloseDelta,
                  totalNewDelta: agg.totalNewDelta,
                  targetScaledSz: Math.abs(curV),
                  flooredExecSz: flooredCurV,
                  targetNotionalUsd: flooredCurV * agg.lastPx,
                  totalVirtualPosBefore: totalV,
                  mySide: curV < 0 ? 'B' : 'A',
                  myActionLabel: '残留平仓待重试',
                  reason: '全平金额不足 $10.5 或超出安全减仓条件，转入待补平队列',
                });
                this.markFillsProcessed(leader, fills);
                stateDirty = true;
              }
              continue;
            }
          }

          const baseV = curV + agg.cleanedPend;
          const newPend = agg.cleanedPend + agg.totalNewDelta;
          const newVTotal = baseV + agg.totalNewDelta;
          const isIncreasingRisk =
            Math.abs(agg.batchOpenDelta) > 1e-9 || Math.abs(newVTotal) > Math.abs(baseV) + 1e-9;

          const { sz: execSz, supported } = await this.floorSizeCheckedAsync(coin, Math.abs(newPend));
          if (this.stateEpoch !== flushEpoch) break;
          if (!supported) {
            this.recordCopyAudit({
              leaderAddress: leader,
              leaderName: leaderLabel,
              coin,
              category: this.inferAuditCategory(extFills, curV, isIncreasingRisk, curV),
              outcome: 'SKIPPED_UNSUPPORTED',
              fills: extFills,
              curVirtualPos: curV,
              afterVirtualPos: curV,
              pendBefore: pend,
              cleanedPend: agg.cleanedPend,
              pendAfter: agg.cleanedPend,
              batchOpenDelta: agg.batchOpenDelta,
              batchCloseDelta: agg.batchCloseDelta,
              totalNewDelta: agg.totalNewDelta,
              targetScaledSz: Math.abs(newPend),
              totalVirtualPosBefore: totalVBefore,
              mySide: newPend >= 0 ? 'B' : 'A',
              myActionLabel: '品种精度不支持',
              reason: `无法获取 ${coin} 交易精度或当前环境未启用`,
            });
            this.markFillsProcessed(leader, fills);
            stateDirty = true;
            continue;
          }

          const notional = execSz * agg.lastPx;
          if (execSz <= 0 || notional < ENGINE_CONSTANTS.MIN_ORDER_USD) {
            const nextPend = Math.abs(newPend) < 1e-8 ? 0 : Number(newPend.toFixed(8));
            if (nextPend === 0) {
              delete this.state.pendingDelta[leader][coin];
            } else {
              this.state.pendingDelta[leader][coin] = nextPend;
            }
            if (Math.abs(newPend) >= 1e-8) {
              this.recordCopyAudit({
                leaderAddress: leader,
                leaderName: leaderLabel,
                coin,
                category: this.inferAuditCategory(extFills, curV, isIncreasingRisk, curV),
                outcome: 'QUEUED_DUST',
                fills: extFills,
                curVirtualPos: curV,
                afterVirtualPos: curV,
                pendBefore: pend,
                cleanedPend: agg.cleanedPend,
                pendAfter: nextPend,
                batchOpenDelta: agg.batchOpenDelta,
                batchCloseDelta: agg.batchCloseDelta,
                totalNewDelta: agg.totalNewDelta,
                targetScaledSz: Math.abs(newPend),
                flooredExecSz: execSz,
                targetNotionalUsd: Math.abs(newPend) * agg.lastPx,
                totalVirtualPosBefore: totalVBefore,
                mySide: newPend >= 0 ? 'B' : 'A',
                myActionLabel: '蓄水池攒单(<$10.5)',
                reason: `累计待执行 ${newPend.toFixed(6)} (约 $${(
                  Math.abs(newPend) * agg.lastPx
                ).toFixed(2)} < $${ENGINE_CONSTANTS.MIN_ORDER_USD})，暂存蓄水池等待合并`,
              });
            }
            this.markFillsProcessed(leader, fills);
            stateDirty = true;
            continue;
          }

          const isBuy = newPend > 0;
          const catGuess = this.inferAuditCategory(
            extFills,
            curV,
            isIncreasingRisk,
            curV + (isBuy ? execSz : -execSz)
          );
          const closeRetryPend = computeCloseRetryPendingDelta({
            curV,
            existingPending: agg.cleanedPend,
            batchCloseDelta: agg.batchCloseDelta,
          });
          const hasCloseRetry = Math.abs(closeRetryPend) > 1e-8;

          if (isIncreasingRisk) {
            const snapAgeSec = (Date.now() - this.accountSnapshot.updatedTs) / 1000;
            if (didTrade || snapAgeSec > 3) {
              await this.refreshMySnapshot(false);
              if (this.stateEpoch !== flushEpoch) break;
              batchAddedNtl = 0;
            }
            if (!this.accountSnapshotComplete) {
              if (hasCloseRetry) {
                this.state.pendingDelta[leader][coin] = closeRetryPend;
              }
              this.recordCopyAudit({
                leaderAddress: leader,
                leaderName: leaderLabel,
                coin,
                category: catGuess,
                outcome: 'SKIPPED_RISK',
                fills: extFills,
                curVirtualPos: curV,
                afterVirtualPos: curV,
                pendBefore: pend,
                cleanedPend: agg.cleanedPend,
                pendAfter: this.state.pendingDelta[leader]?.[coin] ?? 0,
                batchOpenDelta: agg.batchOpenDelta,
                batchCloseDelta: agg.batchCloseDelta,
                totalNewDelta: agg.totalNewDelta,
                targetScaledSz: Math.abs(newPend),
                flooredExecSz: execSz,
                targetNotionalUsd: notional,
                totalVirtualPosBefore: totalVBefore,
                mySide: isBuy ? 'B' : 'A',
                myActionLabel: hasCloseRetry
                  ? '账户快照不完整·拦截加风险(旧仓待补平)'
                  : '账户快照不完整·拦截加风险',
                reason:
                  '现货或任一永续 DEX 仓位刷新失败，无法确认实时净值/敞口，禁止新增风险；等待下一轮快照恢复',
              });
              this.markFillsProcessed(leader, fills);
              stateDirty = true;
              continue;
            }
            const myEq = this.accountSnapshot.equity ?? 0;
            const myNtl = this.accountSnapshot.notional ?? 0;

            if (myEq > 0 && notional > myEq * ENGINE_CONSTANTS.MAX_SINGLE_ORDER_MULT) {
              if (hasCloseRetry) {
                this.state.pendingDelta[leader][coin] = closeRetryPend;
              }
              this.recordCopyAudit({
                leaderAddress: leader,
                leaderName: leaderLabel,
                coin,
                category: catGuess,
                outcome: 'SKIPPED_RISK',
                fills: extFills,
                curVirtualPos: curV,
                afterVirtualPos: curV,
                pendBefore: pend,
                cleanedPend: agg.cleanedPend,
                pendAfter: this.state.pendingDelta[leader]?.[coin] ?? 0,
                batchOpenDelta: agg.batchOpenDelta,
                batchCloseDelta: agg.batchCloseDelta,
                totalNewDelta: agg.totalNewDelta,
                targetScaledSz: Math.abs(newPend),
                flooredExecSz: execSz,
                targetNotionalUsd: notional,
                totalVirtualPosBefore: totalVBefore,
                mySide: isBuy ? 'B' : 'A',
                myActionLabel: hasCloseRetry ? '单笔4x风控拦截(旧仓待补平)' : '单笔4x风控拦截',
                reason: `目标金额 $${notional.toFixed(2)} 超出账户净值($${myEq.toFixed(2)}) 的 ${
                  ENGINE_CONSTANTS.MAX_SINGLE_ORDER_MULT
                }x 上限`,
              });
              this.markFillsProcessed(leader, fills);
              stateDirty = true;
              continue;
            }
            if (myEq > 0 && (myNtl + batchAddedNtl + notional) / myEq > ENGINE_CONSTANTS.MAX_ACCOUNT_LEVERAGE) {
              const projectedLev = (myNtl + batchAddedNtl + notional) / myEq;
              if (hasCloseRetry) {
                this.state.pendingDelta[leader][coin] = closeRetryPend;
              }
              this.recordCopyAudit({
                leaderAddress: leader,
                leaderName: leaderLabel,
                coin,
                category: catGuess,
                outcome: 'SKIPPED_RISK',
                fills: extFills,
                curVirtualPos: curV,
                afterVirtualPos: curV,
                pendBefore: pend,
                cleanedPend: agg.cleanedPend,
                pendAfter: this.state.pendingDelta[leader]?.[coin] ?? 0,
                batchOpenDelta: agg.batchOpenDelta,
                batchCloseDelta: agg.batchCloseDelta,
                totalNewDelta: agg.totalNewDelta,
                targetScaledSz: Math.abs(newPend),
                flooredExecSz: execSz,
                targetNotionalUsd: notional,
                totalVirtualPosBefore: totalVBefore,
                mySide: isBuy ? 'B' : 'A',
                myActionLabel: hasCloseRetry ? '总杠杆封顶拦截(旧仓待补平)' : '总杠杆封顶拦截',
                reason: `叠加后账户总杠杆将达 ${projectedLev.toFixed(2)}x > ${
                  ENGINE_CONSTANTS.MAX_ACCOUNT_LEVERAGE
                }x 封顶`,
              });
              this.markFillsProcessed(leader, fills);
              stateDirty = true;
              continue;
            }

            const nowSOpen = Date.now() / 1000;
            const waveRes = checkAndRecordOpenWave({
              coin,
              nowSec: nowSOpen,
              openTimestamps: this.state.openTimestamps,
              lastCoinWave: this.state.lastCoinWave,
              maxOpensPerHour: ENGINE_CONSTANTS.MAX_OPENS_PER_HOUR,
            });
            this.state.openTimestamps = waveRes.openTimestamps;
            this.state.lastCoinWave = waveRes.lastCoinWave;
            if (!waveRes.allowed) {
              this.state.globalManualPause = true;
              this.state.globalPauseReason = `1h独立建仓波次达${ENGINE_CONSTANTS.MAX_OPENS_PER_HOUR}次熔断`;
              if (hasCloseRetry) {
                this.state.pendingDelta[leader][coin] = closeRetryPend;
              }
              this.recordCopyAudit({
                leaderAddress: leader,
                leaderName: leaderLabel,
                coin,
                category: catGuess,
                outcome: 'SKIPPED_RISK',
                fills: extFills,
                curVirtualPos: curV,
                afterVirtualPos: curV,
                pendBefore: pend,
                cleanedPend: agg.cleanedPend,
                pendAfter: this.state.pendingDelta[leader]?.[coin] ?? 0,
                batchOpenDelta: agg.batchOpenDelta,
                batchCloseDelta: agg.batchCloseDelta,
                totalNewDelta: agg.totalNewDelta,
                targetScaledSz: Math.abs(newPend),
                flooredExecSz: execSz,
                targetNotionalUsd: notional,
                totalVirtualPosBefore: totalVBefore,
                mySide: isBuy ? 'B' : 'A',
                myActionLabel: hasCloseRetry ? '1h波次熔断拦截(旧仓待补平)' : '1h波次熔断拦截',
                reason: `1小时内独立建仓波次已达 ${ENGINE_CONSTANTS.MAX_OPENS_PER_HOUR} 次上限，已全局暂停新开仓`,
              });
              this.markFillsProcessed(leader, fills);
              this.saveState();
              stateDirty = false;
              continue;
            }
          }

          const signedTry = isBuy ? execSz : -execSz;
          const totalV = this.getAllTrackedAddresses().reduce(
            (acc, a) => acc + (this.state.virtualPos[a]?.[coin] ?? 0),
            0
          );
          const afterTryV = totalV + signedTry;
          const canReduce =
            Math.abs(afterTryV) < Math.abs(totalV) - 1e-10 &&
            (totalV * afterTryV >= -1e-12 || Math.abs(afterTryV) < 1e-8);

          const execRes = await this.executeTrade(
            coin,
            isBuy,
            execSz,
            agg.lastPx,
            canReduce,
            agg.vwapPx,
            `batch:${leader}:${coin}:${extFills
              .map((f) => String(f.tid))
              .sort()
              .join(',')}`
          );
          if (this.stateEpoch !== flushEpoch) break;

          const baseActionLabel =
            catGuess === 'FLIP'
              ? isBuy
                ? '空翻多/反手'
                : '多翻空/反手'
              : canReduce
                ? isBuy
                  ? '买入平空'
                  : '卖出平多'
                : isBuy
                  ? '买入开多'
                  : '卖出开空';

          if (execRes.filledSz > 0) {
            const signedFilled = isBuy ? execRes.filledSz : -execRes.filledSz;
            const newV = Number((curV + signedFilled).toFixed(8));
            const remPend = Number((newPend - signedFilled).toFixed(8));
            const afterVStored = Math.abs(newV) < 1e-8 ? 0 : newV;
            const afterPendStored = Math.abs(remPend) < 1e-8 ? 0 : remPend;
            if (afterVStored === 0) {
              delete this.state.virtualPos[leader][coin];
            } else {
              this.state.virtualPos[leader][coin] = afterVStored;
            }
            if (afterPendStored === 0) {
              delete this.state.pendingDelta[leader][coin];
            } else {
              this.state.pendingDelta[leader][coin] = afterPendStored;
            }
            if (isIncreasingRisk) {
              batchAddedNtl += execRes.filledSz * (execRes.avgPx || agg.lastPx);
            }
            this.recordCopyAudit({
              leaderAddress: leader,
              leaderName: leaderLabel,
              coin,
              category: this.inferAuditCategory(extFills, curV, isIncreasingRisk, afterVStored),
              outcome: execRes.outcome,
              fills: extFills,
              curVirtualPos: curV,
              afterVirtualPos: afterVStored,
              pendBefore: pend,
              cleanedPend: agg.cleanedPend,
              pendAfter: afterPendStored,
              batchOpenDelta: agg.batchOpenDelta,
              batchCloseDelta: agg.batchCloseDelta,
              totalNewDelta: agg.totalNewDelta,
              targetScaledSz: Math.abs(newPend),
              flooredExecSz: execSz,
              targetNotionalUsd: notional,
              totalVirtualPosBefore: totalV,
              canReduce,
              mySide: isBuy ? 'B' : 'A',
              myActionLabel: `${this.dryRun ? '模拟' : ''}${baseActionLabel}`,
              myMidPx: execRes.midPx,
              myLimitPx: execRes.limitPx,
              myAvgPx: execRes.avgPx,
              myFilledSz: execRes.filledSz,
              myOid: execRes.oid,
              orderRttMs: execRes.orderRttMs,
              reason:
                this.dryRun
                  ? `DRY_RUN 模拟按盘口Mid成交 (reduceOnly=${canReduce})`
                  : `IOC 实盘成交 ${execRes.filledSz}/${execSz} (reduceOnly=${canReduce})`,
            });
            this.markFillsProcessed(leader, fills);
            this.saveState();
            stateDirty = false;
            didTrade = true;
          } else {
            let pendAfterFail = this.state.pendingDelta[leader]?.[coin] ?? 0;
            const outcomeUnknown = execRes.statusLabel === 'outcome_unknown';
            if (!outcomeUnknown && execRes.outcome !== 'ERROR' && hasCloseRetry) {
              // Explicitly unfilled/rejected reversal: queue only the leg that
              // closes the old position so the orphan-close loop can recover it.
              pendAfterFail = closeRetryPend;
              this.state.pendingDelta[leader][coin] = closeRetryPend;
            } else if (!outcomeUnknown && !isIncreasingRisk) {
              pendAfterFail = Number(newPend.toFixed(8));
              this.state.pendingDelta[leader][coin] = pendAfterFail;
            }
            this.recordCopyAudit({
              leaderAddress: leader,
              leaderName: leaderLabel,
              coin,
              category: catGuess,
              outcome:
                execRes.outcome === 'ERROR'
                  ? 'ERROR'
                  : execRes.outcome === 'SKIPPED_PAUSED' || execRes.outcome === 'SKIPPED_UNSUPPORTED'
                    ? execRes.outcome
                    : 'REJECTED',
              fills: extFills,
              curVirtualPos: curV,
              afterVirtualPos: curV,
              pendBefore: pend,
              cleanedPend: agg.cleanedPend,
              pendAfter: pendAfterFail,
              batchOpenDelta: agg.batchOpenDelta,
              batchCloseDelta: agg.batchCloseDelta,
              totalNewDelta: agg.totalNewDelta,
              targetScaledSz: Math.abs(newPend),
              flooredExecSz: execSz,
              targetNotionalUsd: notional,
              totalVirtualPosBefore: totalV,
              canReduce,
              mySide: isBuy ? 'B' : 'A',
              myActionLabel:
                outcomeUnknown
                  ? `${baseActionLabel}(结果未知，已暂停)`
                  : execRes.outcome !== 'ERROR' && hasCloseRetry
                    ? `${baseActionLabel}(失败，旧仓待补平)`
                    : `${baseActionLabel}(失败)`,
              myMidPx: execRes.midPx,
              myLimitPx: execRes.limitPx,
              myOid: execRes.oid,
              orderRttMs: execRes.orderRttMs,
              reason: execRes.errorMsg || `订单未成交: ${execRes.statusLabel}`,
            });
            this.markFillsProcessed(leader, fills);
            stateDirty = true;
          }
        } catch (e) {
          this.logMsg(`处理 [${coin}] 批次异常: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    } finally {
      if (stateDirty && this.stateEpoch === flushEpoch) this.saveState();
      if (didTrade && this.stateEpoch === flushEpoch) await this.refreshMySnapshot(false);
      this.isFlushing = false;
    }
  }

  private async retryOrphanPendingCloses(): Promise<void> {
    if (!this.masterAddress) return;
    const releaseTradeLock = await this.acquireTradeLock();
    try {
      await this.retryOrphanPendingClosesLocked();
    } finally {
      releaseTradeLock();
    }
  }

  private async retryOrphanPendingClosesLocked(): Promise<void> {
    if (this.isFlushing || !this.masterAddress) return;
    if (this.getKeyMode() !== 'full' && !this.dryRun) return;
    if (this.state.globalPauseReason.includes('订单结果未知')) return;

    const nowMs = Date.now();
    const retryEpoch = this.stateEpoch;
    let didRetryTrade = false;
    let dirty = false;

    for (const leader of this.getAllTrackedAddresses()) {
      if (this.stateEpoch !== retryEpoch) return;
      const pendMap = this.state.pendingDelta[leader] ?? {};
      const cfg = this.leadersMap[leader];
      const leaderLabel = cfg?.name ?? `收尾_${leader.slice(0, 6)}..${leader.slice(-4)}`;

      for (const [coin, pend] of Object.entries(pendMap)) {
        if (this.stateEpoch !== retryEpoch) return;
        const curV = this.state.virtualPos[leader]?.[coin] ?? 0;
        if (Math.abs(curV) < 1e-8 || curV * pend >= 0) continue;
        // Only auto-retry if pendingDelta is trying to close substantially all of curV or reduce-only mode is active
        if (Math.abs(curV + pend) > 1e-6 && !this.state.onlyReduce[leader]) continue;

        const retryKey = `${leader}::${coin}`;
        if (nowMs - (this.lastOrphanCloseRetryMs.get(retryKey) ?? 0) < 15_000) continue;

        // Skip if there are buffered fills waiting for this coin
        if (this.fillBuffer.has(retryKey)) continue;

        const leaderRem = await this.getLivePosSafe(leader, coin);
        if (this.stateEpoch !== retryEpoch) return;
        if (leaderRem === null) continue;
        const leaderFlat = Math.abs(leaderRem) <= 1e-8;
        if (
          !shouldRetryOrphanClose({
            curV,
            pendingDelta: pend,
            leaderPosition: leaderRem,
            onlyReduce: Boolean(this.state.onlyReduce[leader]),
          })
        ) {
          continue;
        }

        this.lastOrphanCloseRetryMs.set(retryKey, nowMs);
        const { sz: flooredCurV, szDec, supported } = await this.floorSizeCheckedAsync(coin, Math.abs(curV));
        if (!supported || this.stateEpoch !== retryEpoch) continue;

        const dex = coin.includes(':') ? coin.split(':')[0] : '';
        let midPx = 0;
        try {
          const mids = await this.infoClient.allMids(dex ? { dex } : undefined);
          midPx = Number(mids[coin] ?? 0);
        } catch {
          midPx = 0;
        }
        if (midPx <= 0) continue;

        const onchainSz = await this.getLivePosSafe(this.masterAddress, coin);
        if (this.stateEpoch !== retryEpoch) return;
        const totalV = this.getAllTrackedAddresses().reduce(
          (acc, a) => acc + (this.state.virtualPos[a]?.[coin] ?? 0),
          0
        );

        const plan = planFullCloseOnLeaderFlat({
          dryRun: this.dryRun,
          curV,
          flooredCurV,
          onchainSz,
          totalV,
          lastPx: midPx,
          minOrderUsd: ENGINE_CONSTANTS.MIN_ORDER_USD,
          szDecimals: szDec,
        });

        if (plan.action === 'skip_already_flat_onchain') {
          delete this.state.virtualPos[leader][coin];
          delete this.state.pendingDelta[leader][coin];
          this.clearOrderSeed(`orphan:${leader}:${coin}`);
          dirty = true;
          this.recordCopyAudit({
            leaderAddress: leader,
            leaderName: leaderLabel,
            coin,
            category: 'ORPHAN_CLOSE',
            outcome: 'SKIPPED_FLAT',
            fills: [],
            curVirtualPos: curV,
            afterVirtualPos: 0,
            pendBefore: pend,
            cleanedPend: pend,
            pendAfter: 0,
            totalVirtualPosBefore: totalV,
            mySide: curV < 0 ? 'B' : 'A',
            myActionLabel: '残留巡检清理',
            myMidPx: midPx,
            reason:
              onchainSz !== null && Math.abs(onchainSz) <= 1e-8
                ? `12s 巡检核查: 我方链上 ${coin} 持仓已为 0，自动清理虚拟账本`
                : `12s 巡检核查: 移除该大神后其余大神净仓位已与链上 ${coin} 一致，无需下单，自动清理虚拟账本`,
          });
        } else if (plan.action === 'execute') {
          const isBuy = curV < 0;
          const orphanScope = `orphan:${leader}:${coin}`;
          const orderSeed = this.getOrCreateOrderSeed(
            orphanScope,
            `orphan:${leader}:${coin}:${curV.toFixed(8)}:${pend.toFixed(8)}`
          );
          if (!orderSeed) {
            this.logMsg(`[自动补平] ${coin} 幂等种子落盘失败，跳过本轮补平以保持状态可恢复`);
            continue;
          }
          this.logMsg(
            `[自动补平] ${leaderFlat ? '大神已清仓' : '大神方向已反转'} ${coin}，自动补单全平残留 ${plan.closeSz}`
          );
          const execRes = await this.executeTrade(
            coin,
            isBuy,
            plan.closeSz,
            midPx,
            plan.canReduce,
            0,
            orderSeed
          );
          if (this.stateEpoch !== retryEpoch) return;
          if (execRes.statusLabel !== 'outcome_unknown') {
            if (this.clearOrderSeed(orphanScope)) dirty = true;
          }
          if (execRes.filledSz > 0) {
            const ledgerUpdate = applyFullCloseFillToLedger({
              curV,
              filledSz: execRes.filledSz,
            });
            const nextVirtualPos = ledgerUpdate.nextVirtualPos;
            const nextPendingDelta = ledgerUpdate.pendingCloseDelta;
            const fullyClosed = ledgerUpdate.fullyClosed;
            if (fullyClosed) {
              delete this.state.virtualPos[leader][coin];
              delete this.state.pendingDelta[leader][coin];
            } else {
              this.state.virtualPos[leader][coin] = nextVirtualPos;
              this.state.pendingDelta[leader][coin] = nextPendingDelta;
            }
            dirty = true;
            didRetryTrade = true;
            this.recordCopyAudit({
              leaderAddress: leader,
              leaderName: leaderLabel,
              coin,
              category: 'ORPHAN_CLOSE',
              outcome: execRes.outcome,
              fills: [],
              curVirtualPos: curV,
              afterVirtualPos: nextVirtualPos,
              pendBefore: pend,
              cleanedPend: pend,
              pendAfter: nextPendingDelta,
              targetScaledSz: Math.abs(curV),
              flooredExecSz: plan.closeSz,
              targetNotionalUsd: plan.closeSz * midPx,
              totalVirtualPosBefore: totalV,
              canReduce: plan.canReduce,
              mySide: isBuy ? 'B' : 'A',
              myActionLabel: fullyClosed
                ? isBuy
                  ? '自动补平空单'
                  : '自动补平多单'
                : '自动补平部分成交待重试',
              myMidPx: execRes.midPx,
              myLimitPx: execRes.limitPx,
              myAvgPx: execRes.avgPx,
              myFilledSz: execRes.filledSz,
              myOid: execRes.oid,
              orderRttMs: execRes.orderRttMs,
              reason: fullyClosed
                ? `${leaderFlat ? '大神链上已清仓' : '大神方向已反转'}，12s 巡检自动补平残留 (${execRes.statusLabel})`
                : `${leaderFlat ? '大神链上已清仓' : '大神方向已反转'}，自动补平仅成交 ${execRes.filledSz}/${plan.closeSz}，剩余 ${nextVirtualPos} 等待下次巡检`,
            });
          } else {
            this.recordCopyAudit({
              leaderAddress: leader,
              leaderName: leaderLabel,
              coin,
              category: 'ORPHAN_CLOSE',
              outcome: execRes.outcome === 'ERROR' ? 'ERROR' : 'REJECTED',
              fills: [],
              curVirtualPos: curV,
              afterVirtualPos: curV,
              pendBefore: pend,
              cleanedPend: pend,
              pendAfter: pend,
              targetScaledSz: Math.abs(curV),
              flooredExecSz: plan.closeSz,
              targetNotionalUsd: plan.closeSz * midPx,
              totalVirtualPosBefore: totalV,
              canReduce: plan.canReduce,
              mySide: isBuy ? 'B' : 'A',
              myActionLabel: '自动补平失败',
              myMidPx: execRes.midPx,
              myLimitPx: execRes.limitPx,
              myOid: execRes.oid,
              orderRttMs: execRes.orderRttMs,
              reason: execRes.errorMsg || `自动补平未成交 (${execRes.statusLabel})`,
            });
          }
        }
      }
    }

    if (dirty && this.stateEpoch === retryEpoch) this.saveState();
    if (didRetryTrade && this.stateEpoch === retryEpoch) await this.refreshMySnapshot(false);
  }

  private async pollLeadersRestFallback(): Promise<void> {
    if (this.isPolling || !this.masterAddress) return;
    this.isPolling = true;
    try {
      const nowMs = Date.now();
      const pollFrom = Math.max(
        this.minSessionIngestMs,
        Number(this.state.lastRestPoll || nowMs) - 120000
      );

      // Advance lastRestPoll ONLY if ALL leaders' REST polls succeed
      const outcomes: boolean[] = [];
      for (const addr of this.getAllTrackedAddresses()) {
        try {
          const fills = await this.infoClient.userFillsByTime({
            user: addr,
            startTime: pollFrom,
            aggregateByTime: false,
          });
          if (!Array.isArray(fills)) {
            outcomes.push(false);
            continue;
          }
          for (const f of fills) {
            this.ingestFill(addr, f as unknown as ExtendedFillInput, 'rest');
          }
          outcomes.push(true);
        } catch {
          outcomes.push(false);
        }
      }
      if (shouldAdvanceRestPoll(outcomes)) {
        this.state.lastRestPoll = nowMs;
      }

      await this.retryOrphanPendingCloses();
    } finally {
      this.isPolling = false;
    }
  }

  private cleanupSeenAndOldTids(): void {
    const nowS = Date.now() / 1000;
    const cutoffMs = Date.now() - (ENGINE_CONSTANTS.MAX_RESTART_BACKFILL_MS + 600000);
    for (const [k, t] of this.seenTids.entries()) {
      if (nowS - t > 7200) this.seenTids.delete(k);
    }
    for (const [k, t] of Object.entries(this.state.processedTids)) {
      if (t < cutoffMs) delete this.state.processedTids[k];
    }
    this.state.openTimestamps = this.state.openTimestamps.filter((t) => nowS - t <= 3600);
    for (const [c, t] of Object.entries(this.state.lastCoinWave)) {
      if (nowS - t > 3600) delete this.state.lastCoinWave[c];
    }
    this.saveState();
  }

  private async getSyncedLeaderFillsMap(maxWaitFreshMs = 120_000): Promise<Map<string, StoredRawFill[]>> {
    const ordered = this.getOrderedLeaders();
    const entries = await Promise.all(
      ordered.map(async (cfg) => {
        try {
          const synced = await this.fillsStore.syncLeaderFullFills(this.infoClient, cfg.address, {
            maxWaitFreshMs,
          });
          return [cfg.address, synced.fills] as const;
        } catch {
          return [cfg.address, this.fillsStore.getCachedFills(cfg.address)] as const;
        }
      })
    );
    return new Map(entries);
  }

  private buildCycleStatsFromMap(
    fillsByLeader: Map<string, StoredRawFill[]>,
    nowMs = Date.now()
  ): {
    leaderCycles: LeaderCycleStat[];
    portfolioCycle: PortfolioCycleStat;
  } {
    const ordered = this.getOrderedLeaders();
    const leaderCycles: LeaderCycleStat[] = [];
    const fillsList: StoredRawFill[][] = [];
    for (const cfg of ordered) {
      const fills = fillsByLeader.get(cfg.address) ?? [];
      fillsList.push(fills);
      leaderCycles.push(computeLeaderCycleStat(cfg.address, cfg.name, fills, nowMs));
    }
    const portfolioCycle = computePortfolioCycleStat(fillsList, nowMs);
    return { leaderCycles, portfolioCycle };
  }

  public async getDailyReportsSnapshot(ensureSynced = true): Promise<DailyReportsResponse> {
    const nowMs = Date.now();
    const fillsMap = ensureSynced
      ? await this.getSyncedLeaderFillsMap(180_000)
      : new Map(
          this.getOrderedLeaders().map((cfg) => [
            cfg.address,
            this.fillsStore.getCachedFills(cfg.address),
          ])
        );
    const { leaderCycles, portfolioCycle } = this.buildCycleStatsFromMap(fillsMap, nowMs);
    return {
      ok: true,
      reports: this.auditStore.getDailyReports(),
      leaderCycles,
      portfolioCycle,
      notifyEnabled: this.hasNotifyConfigured(),
      notifyChannels: {
        telegram: Boolean(this.tgBotToken && this.tgChatId),
        webhook: Boolean(this.notifyWebhookUrl && isSafeWebhookUrl(this.notifyWebhookUrl)),
      },
      hasMasterAddress: Boolean(this.masterAddress),
    };
  }

  public async generateAndSendDailyReport(manualTrigger = false): Promise<DailyReportData> {
    if (this.dailyReportInFlight) {
      if (manualTrigger) throw new Error('早报正在生成中，请稍后重试');
      return this.dailyReportInFlight;
    }
    let task: Promise<DailyReportData>;
    task = this.generateAndSendDailyReportLocked(manualTrigger).finally(() => {
      if (this.dailyReportInFlight === task) this.dailyReportInFlight = null;
    });
    this.dailyReportInFlight = task;
    return task;
  }

  private async generateAndSendDailyReportLocked(manualTrigger = false): Promise<DailyReportData> {
    const now = new Date();
    const nowMs = now.getTime();
    const { datePart } = isMorning9Am(now, 'Asia/Shanghai');

    if (this.masterAddress) {
      await this.refreshAll(false).catch(() => undefined);
    } else {
      await this.refreshLeadersPublicData(0).catch(() => undefined);
    }

    const fillsMap = await this.getSyncedLeaderFillsMap(manualTrigger ? 30_000 : 120_000);
    const dayAgoMs = nowMs - 86_400_000;

    let totalLeaderFills24h = 0;
    let totalLeaderOpens24h = 0;

    const leaderItems: DailyReportLeaderItem[] = this.getOrderedLeaders().map((cfg) => {
      const addr = cfg.address;
      const allFills = fillsMap.get(addr) ?? [];
      const cycleStat = computeLeaderCycleStat(addr, cfg.name, allFills, nowMs);
      const fills24h = allFills.filter((f) => f.time >= dayAgoMs);
      const opensPast24h = fills24h.filter((f) => isOpenFill(f)).length;
      const closesPast24h = fills24h.length - opensPast24h;

      totalLeaderFills24h += fills24h.length;
      totalLeaderOpens24h += opensPast24h;

      const positions = this.leaderOnchainPositions[addr] ?? [];
      const positionsDesc =
        positions.length > 0
          ? positions
              .slice(0, 4)
              .map((p) => `${p.coin}${p.side}($${Math.round(p.notional)})`)
              .join(', ') + (positions.length > 4 ? ` 等${positions.length}个` : '')
          : '空仓';

      return {
        address: addr,
        name: cfg.name,
        weightPct: this.liveWeights[addr] ?? cfg.triWeight,
        liveEquity: this.leaderLiveEquities[addr] ?? null,
        inflow24h: this.leaderInflow24h[addr] ?? null,
        tradesPast24h: fills24h.length,
        opensPast24h,
        closesPast24h,
        daysSinceLastOpen: cycleStat.daysSinceLastOpen,
        lastOpenTimeStr: cycleStat.lastOpenTimeStr,
        positionsDesc,
      };
    });

    const audit24h = filterAuditRecords(this.auditStore.getAllRecords(), { days: 1 }, nowMs);
    const auditSummary = summarizeAuditRecords(audit24h);
    const stats24h: DailyReportData['stats24h'] = {
      totalLeaderFills24h,
      totalLeaderOpens24h,
      executedCopiesCount: auditSummary.executedCount,
      queuedDustCount: auditSummary.queuedDustCount,
      skippedCount: auditSummary.skippedCount,
      failedCount: auditSummary.failedCount,
      totalCopyVolumeUsd: auditSummary.totalMyCopyVolumeUsd,
      avgSlippageVsLeaderBps: auditSummary.avgSlippageVsLeaderBps,
    };

    const mode: DailyReportData['mode'] = !this.masterAddress
      ? 'UNCONFIGURED'
      : this.dryRun
        ? 'DRY_RUN'
        : 'LIVE';

    const myPositionsSummary =
      this.accountSnapshot.positions.length > 0
        ? this.accountSnapshot.positions
            .slice(0, 5)
            .map((p) => `${p.coin}${p.side} ${p.szi} ($${Math.round(p.notional)})`)
            .join(', ')
        : '当前空仓';

    const secs = Math.floor((nowMs - this.startTimeMs) / 1000);
    const d = Math.floor(secs / 86400);
    const h = Math.floor((secs % 86400) / 3600);
    const m = Math.floor((secs % 3600) / 60);
    const uptime = d > 0 ? `${d}天 ${h}小时 ${m}分` : `${h}小时 ${m}分`;

    const diagnosticConclusion = buildDailyDiagnosticConclusion({
      mode,
      wsConnected: this.wsConnected,
      leaders: leaderItems,
      stats24h,
    });

    const hasTg = Boolean(this.tgBotToken && this.tgChatId);
    const hasWebhook = Boolean(this.notifyWebhookUrl && isSafeWebhookUrl(this.notifyWebhookUrl));
    const attemptedDelivery = hasTg || hasWebhook;

    const report: DailyReportData = {
      id: manualTrigger ? `manual-${nowMs}` : `daily-${datePart}`,
      dateStr: datePart,
      createdAtMs: nowMs,
      createdAtStr: formatTz8Second(nowMs),
      mode,
      uptime,
      account: {
        configured: this.accountSnapshot.configured,
        equity: this.accountSnapshot.equity,
        upnl: this.accountSnapshot.upnl,
        leverage: this.accountSnapshot.leverage,
        positionCount: this.accountSnapshot.positions.length,
        notional: this.accountSnapshot.notional,
        positionsSummary: myPositionsSummary,
      },
      leaders: leaderItems,
      stats24h,
      diagnosticConclusion,
    };

    const text = formatDailyReportText(report);
    const deliveries = attemptedDelivery ? await this.sendPhoneNotify(text) : [];
    const deliveredLabels = deliveries
      .filter((r) => r.delivered)
      .map((r) => (r.channel === 'telegram' ? 'Telegram' : 'Webhook'));
    const failedDeliveries = deliveries.filter((r) => !r.delivered);
    const deliveredAll = attemptedDelivery && deliveries.length > 0 && failedDeliveries.length === 0;
    report.notifiedChannels = {
      telegram: deliveries.some((r) => r.channel === 'telegram' && r.delivered),
      webhook: deliveries.some((r) => r.channel === 'webhook' && r.delivered),
      attempted: attemptedDelivery,
      delivered: deliveredAll,
      results: deliveries,
      message: !attemptedDelivery
        ? '已生成并存档至“运行日志 -> 每日早报”；未配置 Telegram/Webhook 外部推送'
        : deliveredAll
          ? `已成功推送至外部通知通道（${deliveredLabels.join(' / ')}），并存档至运行日志早报页`
          : `外部通知发送未完全成功${deliveredLabels.length > 0 ? `（已成功：${deliveredLabels.join(' / ')}）` : ''}: ${failedDeliveries.map((r) => r.error || r.channel).join('; ')}；报告已存档`,
    };
    this.auditStore.saveDailyReport(report);

    if (!manualTrigger) {
      this.state.lastHeartbeatDate = datePart;
      this.saveState();
    }

    this.logMsg(
      `[${manualTrigger ? '手动早报' : '每日09:00早报'}] ${datePart} | 24h巨鲸成交${totalLeaderFills24h}笔(开仓${totalLeaderOpens24h}) | 我方成交${stats24h.executedCopiesCount}次 | ${
        !attemptedDelivery
          ? '已存档(未配置外部通知)'
          : deliveredAll
            ? `已推送通知(${deliveredLabels.join('/')})并存档`
            : `通知发送失败/部分失败(${failedDeliveries.map((r) => r.channel).join('/')})，报告已存档`
      }`
    );

    return report;
  }

  private async checkDailyHeartbeat(now = new Date()): Promise<void> {
    if (this.isGeneratingDailyReport) return;
    const { hour, datePart } = isMorning9Am(now, 'Asia/Shanghai');
    // The scheduled 09:00 window used to be only hour 09. If the process was
    // restarting or offline during that hour, the report was silently skipped
    // for the entire day. Allow a one-time catch-up any time after 09:00.
    if (hour < 9) return;
    const alreadySavedToday = this.auditStore
      .getDailyReports()
      .some((r) => r.id === `daily-${datePart}`);
    if (alreadySavedToday) {
      if (this.state.lastHeartbeatDate !== datePart) {
        this.state.lastHeartbeatDate = datePart;
        this.saveState();
      }
      return;
    }
    if (this.state.lastHeartbeatDate === datePart) {
      this.logMsg('[每日早报恢复] 状态标记显示今日已发送，但报告存档不存在，重新生成');
    }

    this.isGeneratingDailyReport = true;
    try {
      await this.generateAndSendDailyReport(false);
    } catch (e) {
      this.logMsg(`[每日早报异常] ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      this.isGeneratingDailyReport = false;
    }
  }

  private collectReconciliationDifferences() {
    const onchainByCoin: Record<string, number> = {};
    for (const p of this.accountSnapshot.positions) {
      onchainByCoin[p.coin] = p.szi;
    }
    const virtualByCoin: Record<string, number> = {};
    for (const a of this.getAllTrackedAddresses()) {
      for (const [coin, size] of Object.entries(this.state.virtualPos[a] ?? {})) {
        virtualByCoin[coin] = (virtualByCoin[coin] ?? 0) + size;
      }
    }
    return findLedgerReconciliationDifferences({
      virtualByCoin,
      onchainByCoin,
      tolerance: 1e-5,
    });
  }

  private applyReconciliationPause(
    differences: ReturnType<HyperliquidCopyEngine['collectReconciliationDifferences']>,
    label: string
  ): void {
    if (differences.length === 0) return;
    const signature = differences
      .map((d) => `${d.coin}:${d.virtualSize.toFixed(8)}:${d.onchainSize.toFixed(8)}`)
      .join('|');
    if (signature === this.lastReconciliationSignature && this.state.globalManualPause) return;
    this.lastReconciliationSignature = signature;

    for (const d of differences) {
      this.logMsg(
        `[${label}差异] ${d.coin}: 本地账本=${d.virtualSize.toFixed(6)} vs 链上真实=${d.onchainSize.toFixed(6)}`
      );
    }
    // Fail closed: a mismatch means the virtual ledger cannot be trusted for
    // sizing new risk. Closing/reduce-only flows remain available, and an
    // operator must explicitly resume new opens after investigating.
    this.state.globalManualPause = true;
    if (!this.state.globalPauseReason.includes('订单结果未知')) {
      this.state.globalPauseReason = `${label}发现 ${differences.length} 个币种账实不一致，已暂停新开仓`;
    }
    this.saveState();
    this.logMsg(
      `[对账保护] ${this.state.globalPauseReason}；请核对真实持仓与 copy_state 后再手动恢复`
    );
  }

  private reconcileOnStartup(): void {
    if (this.dryRun || this.getKeyMode() === 'unconfigured') return;
    this.applyReconciliationPause(this.collectReconciliationDifferences(), '启动对账');
  }

  private async reconcileLiveLedgerNow(label = '持续对账'): Promise<void> {
    if (
      this.dryRun ||
      this.getKeyMode() !== 'full' ||
      this.isFlushing ||
      this.isPolling ||
      this.tradeLockHeld ||
      this.isReconciling
    ) {
      return;
    }
    this.isReconciling = true;
    try {
      const beforeTs = this.accountSnapshot.updatedTs;
      await this.refreshMySnapshot(false);
      // A failed snapshot refresh may leave the old timestamp/value untouched;
      // never declare reconciliation clean from stale data.
      if (this.accountSnapshot.updatedTs === beforeTs || this.isFlushing || this.tradeLockHeld) return;
      if (!this.accountSnapshotComplete) return;
      const differences = this.collectReconciliationDifferences();
      if (differences.length === 0) {
        if (this.lastReconciliationSignature) {
          this.lastReconciliationSignature = '';
          this.logMsg(`[${label}] 账实差异已消除；全局暂停仍保留，需人工确认后恢复新开仓`);
        }
        return;
      }
      this.applyReconciliationPause(differences, label);
    } finally {
      this.isReconciling = false;
    }
  }

  public toggleLeaderPause(address: string): void {
    const normAddr = address.trim().toLowerCase();
    const cfg = this.leadersMap[normAddr];
    if (!cfg) return;
    const next = !this.state.manualPaused[normAddr];
    this.state.manualPaused[normAddr] = next;
    this.saveState();
    this.logMsg(`[前台操作] ${next ? '暂停' : '恢复'} [${cfg.name}] 新开仓`);
  }

  public toggleGlobalPause(): void {
    this.state.globalManualPause = !this.state.globalManualPause;
    if (this.state.globalManualPause) {
      this.state.globalPauseReason = '手动全局暂停';
    } else {
      this.state.globalPauseReason = '';
      this.state.openTimestamps = [];
      this.state.lastCoinWave = {};
    }
    this.saveState();
    this.logMsg(
      `[前台操作] ${
        this.state.globalManualPause ? '开启全局暂停开新仓' : '恢复全局正常跟单(已清空波次计数器)'
      }`
    );
  }

  public async emergencyCloseAll(): Promise<void> {
    const releaseTradeLock = await this.acquireTradeLock();
    try {
      await this.emergencyCloseAllLocked();
    } finally {
      releaseTradeLock();
    }
  }

  private async emergencyCloseAllLocked(): Promise<void> {
    if (!this.masterAddress) {
      throw new Error('未配置主钱包地址，无法执行全平操作');
    }
    if (!this.dryRun) {
      await this.refreshMySnapshot(false);
      if (!this.accountSnapshotComplete) {
        const msg = '紧急全平前账户快照不完整，未发送任何平仓单；已暂停新开仓，请检查数据源后重试';
        this.state.globalManualPause = true;
        if (!this.state.globalPauseReason.includes('订单结果未知')) {
          this.state.globalPauseReason = msg;
        }
        this.saveState();
        this.logMsg(`[紧急] ${msg}`);
        throw new Error(msg);
      }
    }
    this.logMsg('[紧急] 手动触发一键全平所有仓位');
    this.stateEpoch += 1;
    this.fillBuffer.clear();
    this.bufferFirstArrival.clear();
    this.bufferLastArrival.clear();

    if (this.dryRun) {
      for (const a of this.getAllTrackedAddresses()) {
        this.state.virtualPos[a] = {};
        this.state.pendingDelta[a] = {};
      }
      this.saveState();
      await this.refreshMySnapshot(false);
      this.logMsg('[模拟全平] DRY_RUN 模式下已清空模拟账本，未发送实盘单');
      return;
    }

    await this.refreshMySnapshot(false);
    const positions = [...this.accountSnapshot.positions];
    const failedCoins: string[] = [];
    for (const p of positions) {
      if (Math.abs(p.szi) < 1e-9) continue;
      const isBuy = p.szi < 0;
      const execRes = await this.executeTrade(
        p.coin,
        isBuy,
        Math.abs(p.szi),
        p.entryPx,
        true
      );
      if (execRes.filledSz <= 0) {
        failedCoins.push(p.coin);
      }
      const signedEmergencyFill = (isBuy ? 1 : -1) * execRes.filledSz;
      let emergencyRemaining = p.szi + signedEmergencyFill;
      if (
        !Number.isFinite(emergencyRemaining) ||
        Math.abs(emergencyRemaining) < 1e-8 ||
        emergencyRemaining * p.szi <= 0
      ) {
        emergencyRemaining = 0;
      }
      this.recordCopyAudit({
        leaderAddress: 'emergency',
        leaderName: '全局一键全平',
        coin: p.coin,
        category: 'EMERGENCY_CLOSE',
        outcome: execRes.filledSz > 0 ? execRes.outcome : execRes.outcome === 'ERROR' ? 'ERROR' : 'REJECTED',
        fills: [],
        curVirtualPos: p.szi,
        afterVirtualPos: Number(emergencyRemaining.toFixed(8)),
        pendBefore: 0,
        cleanedPend: 0,
        pendAfter: 0,
        targetScaledSz: Math.abs(p.szi),
        flooredExecSz: Math.abs(p.szi),
        targetNotionalUsd: Math.abs(p.notional),
        totalVirtualPosBefore: p.szi,
        canReduce: true,
        mySide: isBuy ? 'B' : 'A',
        myActionLabel:
          execRes.filledSz > 0 && emergencyRemaining !== 0
            ? '紧急一键全平(部分成交待人工处理)'
            : '紧急一键全平',
        myMidPx: execRes.midPx,
        myLimitPx: execRes.limitPx,
        myAvgPx: execRes.avgPx,
        myFilledSz: execRes.filledSz,
        myOid: execRes.oid,
        orderRttMs: execRes.orderRttMs,
        reason:
          execRes.filledSz > 0
            ? emergencyRemaining !== 0
              ? `紧急全平仅成交 ${execRes.filledSz}/${Math.abs(p.szi)}，剩余 ${emergencyRemaining} (${execRes.statusLabel})`
              : `紧急全平成交 (${execRes.statusLabel})`
            : execRes.errorMsg || '紧急全平未成交',
      });
    }

    await this.refreshMySnapshot(false);
    if (!this.dryRun && !this.accountSnapshotComplete) {
      const msg = '紧急全平后账户快照不完整，无法确认剩余仓位，本地账本未清理；已暂停新开仓，请人工核对';
      this.state.globalManualPause = true;
      if (!this.state.globalPauseReason.includes('订单结果未知')) {
        this.state.globalPauseReason = msg;
      }
      this.saveState();
      this.logMsg(`[紧急] ${msg}`);
      throw new Error(msg);
    }
    const remainingCoins = this.accountSnapshot.positions
      .filter((p) => Math.abs(p.szi) >= 1e-9)
      .map((p) => p.coin);
    const remainingByCoin = new Map(
      this.accountSnapshot.positions
        .filter((p) => Math.abs(p.szi) >= 1e-9)
        .map((p) => [p.coin, p.szi] as const)
    );

    for (const a of this.getAllTrackedAddresses()) {
      if (remainingCoins.length === 0) {
        for (const scopeKey of Object.keys(this.state.orderClientIds ?? {})) {
          if (scopeKey.startsWith(`orphan:${a}:`)) delete this.state.orderClientIds[scopeKey];
        }
        this.state.virtualPos[a] = {};
        this.state.pendingDelta[a] = {};
      } else {
        for (const coin of Object.keys(this.state.virtualPos[a] ?? {})) {
          if (!remainingCoins.includes(coin)) {
            delete this.state.virtualPos[a][coin];
            delete this.state.pendingDelta[a][coin];
            this.clearOrderSeed(`orphan:${a}:${coin}`);
          }
        }
      }
    }
    if (remainingCoins.length > 0) {
      // Attribute the actual partially-closed residual back to leaders by the
      // same proportions as before the emergency. Stale pending targets are
      // discarded because the emergency action superseded them.
      for (const coin of remainingCoins) {
        const actualRemaining = remainingByCoin.get(coin) ?? 0;
        const virtualTotal = this.getAllTrackedAddresses().reduce(
          (sum, a) => sum + (this.state.virtualPos[a]?.[coin] ?? 0),
          0
        );
        const canScale =
          Math.abs(virtualTotal) > 1e-8 &&
          virtualTotal * actualRemaining > 0 &&
          Math.abs(actualRemaining) <= Math.abs(virtualTotal) + 1e-8;
        const factor = canScale ? Math.abs(actualRemaining / virtualTotal) : 0;
        for (const a of this.getAllTrackedAddresses()) {
          const oldSize = this.state.virtualPos[a]?.[coin];
          if (oldSize !== undefined) {
            const scaled = Number((oldSize * factor).toFixed(8));
            if (scaled === 0) delete this.state.virtualPos[a][coin];
            else this.state.virtualPos[a][coin] = scaled;
          }
          if (this.state.pendingDelta[a]) delete this.state.pendingDelta[a][coin];
          this.clearOrderSeed(`orphan:${a}:${coin}`);
        }
      }
      this.state.globalManualPause = true;
      if (!this.state.globalPauseReason.includes('订单结果未知')) {
        this.state.globalPauseReason = '紧急全平未完全成功，仍有剩余仓位，已暂停新开仓待人工处理';
      }
    }
    this.saveState();
    if (remainingCoins.length > 0 || failedCoins.length > 0) {
      const msg = `部分仓位未能立即全平，请手动核查链上持仓: ${(
        remainingCoins.length > 0 ? remainingCoins : failedCoins
      ).join(', ')}`;
      this.logMsg(`[紧急] ${msg}`);
      throw new Error(msg);
    }
  }

  public async sendTestNotification(): Promise<{ ok: boolean; message: string; channel: string }> {
    if (!this.hasNotifyConfigured()) {
      throw new Error('未配置任何通知通道！请先在“钱包与参数设置”中填入 Telegram 或 Webhook 配置。');
    }

    const text = `🧪 [测试通知]\n时间: ${this.formatTsTz8()}\n状态: Hyperliquid 跟单台推送通道测试成功！\n当前模式: ${
      this.dryRun ? '模拟演习 DRY_RUN' : '实盘交易 LIVE'
    }\n风控保险丝: 全部正常`;

    const deliveries = await this.sendPhoneNotify(text);
    const failures = deliveries.filter((r) => !r.delivered);
    const successes = deliveries.filter((r) => r.delivered);
    if (failures.length > 0 || successes.length === 0) {
      const failureText = failures.map((r) => r.error || `${r.channel} 发送失败`).join(' / ');
      throw new Error(`推送失败: ${failureText || '没有可用通知通道'}`);
    }
    const labels = successes.map((r) => `${r.channel === 'telegram' ? 'Telegram' : 'Webhook'} 发送成功`);
    this.logMsg(`[手动测试] 推送测试成功: ${labels.join(' / ')}`);
    return { ok: true, message: labels.join(' / '), channel: labels.join(', ') };
  }

  public getStatusSnapshot() {
    const secs = Math.floor((Date.now() - this.startTimeMs) / 1000);
    const days = Math.floor(secs / 86400);
    const h = Math.floor((secs % 86400) / 3600);
    const m = Math.floor((secs % 3600) / 60);
    const s = secs % 60;
    const uptime = days > 0 ? `${days}天 ${h}小时 ${m}分` : `${h}小时 ${m}分 ${s}秒`;
    const nowS = Date.now() / 1000;
    const opens1h = this.state.openTimestamps.filter((t) => nowS - t <= 3600).length;

    const leaders: LeaderSnapshot[] = this.getOrderedLeaders().map((cfg) => {
      const addr = cfg.address;
      const paused = this.isOpenBlocked(addr);
      let reason = '';
      if (paused) {
        if (this.state.globalManualPause) reason = this.state.globalPauseReason || '全局手动暂停';
        else if (this.state.manualPaused[addr]) reason = '手动暂停';
        else if (this.statePersistenceFailed) reason = '状态持久化失败，暂停新开仓';
        else if (this.state.onlyReduce[addr]) reason = '收尾仅平不开';
        else if (this.getLeaderDataGuardReason(addr)) reason = this.getLeaderDataGuardReason(addr);
        else reason = this.leaderPauseReason[addr] || '风控触发';
      }
      return {
        address: addr,
        name: cfg.name,
        triWeight: cfg.triWeight,
        dualWeight: cfg.dualWeight,
        weight: this.liveWeights[addr] ?? cfg.triWeight,
        initEquity: cfg.initEquity,
        liveEquity: this.leaderLiveEquities[addr] ?? null,
        inflow24h: this.leaderInflow24h[addr] ?? null,
        ratio: this.liveRatios[addr] ?? 0,
        paused,
        onlyReduce: Boolean(this.state.onlyReduce[addr]),
        manualPaused: Boolean(this.state.manualPaused[addr]),
        autoPaused: Boolean(this.leaderAutoPaused[addr]),
        pauseReason: reason,
        virtualPos: { ...(this.state.virtualPos[addr] ?? {}) },
        pendingDelta: { ...(this.state.pendingDelta[addr] ?? {}) },
        onchainPositions: this.leaderOnchainPositions[addr] ?? [],
        recentFills: this.leaderRecentFills[addr] ?? [],
        lastFetchedAt: this.leaderLastFetchedAt[addr] ?? null,
        fetchError: this.leaderFetchErrors[addr] ?? null,
      };
    });

    const lastRestPollStr =
      Number(this.state.lastRestPoll || 0) > 0
        ? this.formatHmsTz8(new Date(Number(this.state.lastRestPoll)))
        : '--';

    return {
      keyMode: this.getKeyMode(),
      hasMasterAddress: Boolean(this.masterAddress),
      hasAgentPrivateKey: Boolean(this.agentPrivateKey),
      masterAddressMasked: this.masterAddress ? maskAddress(this.masterAddress) : '',
      masterAddress: this.masterAddress,
      dryRun: this.dryRun,
      followXyz: this.followXyz,
      wsConnected: this.wsConnected,
      abstractionMode: this.accountAbstractionMode,
      autoModeDesc: this.autoModeDesc,
      globalPause: this.state.globalManualPause,
      globalPauseReason: this.state.globalPauseReason,
      maxLeverage: ENGINE_CONSTANTS.MAX_ACCOUNT_LEVERAGE,
      opens1h,
      maxOpens1h: ENGINE_CONSTANTS.MAX_OPENS_PER_HOUR,
      notifyEnabled: this.hasNotifyConfigured(),
      notifyChannels: {
        telegram: Boolean(this.tgBotToken && this.tgChatId),
      webhook: Boolean(this.notifyWebhookUrl && isSafeWebhookUrl(this.notifyWebhookUrl)),
      },
      lastRestPollTime: lastRestPollStr,
      engineHeartbeat: '正常运行 (1.5~4s 滑动批处理 / 12s 巡检)',
      uptime,
      lastRestartAt: formatTz8Second(this.startTimeMs),
      lastRestartAtMs: this.startTimeMs,
      account: this.accountSnapshot,
      leaders,
      logs: [...this.recentLogs],
    };
  }

  private formatDateTimeTz8(d: Date): string {
    return d.toLocaleString('zh-CN', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
  }

  private formatRelativeTime(ts: number, now: number): string {
    const diffSec = Math.floor((now - ts) / 1000);
    if (diffSec < 60) return `${Math.max(1, diffSec)}秒前`;
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin}分钟前`;
    const diffHour = Math.floor(diffMin / 60);
    if (diffHour < 24) return `${diffHour}小时前`;
    const diffDay = Math.floor(diffHour / 24);
    return `${diffDay}天前`;
  }

  private mapStoredFillToDetailed(
    f: StoredRawFill,
    leader: { address: string; name: string },
    now: number
  ): DetailedTradeFill {
    const px = Number(f.px ?? 0);
    const sz = Number(f.sz ?? 0);
    const notional = Number((px * sz).toFixed(2));
    const closedPnl = Number(Number(f.closedPnl ?? 0).toFixed(4));
    const fee = Number(Number(f.fee ?? 0).toFixed(4));
    const feeToken = String(f.feeToken || 'USDC');
    const feeRateBps = notional > 0 ? Number(((fee / notional) * 10000).toFixed(2)) : 0;
    const startPosition = Number(Number(f.startPosition ?? 0).toFixed(4));
    const side = f.side === 'B' ? 'B' : 'A';
    const endPosition = Number((startPosition + (side === 'B' ? sz : -sz)).toFixed(4));
    const crossed = Boolean(f.crossed);
    const rawDir = String(f.dir || '');
    let action: '开多' | '平多' | '开空' | '平空' | '其他' = '其他';
    const sideLabel: '买入' | '卖出' = side === 'B' ? '买入' : '卖出';

    if (rawDir.includes('Open Long')) action = '开多';
    else if (rawDir.includes('Close Long')) action = '平多';
    else if (rawDir.includes('Open Short')) action = '开空';
    else if (rawDir.includes('Close Short')) action = '平空';
    else if (side === 'B') action = startPosition >= 0 ? '开多' : '平空';
    else if (side === 'A') action = startPosition <= 0 ? '开空' : '平多';

    const fillTime = Number(f.time ?? now);
    const hash = String(f.hash ?? '');

    return {
      leaderAddress: leader.address,
      leaderName: leader.name,
      coin: String(f.coin ?? ''),
      isXyz: String(f.coin ?? '').includes(':'),
      side,
      sideLabel,
      dir: rawDir || action,
      action,
      px,
      sz,
      notional,
      time: fillTime,
      timeStr: this.formatDateTimeTz8(new Date(fillTime)),
      relativeTime: this.formatRelativeTime(fillTime, now),
      startPosition,
      endPosition,
      closedPnl,
      hasPnl: Math.abs(closedPnl) > 0.0001,
      fee,
      feeToken,
      feeRateBps,
      crossed,
      oid: Number(f.oid ?? 0),
      tid: f.tid ?? '',
      hash,
      twapId: f.twapId ?? null,
      explorerUrl: hash ? `https://app.hyperliquid.xyz/explorer/tx/${hash}` : '',
    };
  }

  private async ensureDetailedTradesBase(
    days: number,
    force: boolean
  ): Promise<{
    timestamp: number;
    allTrades: DetailedTradeFill[];
    summaryAll: LeaderTradesSummary;
    summaries: Record<string, LeaderTradesSummary>;
    coverageByLeader: Record<string, LeaderFillCoverage>;
  }> {
    const now = Date.now();
    if (
      !force &&
      this.detailedTradesCache &&
      this.detailedTradesCache.days === days &&
      now - this.detailedTradesCache.timestamp < 90_000
    ) {
      return this.detailedTradesCache;
    }

    const startTime = days > 0 ? now - days * 24 * 3600 * 1000 : 0;
    const leadersToFetch = this.getOrderedLeaders().map((cfg) => ({
      address: cfg.address,
      name: cfg.name,
    }));

    const allTrades: DetailedTradeFill[] = [];
    const summaries: Record<string, LeaderTradesSummary> = {};
    const coverageByLeader: Record<string, LeaderFillCoverage> = {};

    await Promise.all(
      leadersToFetch.map(async (leader) => {
        try {
          const synced = await this.fillsStore.syncLeaderFullFills(
            this.infoClient,
            leader.address,
            { maxWaitFreshMs: force ? 0 : 120_000 }
          );
          const fullFills = synced.fills;
          const scopedFills =
            startTime > 0 ? fullFills.filter((f) => f.time >= startTime) : fullFills;

          const leaderTrades = scopedFills
            .map((f) => this.mapStoredFillToDetailed(f, leader, now))
            .sort((a, b) => b.time - a.time);

          allTrades.push(...leaderTrades);
          summaries[leader.address] = this.calculateTradesSummary(
            leader.address,
            leader.name,
            leaderTrades
          );
          coverageByLeader[leader.address] = {
            firstFillDate:
              fullFills.length > 0
                ? this.formatDateTimeTz8(new Date(fullFills[0].time)).slice(0, 10)
                : '--',
            lastFillDate:
              fullFills.length > 0
                ? this.formatDateTimeTz8(new Date(fullFills[fullFills.length - 1].time)).slice(0, 10)
                : '--',
            totalFills: fullFills.length,
            windowFills: leaderTrades.length,
          };
        } catch (err) {
          console.error(`Failed to fetch fills for leader ${leader.name}:`, err);
          summaries[leader.address] = this.calculateTradesSummary(
            leader.address,
            leader.name,
            []
          );
          coverageByLeader[leader.address] = {
            firstFillDate: '--',
            lastFillDate: '--',
            totalFills: 0,
            windowFills: 0,
          };
        }
      })
    );

    allTrades.sort((a, b) => b.time - a.time);
    const summaryAll = this.calculateTradesSummary('all', '全部大神汇总', allTrades);

    this.detailedTradesCache = {
      timestamp: now,
      days,
      allTrades,
      summaryAll,
      summaries,
      coverageByLeader,
    };

    return this.detailedTradesCache;
  }

  private filterAndSortDetailedTrades(
    trades: DetailedTradeFill[],
    filters?: {
      leader?: string;
      market?: string;
      action?: string;
      execution?: string;
      q?: string;
      sort?: string;
    }
  ): DetailedTradeFill[] {
    let list = trades;
    const leader = filters?.leader ?? 'all';
    const market = filters?.market ?? 'all';
    const action = filters?.action ?? 'all';
    const execution = filters?.execution ?? 'all';
    const q = (filters?.q ?? '').trim().toLowerCase();
    const sortBy = filters?.sort ?? 'time_desc';

    if (leader && leader !== 'all') {
      list = list.filter((t) => t.leaderAddress === leader);
    }
    if (market === 'main') {
      list = list.filter((t) => !t.isXyz);
    } else if (market === 'xyz') {
      list = list.filter((t) => t.isXyz);
    }

    if (action === 'open_long') list = list.filter((t) => t.action === '开多');
    else if (action === 'close_long') list = list.filter((t) => t.action === '平多');
    else if (action === 'open_short') list = list.filter((t) => t.action === '开空');
    else if (action === 'close_short') list = list.filter((t) => t.action === '平空');
    else if (action === 'has_pnl') list = list.filter((t) => t.hasPnl);
    else if (action === 'profit') list = list.filter((t) => t.closedPnl > 0.0001);
    else if (action === 'loss') list = list.filter((t) => t.closedPnl < -0.0001);

    if (execution === 'taker') list = list.filter((t) => t.crossed);
    else if (execution === 'maker') list = list.filter((t) => !t.crossed);

    if (q) {
      list = list.filter(
        (t) =>
          t.coin.toLowerCase().includes(q) ||
          String(t.oid).includes(q) ||
          String(t.tid).includes(q) ||
          t.hash.toLowerCase().includes(q) ||
          t.action.includes(q) ||
          t.leaderName.toLowerCase().includes(q)
      );
    }

    if (sortBy === 'time_desc') {
      return list === trades ? list : [...list].sort((a, b) => b.time - a.time);
    }
    const sorted = [...list];
    if (sortBy === 'time_asc') sorted.sort((a, b) => a.time - b.time);
    else if (sortBy === 'notional_desc') sorted.sort((a, b) => b.notional - a.notional);
    else if (sortBy === 'pnl_desc') sorted.sort((a, b) => b.closedPnl - a.closedPnl);
    else if (sortBy === 'pnl_asc') sorted.sort((a, b) => a.closedPnl - b.closedPnl);
    return sorted;
  }

  public async getLeaderDetailedTrades(
    days: number = 30,
    force: boolean = false,
    query?: {
      leader?: string;
      market?: string;
      action?: string;
      execution?: string;
      q?: string;
      sort?: string;
      page?: number;
      pageSize?: number;
    }
  ): Promise<DetailedTradesResponse> {
    const base = await this.ensureDetailedTradesBase(days, force);
    const filtered = this.filterAndSortDetailedTrades(base.allTrades, query);
    const pageSize = Math.min(200, Math.max(10, Number(query?.pageSize ?? 50)));
    const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
    const page = Math.min(totalPages, Math.max(1, Number(query?.page ?? 1)));
    const startIdx = (page - 1) * pageSize;
    const pagedTrades = filtered.slice(startIdx, startIdx + pageSize);

    return {
      ok: true,
      days,
      cachedAt: base.timestamp,
      cachedAtStr: this.formatDateTimeTz8(new Date(base.timestamp)),
      totalAvailableTrades: base.allTrades.length,
      filteredTotalTrades: filtered.length,
      page,
      pageSize,
      totalPages,
      coverageByLeader: base.coverageByLeader,
      summaryAll: base.summaryAll,
      summaries: base.summaries,
      trades: pagedTrades,
    };
  }

  public async exportLeaderDetailedTradesCsv(
    days: number = 30,
    query?: {
      leader?: string;
      market?: string;
      action?: string;
      execution?: string;
      q?: string;
      sort?: string;
    }
  ): Promise<string> {
    const base = await this.ensureDetailedTradesBase(days, false);
    const filtered = this.filterAndSortDetailedTrades(base.allTrades, query);
    const headers = [
      '时间(UTC+8)',
      '大神名称',
      '大神地址',
      '市场分类',
      '交易币种',
      '操作动作',
      '买卖方向',
      '成交均价(USD)',
      '成交数量',
      '名义成交价值(USD)',
      '初始仓位',
      '成交后仓位',
      '已实现盈亏(USD)',
      '手续费(USD)',
      '手续费币种',
      '费率(bps)',
      '撮合类型(Taker/Maker)',
      '订单ID(oid)',
      '成交ID(tid)',
      '区块交易哈希(hash)',
      '区块浏览器链接',
    ];

    const lines = [headers.join(',')];
    for (const t of filtered) {
      lines.push(
        [
          `"${t.timeStr}"`,
          `"${t.leaderName.replace(/"/g, '""')}"`,
          `"${t.leaderAddress}"`,
          `"${t.isXyz ? 'XYZ美股合约' : '主合约'}"`,
          `"${t.coin}"`,
          `"${t.action}"`,
          `"${t.sideLabel}"`,
          t.px,
          t.sz,
          t.notional,
          t.startPosition,
          t.endPosition,
          t.closedPnl,
          t.fee,
          `"${t.feeToken}"`,
          t.feeRateBps,
          `"${t.crossed ? 'Taker(市价)' : 'Maker(挂单)'}"`,
          `"${t.oid}"`,
          `"${t.tid}"`,
          `"${t.hash}"`,
          `"${t.explorerUrl}"`,
        ].join(',')
      );
    }
    return '\uFEFF' + lines.join('\n');
  }

  private calculateTradesSummary(
    address: string,
    name: string,
    trades: DetailedTradeFill[]
  ): LeaderTradesSummary {
    const totalTrades = trades.length;
    const totalVolume = Number(trades.reduce((sum, t) => sum + t.notional, 0).toFixed(2));
    const totalClosedPnl = Number(trades.reduce((sum, t) => sum + t.closedPnl, 0).toFixed(2));
    const winTrades = trades.filter((t) => t.closedPnl > 0.0001).length;
    const lossTrades = trades.filter((t) => t.closedPnl < -0.0001).length;
    const breakevenTrades = trades.filter(
      (t) =>
        (t.dir.toLowerCase().includes('close') || t.action.startsWith('平')) &&
        Math.abs(t.closedPnl) <= 0.0001
    ).length;
    const closingTrades = winTrades + lossTrades + breakevenTrades;
    const winRate =
      winTrades + lossTrades > 0
        ? Number(((winTrades / (winTrades + lossTrades)) * 100).toFixed(1))
        : 0;
    const totalFees = Number(trades.reduce((sum, t) => sum + t.fee, 0).toFixed(2));
    const takerCount = trades.filter((t) => t.crossed).length;
    const makerCount = trades.filter((t) => !t.crossed).length;
    const takerRatio =
      totalTrades > 0 ? Number(((takerCount / totalTrades) * 100).toFixed(1)) : 0;

    const coinMap = new Map<string, { count: number; volume: number; pnl: number }>();
    for (const t of trades) {
      const cur = coinMap.get(t.coin) ?? { count: 0, volume: 0, pnl: 0 };
      cur.count += 1;
      cur.volume += t.notional;
      cur.pnl += t.closedPnl;
      coinMap.set(t.coin, cur);
    }

    const topCoins = Array.from(coinMap.entries())
      .map(([coin, data]) => ({
        coin,
        count: data.count,
        volume: Number(data.volume.toFixed(2)),
        pnl: Number(data.pnl.toFixed(2)),
      }))
      .sort((a, b) => b.volume - a.volume)
      .slice(0, 8);

    return {
      leaderAddress: address,
      leaderName: name,
      totalTrades,
      totalVolume,
      totalClosedPnl,
      winTrades,
      lossTrades,
      breakevenTrades,
      closingTrades,
      winRate,
      totalFees,
      takerCount,
      makerCount,
      takerRatio,
      topCoins,
      firstTradeTime: trades[trades.length - 1]?.time ?? null,
      lastTradeTime: trades[0]?.time ?? null,
    };
  }

  public async getLeaderPerformance1y(
    force: boolean = false,
    range: 'all' | '1y' | '90d' | '30d' = 'all',
    options?: {
      initialCapitalUsd?: number;
      applyFriction?: boolean;
    }
  ): Promise<LeaderPerformance1yResponse> {
    const now = Date.now();
    const initialCapitalUsd = Math.max(50, Math.round(Number(options?.initialCapitalUsd) || 2000));
    const applyFriction = options?.applyFriction !== false;
    const cacheKey = `${range}:${initialCapitalUsd}:${applyFriction ? 1 : 0}`;
    const cached = this.performance1yCache[cacheKey];
    if (!force && cached && now - cached.timestamp < 180_000) {
      return cached.data;
    }

    const endMs = now;
    const isAll = range === 'all';
    const rangeDays = range === '30d' ? 30 : range === '90d' ? 90 : 365;
    const windowStartMs = isAll ? 0 : endMs - rangeDays * 24 * 3600 * 1000;
    const ledgerFetchStart = isAll ? 0 : windowStartMs - 60 * 86400_000;
    let successCount = 0;

    const orderedLeaders = this.getOrderedLeaders();
    const weightSum = orderedLeaders.reduce((acc, c) => acc + Math.max(0, c.triWeight), 0) || 1;

    const leaderResults = await Promise.all(
      orderedLeaders.map(async (cfg) => {
        const floorEquity =
          cfg.initEquity > 0 ? cfg.initEquity / ENGINE_CONSTANTS.MAX_RATIO_MULT : undefined;
        const allocatedUsd = initialCapitalUsd * (Math.max(0, cfg.triWeight) / weightSum);
        try {
          const portKey = `${cfg.address.toLowerCase()}:${isAll ? 'all' : 'win'}`;
          const portCached = this.portfolioHistoryCache.get(portKey);
          const portValid = !force && portCached && now - portCached.timestamp < 180_000;

          const [portAndLedger, syncedFills] = await Promise.all([
            portValid
              ? Promise.resolve({
                  port: portCached.port,
                  ledgerEvents: portCached.ledgerEvents,
                })
              : Promise.all([
                  this.infoClient.portfolio({ user: cfg.address }),
                  this.infoClient
                    .userNonFundingLedgerUpdates({
                      user: cfg.address,
                      startTime: ledgerFetchStart,
                    })
                    .catch(() => []),
                ]).then(([port, ledgerEvents]) => {
                  this.portfolioHistoryCache.set(portKey, {
                    timestamp: Date.now(),
                    port: port as any[],
                    ledgerEvents: ledgerEvents as any[],
                  });
                  return { port, ledgerEvents };
                }),
            this.fillsStore.syncLeaderFullFills(this.infoClient, cfg.address, {
              maxWaitFreshMs: force ? 0 : 120_000,
            }),
          ]);

          const port = portAndLedger.port;
          const ledgerEvents = portAndLedger.ledgerEvents;
          const allTime = port.find(([k]: [string, any]) => k === 'allTime')?.[1];
          const monthEntry = port.find(([k]: [string, any]) => k === 'month')?.[1];
          const merged = mergePortfolioAllTimeWithMonth(
            (allTime?.accountValueHistory ?? []) as [number, string | number][],
            (allTime?.pnlHistory ?? []) as [number, string | number][],
            (monthEntry?.accountValueHistory ?? []) as [number, string | number][],
            (monthEntry?.pnlHistory ?? []) as [number, string | number][]
          );
          const avHistory = merged.avHistory;
          const pnlHistory = merged.pnlHistory;
          const allTimeVolumeUsd = Number((allTime ?? monthEntry)?.vlm ?? 0);
          const rawLedger = (ledgerEvents ?? []) as (LedgerUpdateEvent & { time?: number })[];
          const ledgerCashflows = parseLedgerCashflows(rawLedger, cfg.address);
          const detailedLedgerEvents = extractDetailedLedgerEvents(
            rawLedger,
            cfg.address,
            isAll ? 0 : windowStartMs - 10 * 86400_000,
            endMs
          );
          if (avHistory.length > 0 || syncedFills.fills.length > 0) successCount += 1;

          const stats = computeLeader1yStats({
            address: cfg.address,
            name: cfg.name,
            avHistory,
            pnlHistory,
            startMs: windowStartMs,
            endMs,
            allTimeVolumeUsd,
            ledgerCashflows,
            ledgerEvents: detailedLedgerEvents,
            floorEquityUsd: floorEquity,
          });

          const replay = replayLeaderFills(cfg.address, cfg.name, syncedFills.fills, {
            allocatedUsd,
            avHistory,
            floorEquityUsd: floorEquity,
            minOrderUsd: ENGINE_CONSTANTS.MIN_ORDER_USD,
            cryptoTakerBps: 4.5,
            xyzTakerBps: 7.0,
            slippageBps: 2.0,
            applyFeeAndSlippage: applyFriction,
            startMs: windowStartMs,
            endMs,
          });

          return { stats, replay };
        } catch (err) {
          console.error(`Failed to fetch portfolio/fills for ${cfg.name}:`, err);
          return {
            stats: computeLeader1yStats({
              address: cfg.address,
              name: cfg.name,
              avHistory: [],
              pnlHistory: [],
              startMs: windowStartMs,
              endMs,
              allTimeVolumeUsd: 0,
              floorEquityUsd: floorEquity,
            }),
            replay: replayLeaderFills(cfg.address, cfg.name, [], {
              allocatedUsd,
              floorEquityUsd: floorEquity,
              applyFeeAndSlippage: applyFriction,
              startMs: windowStartMs,
              endMs,
            }),
          };
        }
      })
    );

    if (successCount === 0) {
      throw new Error('无法从 Hyperliquid 拉取所选大神的历史交易与净值序列，请稍后重试');
    }

    const leaders: Leader1yStats[] = leaderResults.map((x) => x.stats);
    const tradeReplays: LeaderTradeReplayStats[] = leaderResults.map((x) => x.replay);

    const startTimestamps = leaders
      .map((l) => l.points[0]?.t)
      .filter((t): t is number => Number.isFinite(t) && t > 0);
    const earliestStartMs =
      startTimestamps.length > 0 ? Math.min(...startTimestamps) : endMs - rangeDays * 86400_000;
    const jointStartMs = isAll
      ? startTimestamps.length > 0
        ? Math.max(...startTimestamps)
        : earliestStartMs
      : windowStartMs;

    const timeline = alignLeaderCurves(leaders, jointStartMs, endMs, 'raw');
    const timelineBot = alignLeaderCurves(leaders, jointStartMs, endMs, 'bot');
    const result: LeaderPerformance1yResponse = {
      ok: true,
      range,
      cachedAt: now,
      cachedAtStr: this.formatDateTimeTz8(new Date(now)),
      startMs: isAll ? earliestStartMs : windowStartMs,
      jointStartMs,
      endMs,
      leaders,
      timeline,
      timelineBot,
      tradeReplays,
      replayInitialCapitalUsd: initialCapitalUsd,
      replayApplyFriction: applyFriction,
    };

    this.performance1yCache[cacheKey] = {
      timestamp: now,
      data: result,
    };

    return result;
  }

  public getCopyAuditLogs(query?: AuditLogFilterQuery): CopyAuditLogsResponse {
    const all = this.auditStore.getAllRecords();
    const filtered = filterAuditRecords(all, query);
    const summary = summarizeAuditRecords(filtered);
    const pageSize = Math.min(200, Math.max(10, Number(query?.pageSize ?? 50) || 50));
    const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
    const page = Math.min(totalPages, Math.max(1, Number(query?.page ?? 1) || 1));
    const startIdx = (page - 1) * pageSize;

    return {
      ok: true,
      totalAvailableRecords: all.length,
      filteredTotalRecords: filtered.length,
      page,
      pageSize,
      totalPages,
      summary,
      records: filtered.slice(startIdx, startIdx + pageSize),
    };
  }

  public exportCopyAuditLogsCsv(query?: AuditLogFilterQuery): string {
    const all = this.auditStore.getAllRecords();
    const filtered = filterAuditRecords(all, query);
    return exportAuditRecordsCsv(filtered);
  }

  public exportCopyAuditLogsJsonl(query?: AuditLogFilterQuery): string {
    const all = this.auditStore.getAllRecords();
    const filtered = filterAuditRecords(all, query);
    return filtered.map((r) => JSON.stringify(r)).join('\n');
  }

  public getRawRuntimeLogs(query?: { q?: string; limit?: number }): RawRuntimeLogsResponse {
    const fullText = this.auditStore.getFullRuntimeLogText();
    const diskLines = fullText
      ? fullText.split('\n').filter((l) => l.length > 0)
      : [...this.recentLogs];
    const q = (query?.q ?? '').trim().toLowerCase();
    const matched = q ? diskLines.filter((l) => l.toLowerCase().includes(q)) : diskLines;
    const limit = Math.min(5000, Math.max(50, Number(query?.limit ?? 1000) || 1000));
    return {
      ok: true,
      totalLines: diskLines.length,
      filteredLines: matched.length,
      lines: matched.slice(Math.max(0, matched.length - limit)),
    };
  }

  public exportRawRuntimeLogs(): string {
    const full = this.auditStore.getFullRuntimeLogText();
    return full || this.recentLogs.join('\n');
  }
}

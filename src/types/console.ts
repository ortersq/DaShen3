export type KeyMode = 'unconfigured' | 'readonly' | 'full';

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

export interface LeaderConfigInput {
  address: string;
  name: string;
  weightPct: number;
  initEquity?: number;
}

export interface LeaderSnapshot {
  address: string;
  name: string;
  triWeight?: number;
  dualWeight: number;
  weight: number;
  initEquity?: number;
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

export interface ConsoleStatus {
  keyMode: KeyMode;
  hasMasterAddress: boolean;
  hasAgentPrivateKey: boolean;
  masterAddressMasked: string;
  masterAddress: string;
  dryRun: boolean;
  followXyz: boolean;
  wsConnected: boolean;
  abstractionMode: string;
  autoModeDesc: string;
  globalPause: boolean;
  globalPauseReason: string;
  maxLeverage: number;
  opens1h: number;
  maxOpens1h: number;
  notifyEnabled: boolean;
  notifyChannels: {
    telegram: boolean;
    webhook: boolean;
  };
  lastRestPollTime: string;
  engineHeartbeat: string;
  uptime: string;
  account: AccountSnapshot;
  leaders: LeaderSnapshot[];
  logs: string[];
}

export interface AuthStatus {
  authConfigured: boolean;
  hasEnvPassword: boolean;
}

export interface DetailedTradeFill {
  leaderAddress: string;
  leaderName: string;
  coin: string;
  isXyz: boolean;
  side: 'B' | 'A';
  sideLabel: '买入' | '卖出';
  dir: string;
  action: '开多' | '平多' | '开空' | '平空' | '其他';
  px: number;
  sz: number;
  notional: number;
  time: number;
  timeStr: string;
  relativeTime: string;
  startPosition: number;
  endPosition: number;
  closedPnl: number;
  hasPnl: boolean;
  fee: number;
  feeToken: string;
  feeRateBps: number;
  crossed: boolean; // true = Taker, false = Maker
  oid: number;
  tid: number | string;
  hash: string;
  twapId: number | null;
  explorerUrl: string;
}

export interface LeaderTradesSummary {
  leaderAddress: string;
  leaderName: string;
  totalTrades: number;
  totalVolume: number;
  totalClosedPnl: number;
  winTrades: number;
  lossTrades: number;
  breakevenTrades: number;
  closingTrades: number;
  winRate: number; // 0-100 percentage
  totalFees: number;
  takerCount: number;
  makerCount: number;
  takerRatio: number; // 0-100 percentage
  topCoins: { coin: string; count: number; volume: number; pnl: number }[];
  firstTradeTime: number | null;
  lastTradeTime: number | null;
}

export interface DetailedTradesResponse {
  ok: boolean;
  days: number;
  cachedAt: number;
  cachedAtStr: string;
  summaryAll: LeaderTradesSummary;
  summaries: Record<string, LeaderTradesSummary>;
  trades: DetailedTradeFill[];
  error?: string;
}
import {
  type Leader1yStats,
  type AlignedTimelineRow,
  type SimulatedPortfolioPoint,
} from '../engine/performanceCurve';

export interface LeaderPerformance1yResponse {
  ok: boolean;
  range?: 'all' | '1y';
  cachedAt: number;
  cachedAtStr: string;
  startMs: number;
  jointStartMs?: number;
  endMs: number;
  leaders: Leader1yStats[];
  timeline: AlignedTimelineRow[];
  timelineBot?: AlignedTimelineRow[];
  error?: string;
}

export interface StudioDailyCurvePoint {
  d: string;
  nav: number;
  ret: number;
  dd: number;
  pnl: number;
}

export interface StudioStep1Candidate {
  address: string;
  tracks: string[];
  real_equity?: number;
  age_days?: number;
  pnl_365?: number;
  dd_365?: number;
  win_months?: string;
  dep_usd?: number;
  wdr_usd?: number;
  eff_lev?: number;
}

export interface StudioCoinBreakdown {
  coin: string;
  cnt: number;
  vlm: number;
  pnl: number;
  wr: number;
}

export interface StudioRecentLog {
  time: string;
  coin: string;
  dir: string;
  vlm: number;
  px: number;
  pnl: number;
  mk: 'Taker' | 'Maker';
}

export interface StudioLeaderAnalysis {
  address: string;
  tracks: string[];
  real_equity: number;
  age_days: number;
  pnl_365: number;
  dd_365: number;
  twr_dd_365: number;
  twr_roi_365: number;
  win_months: string;
  dep_usd: number;
  wdr_usd: number;
  eff_lev: number;
  fills_30d_cnt: number;
  waves_30d: number;
  vlm_30d: number;
  pnl_30d: number;
  crypto_share: number;
  taker_pct: number;
  med_hold: number;
  wr_30d: number;
  pf_30d: number;
  style: '偏多' | '偏空' | '多空均衡';
  pass_quarter_pct: number;
  est_monthly_fee_rate: number;
  live_pos: string;
  score: number;
  verdict: string;
  checked: boolean;
  reasons: string[];
  has_csv: boolean;
  monthly_usd: Record<string, number>;
  monthly_pct?: Record<string, number>;
  daily_curve: StudioDailyCurvePoint[];
  batches?: Record<string, number>;
  target_vlm: number;
  coin_breakdown: StudioCoinBreakdown[];
  recent_30_logs: StudioRecentLog[];
}

export interface StudioPortfolioDailyPoint {
  d: string;
  eq: number;
  dd: number;
}

export interface StudioPortfolioItem {
  k: number;
  desc: string;
  addrs: string[];
  weights: number[];
  pass_rates: number[];
  common_months: number;
  win_months: number;
  month_wr_pct: number;
  ann_ret: number;
  max_m_dd: number;
  max_d_dd: number;
  worst_m: number;
  end_equity: number;
  sharpe: number;
  fee_usd: number;
  score: number;
  daily_series: StudioPortfolioDailyPoint[];
}

export interface StudioState {
  capital: number;
  allow_xyz: boolean;
  step1: {
    status: 'idle' | 'running' | 'done' | 'error';
    progress: number;
    total: number;
    msg: string;
    drop_stats: Record<string, number>;
    tracks_info: Record<string, number>;
    candidates: StudioStep1Candidate[];
  };
  step2: {
    status: 'idle' | 'running' | 'done' | 'error';
    progress: number;
    total: number;
    msg: string;
    leaders: StudioLeaderAnalysis[];
  };
  step3: {
    status: 'idle' | 'running' | 'done' | 'error';
    msg: string;
    corr_matrix: Record<string, number>;
    portfolios: StudioPortfolioItem[];
    selected_idx: number;
  };
}

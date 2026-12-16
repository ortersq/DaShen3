import fs from 'node:fs';
import path from 'node:path';
import {
  PRESET_5,
  SPOT_HEDGE_TOKENS,
  STABLECOINS,
  analyzeFills30dFeatures,
  auditMicroFillsForStep1,
  buildDailyTwrAndMonthly,
  buildFillsCsvContent,
  buildFiveTracksPool,
  checkRescueDeposits,
  computeCorrelationMatrix,
  computeStudioScoreAndVerdict,
  filterStage1Leaderboard,
  optimizeStudioPortfolios,
  type RawLeaderboardEntry,
  type RawLedgerEvent,
  type RawPortfolioWindow,
  type RawStudioFill,
} from '../engine/alphaStudio';
import { isValidEvmAddress } from '../engine/copyLogic';
import type {
  StudioLeaderAnalysis,
  StudioState,
  StudioStep1Candidate,
} from '../types/console';

const LEADERBOARD_URL = 'https://stats-data.hyperliquid.xyz/Mainnet/leaderboard';
const INFO_URL = 'https://api.hyperliquid.xyz/info';

class RateLimiter {
  private readonly maxWeight: number;
  private history: { ts: number; weight: number }[] = [];
  private queue: Promise<void> = Promise.resolve();

  constructor(maxWeightPerMin = 900) {
    this.maxWeight = maxWeightPerMin;
  }

  public acquire(weight = 20): Promise<void> {
    const next = this.queue.then(async () => {
      while (true) {
        const now = Date.now();
        while (this.history.length > 0 && now - this.history[0].ts > 60_000) {
          this.history.shift();
        }
        const used = this.history.reduce((s, item) => s + item.weight, 0);
        if (used + weight <= this.maxWeight) {
          this.history.push({ ts: now, weight });
          return;
        }
        const waitMs = Math.max(60_000 - (now - this.history[0].ts) + 100, 200);
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      }
    });
    this.queue = next.catch(() => undefined);
    return next;
  }
}

function createInitialState(): StudioState {
  return {
    capital: 2000.0,
    allow_xyz: true,
    step1: {
      status: 'idle',
      progress: 0,
      total: 0,
      msg: '等待开始',
      drop_stats: {},
      tracks_info: {},
      candidates: [],
    },
    step2: {
      status: 'idle',
      progress: 0,
      total: 0,
      msg: '请先完成第1步',
      leaders: [],
    },
    step3: {
      status: 'idle',
      msg: '请先完成第2步',
      corr_matrix: {},
      portfolios: [],
      selected_idx: 0,
    },
  };
}

export class AlphaStudioService {
  private readonly dataDir = path.resolve(process.cwd(), 'studio_reports');
  private readonly cacheFile = path.join(this.dataDir, 'studio_cache.json');
  private readonly limiter = new RateLimiter(900);
  private state: StudioState = createInitialState();
  private activeJobEpoch = 0;

  constructor() {
    this.ensureDir();
    this.loadCache();
  }

  private ensureDir(): void {
    if (!fs.existsSync(this.dataDir)) {
      fs.mkdirSync(this.dataDir, { recursive: true });
    }
  }

  private saveCache(): void {
    try {
      this.ensureDir();
      const tmp = `${this.cacheFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.state), 'utf-8');
      fs.renameSync(tmp, this.cacheFile);
    } catch {
      // swallow disk write error
    }
  }

  private loadCache(): void {
    try {
      if (!fs.existsSync(this.cacheFile)) return;
      const raw = JSON.parse(fs.readFileSync(this.cacheFile, 'utf-8')) as Partial<StudioState>;
      if (!raw || typeof raw !== 'object' || !raw.step1) return;
      this.state = {
        capital: typeof raw.capital === 'number' ? raw.capital : 2000.0,
        allow_xyz: typeof raw.allow_xyz === 'boolean' ? raw.allow_xyz : true,
        step1: raw.step1 ?? createInitialState().step1,
        step2: raw.step2 ?? createInitialState().step2,
        step3: raw.step3 ?? createInitialState().step3,
      };
      // Reset interrupted running tasks on restart
      if (this.state.step1.status === 'running') {
        this.state.step1.status = 'idle';
        this.state.step1.msg = '上次未完成，已重置';
      }
      if (this.state.step2.status === 'running') {
        this.state.step2.status = 'idle';
        this.state.step2.msg = '上次未完成，已重置';
      }
      if (this.state.step3.status === 'running') {
        this.state.step3.status = 'idle';
        this.state.step3.msg = '上次未完成，已重置';
      }
    } catch {
      this.state = createInitialState();
    }
  }

  public getLightState(): StudioState {
    return {
      capital: this.state.capital,
      allow_xyz: this.state.allow_xyz,
      step1: {
        ...this.state.step1,
        drop_stats: { ...this.state.step1.drop_stats },
        tracks_info: { ...this.state.step1.tracks_info },
        candidates: [...this.state.step1.candidates],
      },
      step2: {
        ...this.state.step2,
        leaders: this.state.step2.leaders.map((leader) => {
          const rest = { ...leader };
          delete rest.batches;
          delete rest.monthly_pct;
          return rest;
        }),
      },
      step3: {
        ...this.state.step3,
        corr_matrix: { ...this.state.step3.corr_matrix },
        portfolios: [...this.state.step3.portfolios],
      },
    };
  }

  private async getJson<T>(url: string): Promise<T> {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'HL-AlphaStudio/1.0' },
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    return (await res.json()) as T;
  }

  private async postInfo<T>(
    payload: Record<string, unknown>,
    weight = 20,
    retries = 5
  ): Promise<T | null> {
    for (let i = 0; i < retries; i++) {
      await this.limiter.acquire(weight);
      try {
        const res = await fetch(INFO_URL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': 'HL-AlphaStudio/1.0',
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(30_000),
        });
        if (res.status === 429) {
          await new Promise((r) => setTimeout(r, 4000 * (i + 1)));
          continue;
        }
        if (!res.ok) return null;
        return (await res.json()) as T;
      } catch {
        await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
      }
    }
    return null;
  }

  private async fetchFull30dFills(addr: string): Promise<RawStudioFill[]> {
    const nowMs = Date.now();
    const startMs = nowMs - 30 * 86_400_000;
    const allFills: RawStudioFill[] = [];
    const seen = new Set<string>();
    let curStart = startMs;

    while (true) {
      const res = await this.postInfo<RawStudioFill[]>(
        {
          type: 'userFillsByTime',
          user: addr,
          startTime: curStart,
          endTime: nowMs,
          aggregateByTime: false,
        },
        40
      );
      if (!res || !Array.isArray(res) || res.length === 0) break;
      const newItems = res.filter((f) => {
        const tid = String(f.tid ?? '');
        return tid && !seen.has(tid);
      });
      if (newItems.length === 0) break;
      for (const f of newItems) {
        seen.add(String(f.tid ?? ''));
        allFills.push(f);
      }
      if (res.length < 2000) break;
      const lastTs = Number(res[res.length - 1].time ?? 0);
      curStart = lastTs > curStart ? lastTs : curStart + 1;
    }

    allFills.sort((a, b) => {
      const dt = Number(a.time ?? 0) - Number(b.time ?? 0);
      if (dt !== 0) return dt;
      return Number(a.tid ?? 0) - Number(b.tid ?? 0);
    });
    return allFills;
  }

  private csvPathForAddress(addr: string): string {
    return path.join(this.dataDir, `trades_30d_${addr.toLowerCase().slice(0, 8)}.csv`);
  }

  public getCsvPathIfExists(addr: string): string | null {
    if (!isValidEvmAddress(addr)) return null;
    const p = this.csvPathForAddress(addr);
    return fs.existsSync(p) ? p : null;
  }

  public startStep1Scan(trackTopN: number, capital: number, allowXyz: boolean): void {
    if (this.state.step1.status === 'running') return;
    const epoch = ++this.activeJobEpoch;
    this.state.capital = capital;
    this.state.allow_xyz = allowXyz;
    this.state.step1 = {
      status: 'running',
      progress: 0,
      total: 1,
      msg: '正在下载 Hyperliquid 全网 4.8万地址榜单...',
      drop_stats: {},
      tracks_info: {},
      candidates: [],
    };
    void this.runStep1Worker(trackTopN, allowXyz, epoch);
  }

  private async runStep1Worker(
    trackTopN: number,
    allowXyz: boolean,
    epoch: number
  ): Promise<void> {
    try {
      const data = await this.getJson<{ leaderboardRows?: RawLeaderboardEntry[] }>(
        LEADERBOARD_URL
      );
      if (epoch !== this.activeJobEpoch) return;
      const rows = Array.isArray(data?.leaderboardRows) ? data.leaderboardRows : [];
      const stage1 = filterStage1Leaderboard(rows);
      const { tracksInfo, pool } = buildFiveTracksPool(stage1, trackTopN);
      const dropStats: Record<string, number> = {};
      const winners: StudioStep1Candidate[] = [];

      const incDrop = (reason: string) => {
        dropStats[reason] = (dropStats[reason] ?? 0) + 1;
      };

      this.state.step1.total = pool.length;
      this.state.step1.tracks_info = tracksInfo;
      this.state.step1.msg = `初筛合并去重共 ${pool.length} 位候选人，开始逐个 12 条金标准审计...`;

      for (let i = 0; i < pool.length; i++) {
        if (epoch !== this.activeJobEpoch) return;
        const c = pool[i];
        const addr = c.address;
        this.state.step1.progress = i + 1;
        this.state.step1.msg = `正在审计 [${i + 1}/${pool.length}] ${addr.slice(0, 10)}... (已通过 ${winners.length} 位)`;

        const portArr = await this.postInfo<[string, RawPortfolioWindow][]>(
          { type: 'portfolio', user: addr },
          20
        );
        if (epoch !== this.activeJobEpoch) return;
        if (!portArr || !Array.isArray(portArr)) {
          incDrop('API超时');
          continue;
        }
        const portDict = Object.fromEntries(portArr);
        const pInfo = buildDailyTwrAndMonthly(portDict, c.av);
        if (
          !pInfo ||
          pInfo.age_days < 180 ||
          pInfo.total_months < 5 ||
          pInfo.win_months / pInfo.total_months < 0.65 ||
          pInfo.dd_365 > 35.0 ||
          pInfo.pnl_365 <= 0
        ) {
          incDrop('1.运行<180天/月胜率<65%/年回撤>35%');
          continue;
        }

        const spot = await this.postInfo<{ balances?: { coin: string; total: string }[] }>(
          { type: 'spotClearinghouseState', user: addr },
          20
        );
        const st = await this.postInfo<{
          marginSummary?: { accountValue?: string };
          assetPositions?: { position: { positionValue: string; unrealizedPnl: string } }[];
        }>({ type: 'clearinghouseState', user: addr }, 20);
        const absRes = await this.postInfo<string | { abstraction?: string }>(
          { type: 'userAbstraction', user: addr },
          20
        );
        if (epoch !== this.activeJobEpoch) return;
        if (!spot || !st) continue;

        const balances = spot.balances ?? [];
        const hasHedge = balances.some((b) => {
          if (!SPOT_HEDGE_TOKENS.has(b.coin)) return false;
          const tot = Number(b.total);
          if (b.coin === 'UBTC') return tot > 0.05;
          if (b.coin === 'UETH') return tot > 0.5;
          return tot > 50;
        });
        if (hasHedge) {
          incDrop('2.持有加密现货套利');
          continue;
        }

        const spotStables = balances
          .filter((b) => STABLECOINS.has(b.coin))
          .reduce((s, b) => s + Number(b.total), 0);
        const perpAv = Number(st.marginSummary?.accountValue ?? 0);
        const absMode =
          typeof absRes === 'string'
            ? absRes
            : typeof absRes === 'object' && absRes
              ? (absRes.abstraction ?? 'unifiedAccount')
              : 'unifiedAccount';
        const usableCash =
          absMode === 'unifiedAccount' || absMode === 'portfolioMargin'
            ? Math.max(perpAv, spotStables)
            : perpAv + spotStables;
        if (usableCash < 40_000 || usableCash / Math.max(c.av, 1.0) < 0.7) {
          incDrop('3.实仓现金占比<70%');
          continue;
        }

        const positions = st.assetPositions ?? [];
        const totalNtl = positions.reduce((s, p) => s + Math.abs(Number(p.position.positionValue)), 0);
        const totalUpnl = positions.reduce((s, p) => s + Number(p.position.unrealizedPnl), 0);
        const effLev = totalNtl / usableCash;
        if (effLev > 8.0 || totalUpnl < -0.15 * usableCash) {
          incDrop('4.杠杆>8x或正扛巨额浮亏');
          continue;
        }

        const ledger = await this.postInfo<RawLedgerEvent[]>(
          { type: 'userNonFundingLedgerUpdates', user: addr, startTime: 0 },
          20
        );
        if (epoch !== this.activeJobEpoch) return;
        if (!ledger) continue;
        const rescueRes = checkRescueDeposits(
          addr,
          ledger,
          pInfo.pnl_pts,
          pInfo.av_map,
          pInfo.first_ts
        );
        if (!rescueRes.ok) {
          incDrop(`5.${rescueRes.reason}`);
          continue;
        }

        const fills = await this.postInfo<RawStudioFill[]>(
          { type: 'userFills', user: addr },
          60
        );
        if (epoch !== this.activeJobEpoch) return;
        const microAudit = auditMicroFillsForStep1(fills ?? [], allowXyz);
        if (!microAudit.ok) {
          incDrop(microAudit.dropReason ?? '6.微观特征未达标');
          continue;
        }

        winners.push({
          address: addr,
          tracks: c.tracks,
          real_equity: Math.max(pInfo.live_eq, usableCash),
          age_days: pInfo.age_days,
          pnl_365: pInfo.pnl_365,
          dd_365: pInfo.dd_365,
          win_months: `${pInfo.win_months}/${pInfo.total_months}`,
          dep_usd: rescueRes.depTotal,
          wdr_usd: rescueRes.wdrTotal,
          eff_lev: Number(effLev.toFixed(2)),
        });

        this.state.step1.candidates = [...winners];
        this.state.step1.drop_stats = { ...dropStats };
      }

      if (epoch !== this.activeJobEpoch) return;
      this.state.step1.status = 'done';
      this.state.step1.drop_stats = dropStats;
      this.state.step1.candidates = winners;
      this.state.step1.msg = `海选完成！全网 ${rows.length.toLocaleString('en-US')} 地址中共有 ${winners.length} 位完全通过 12 条金标准`;
      this.saveCache();
    } catch (e) {
      if (epoch !== this.activeJobEpoch) return;
      this.state.step1.status = 'error';
      this.state.step1.msg = `海选出错: ${e instanceof Error ? e.message : String(e)}`;
    }
  }

  public loadPresetStep1(capital: number, allowXyz: boolean): void {
    this.activeJobEpoch++;
    this.state.capital = capital;
    this.state.allow_xyz = allowXyz;
    this.state.step1 = {
      status: 'done',
      progress: PRESET_5.length,
      total: PRESET_5.length,
      msg: `已快速导入 ${PRESET_5.length} 位前期精选验证大神，请直接进入第 2 步拉取全部操作记录！`,
      drop_stats: { 快速导入预设池: PRESET_5.length },
      tracks_info: { 已验证精选池: PRESET_5.length },
      candidates: PRESET_5.map((a) => ({ address: a, tracks: ['精选预设池'] })),
    };
    this.saveCache();
  }

  private async analyzeSingleLeaderDeep(
    addr: string,
    capital: number,
    allowXyz: boolean,
    tracks?: string[]
  ): Promise<StudioLeaderAnalysis | null> {
    this.ensureDir();
    const portArr = await this.postInfo<[string, RawPortfolioWindow][]>(
      { type: 'portfolio', user: addr },
      20
    );
    const stMain =
      (await this.postInfo<{
        assetPositions?: { position: { coin: string; szi: string; positionValue: string; unrealizedPnl: string } }[];
      }>({ type: 'clearinghouseState', user: addr }, 20)) ?? {};
    const stXyz =
      (await this.postInfo<{
        assetPositions?: { position: { coin: string; szi: string; positionValue: string; unrealizedPnl: string } }[];
      }>({ type: 'clearinghouseState', user: addr, dex: 'xyz' }, 20)) ?? {};
    const spot =
      (await this.postInfo<{ balances?: { coin: string; total: string }[] }>(
        { type: 'spotClearinghouseState', user: addr },
        20
      )) ?? {};
    const ledger =
      (await this.postInfo<RawLedgerEvent[]>(
        { type: 'userNonFundingLedgerUpdates', user: addr, startTime: 0 },
        20
      )) ?? [];
    const fills30d = await this.fetchFull30dFills(addr);

    const portDict = Array.isArray(portArr) ? Object.fromEntries(portArr) : {};
    const pInfo = buildDailyTwrAndMonthly(portDict, 50_000);
    if (!pInfo) return null;

    const liveEq = pInfo.live_eq;
    const rescueRes = checkRescueDeposits(
      addr,
      ledger,
      pInfo.pnl_pts,
      pInfo.av_map,
      pInfo.first_ts
    );

    const hedgeTokens = (spot.balances ?? [])
      .filter((b) => {
        if (!SPOT_HEDGE_TOKENS.has(b.coin)) return false;
        const tot = Number(b.total);
        if (b.coin === 'UBTC') return tot > 0.05;
        if (b.coin === 'UETH') return tot > 0.5;
        return tot > 50;
      })
      .map((b) => b.coin);

    const livePos: string[] = [];
    let totalNtl = 0.0;
    for (const [lbl, st] of [
      ['主', stMain],
      ['XYZ', stXyz],
    ] as const) {
      for (const ap of st.assetPositions ?? []) {
        const p = ap.position;
        const szi = Number(p.szi ?? 0);
        if (Math.abs(szi) > 1e-8) {
          const ntl = Math.abs(Number(p.positionValue ?? 0));
          const upnl = Number(p.unrealizedPnl ?? 0);
          totalNtl += ntl;
          const upnlStr = `${upnl >= 0 ? '+' : '-'}$${Math.abs(Math.round(upnl)).toLocaleString('en-US')}`;
          livePos.push(
            `[${lbl}]${p.coin}(${szi > 0 ? '多' : '空'} $${Math.round(ntl).toLocaleString('en-US')}, 浮盈${upnlStr})`
          );
        }
      }
    }
    const effLev = Number((totalNtl / Math.max(liveEq, 1.0)).toFixed(2));

    // Export 30d full CSV file
    try {
      const csvPath = this.csvPathForAddress(addr);
      fs.writeFileSync(csvPath, buildFillsCsvContent(fills30d), 'utf-8');
    } catch {
      // ignore disk export error
    }

    const feat = analyzeFills30dFeatures(fills30d, liveEq, capital, allowXyz);
    const verdictObj = computeStudioScoreAndVerdict({
      ageDays: pInfo.age_days,
      okLedger: rescueRes.ok,
      rescueMsg: rescueRes.reason,
      hedgeTokens,
      takerPct: feat.taker_pct,
      passQuarterPct: feat.pass_quarter_pct,
      estMonthlyFeeRate: feat.est_monthly_fee_rate,
      dd365: pInfo.dd_365,
      cryptoShare: feat.crypto_share,
      allowXyz,
      lastTradeDays: feat.last_trade_days,
    });

    return {
      address: addr,
      tracks: tracks && tracks.length > 0 ? tracks : ['手动/预设'],
      real_equity: liveEq,
      age_days: pInfo.age_days,
      pnl_365: pInfo.pnl_365,
      dd_365: pInfo.dd_365,
      twr_dd_365: pInfo.twr_dd_365,
      twr_roi_365: pInfo.twr_roi_365,
      win_months: `${pInfo.win_months}/${pInfo.total_months}`,
      dep_usd: rescueRes.depTotal,
      wdr_usd: rescueRes.wdrTotal,
      eff_lev: effLev,
      fills_30d_cnt: feat.fills_30d_cnt,
      waves_30d: feat.waves_30d,
      vlm_30d: feat.vlm_30d,
      pnl_30d: feat.pnl_30d,
      crypto_share: feat.crypto_share,
      taker_pct: feat.taker_pct,
      med_hold: feat.med_hold,
      wr_30d: feat.wr_30d,
      pf_30d: feat.pf_30d,
      style: feat.style,
      pass_quarter_pct: feat.pass_quarter_pct,
      est_monthly_fee_rate: feat.est_monthly_fee_rate,
      live_pos: livePos.length > 0 ? livePos.join(' | ') : '当前空仓观望',
      score: verdictObj.score,
      verdict: verdictObj.verdict,
      checked: verdictObj.checked,
      reasons: verdictObj.reasons,
      has_csv: true,
      monthly_usd: pInfo.monthly_usd,
      monthly_pct: pInfo.monthly_pct,
      daily_curve: pInfo.daily_curve,
      batches: feat.target_batches,
      target_vlm: feat.target_vlm,
      coin_breakdown: feat.coin_breakdown,
      recent_30_logs: feat.recent_30_logs,
    };
  }

  public startStep2Analyze(capital: number, allowXyz: boolean): void {
    if (this.state.step2.status === 'running') return;
    const epoch = ++this.activeJobEpoch;
    const cands = [...this.state.step1.candidates];
    this.state.capital = capital;
    this.state.allow_xyz = allowXyz;
    this.state.step2 = {
      status: 'running',
      progress: 0,
      total: cands.length,
      msg:
        cands.length > 0
          ? '正在拉取每位大神近30天全量操作记录并做可行性判定...'
          : '第1步暂无候选名单，请先完成第1步或直接追加自定义地址',
      leaders: [],
    };
    if (cands.length === 0) {
      this.state.step2.status = 'idle';
      return;
    }
    void this.runStep2Worker(cands, capital, allowXyz, epoch);
  }

  private async runStep2Worker(
    cands: StudioStep1Candidate[],
    capital: number,
    allowXyz: boolean,
    epoch: number
  ): Promise<void> {
    try {
      const analyzed: StudioLeaderAnalysis[] = [];
      for (let i = 0; i < cands.length; i++) {
        if (epoch !== this.activeJobEpoch) return;
        const c = cands[i];
        this.state.step2.progress = i + 1;
        this.state.step2.msg = `正在深挖 [${i + 1}/${cands.length}] ${c.address.slice(0, 10)}... 的全量操作流水`;
        const res = await this.analyzeSingleLeaderDeep(
          c.address,
          capital,
          allowXyz,
          c.tracks
        );
        if (epoch !== this.activeJobEpoch) return;
        if (res) {
          analyzed.push(res);
          this.state.step2.leaders = [...analyzed].sort((a, b) => b.score - a.score);
        }
      }

      if (epoch !== this.activeJobEpoch) return;
      analyzed.sort((a, b) => b.score - a.score);
      this.state.step2.status = 'done';
      this.state.step2.leaders = analyzed;
      this.state.step2.msg = `全量流水分析完成！共深度体检 ${analyzed.length} 位大神，已给出自动跟单判定`;
      this.saveCache();
    } catch (e) {
      if (epoch !== this.activeJobEpoch) return;
      this.state.step2.status = 'error';
      this.state.step2.msg = `第2步分析出错: ${e instanceof Error ? e.message : String(e)}`;
    }
  }

  public async addCustomLeader(
    address: string,
    capital: number,
    allowXyz: boolean
  ): Promise<{ ok: boolean; error?: string }> {
    const clean = address.trim();
    if (!isValidEvmAddress(clean)) {
      return { ok: false, error: '请输入正确的 42 位 0x 钱包地址' };
    }
    this.state.capital = capital;
    this.state.allow_xyz = allowXyz;
    const res = await this.analyzeSingleLeaderDeep(clean, capital, allowXyz, ['手动添加']);
    if (!res) {
      return { ok: false, error: '无法拉取该地址历史数据' };
    }
    const filtered = this.state.step2.leaders.filter(
      (x) => x.address.toLowerCase() !== clean.toLowerCase()
    );
    this.state.step2.leaders = [res, ...filtered];
    this.state.step2.status = 'done';
    this.state.step2.msg = `已追加分析 ${clean.slice(0, 10)}...，当前共 ${this.state.step2.leaders.length} 位大神`;
    this.saveCache();
    return { ok: true };
  }

  public runStep3Optimize(
    selectedAddrs: string[],
    capital: number,
    allowXyz: boolean
  ): void {
    this.state.capital = capital;
    this.state.allow_xyz = allowXyz;

    const byAddr = new Map(this.state.step2.leaders.map((L) => [L.address.toLowerCase(), L]));
    const pool: StudioLeaderAnalysis[] = [];
    for (const a of selectedAddrs) {
      const found = byAddr.get(a.toLowerCase());
      if (found) pool.push(found);
    }

    if (pool.length === 0) {
      this.state.step3 = {
        status: 'error',
        msg: '请至少勾选 1 位大神！',
        corr_matrix: {},
        portfolios: [],
        selected_idx: 0,
      };
      return;
    }

    const corrMatrix = computeCorrelationMatrix(pool);
    const { totalEvaluated, merged } = optimizeStudioPortfolios(pool, capital);

    this.state.step3 = {
      status: 'done',
      msg:
        totalEvaluated > 0
          ? `寻优完成！共评估 ${totalEvaluated} 组有效方案，已为您选出最佳组合`
          : '没有找到同时满足82%直通率的组合，请调大本金或减少组合人数',
      corr_matrix: corrMatrix,
      portfolios: merged,
      selected_idx: 0,
    };
    this.saveCache();
  }

  public selectPortfolio(idx: number): void {
    const maxIdx = Math.max(0, this.state.step3.portfolios.length - 1);
    const safeIdx = Math.max(0, Math.min(maxIdx, Math.round(idx)));
    this.state.step3.selected_idx = safeIdx;
    this.saveCache();
  }

  public reset(): void {
    this.activeJobEpoch++;
    this.state = createInitialState();
    try {
      if (fs.existsSync(this.cacheFile)) {
        fs.unlinkSync(this.cacheFile);
      }
    } catch {
      // ignore
    }
  }
}

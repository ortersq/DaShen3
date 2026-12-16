import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import {
  Check,
  Copy,
  Download,
  FileText,
  Play,
  Plus,
  Rocket,
  Trash2,
  X,
  Zap,
} from 'lucide-react';
import { buildPythonLeadersSnippet } from '../engine/alphaStudio';
import { isValidEvmAddress } from '../engine/copyLogic';
import type {
  ConsoleStatus,
  LeaderConfigInput,
  StudioLeaderAnalysis,
  StudioState,
} from '../types/console';
import { fmtSignedUsd, fmtUsd } from '../utils/format';

interface AlphaStudioViewProps {
  token: string;
  status: ConsoleStatus;
  activeStep: 1 | 2 | 3 | 4;
  onActiveStepChange: (step: 1 | 2 | 3 | 4) => void;
  onStatusUpdated: (next: ConsoleStatus) => void;
  onAppliedToConsole?: () => void;
}

const SERIES_COLORS = ['#38bdf8', '#f59e0b', '#a78bfa', '#ec4899'];

interface ChartSeriesItem {
  name: string;
  color: string;
  width: number;
  data: { d: string; v: number; dd: number }[];
}

function StudioLineChart({
  seriesList,
  isEquityMode,
  ariaLabel,
}: {
  seriesList: ChartSeriesItem[];
  isEquityMode: boolean;
  ariaLabel: string;
}) {
  const gradId = useId();
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const geom = useMemo(() => {
    const width = 960;
    const height = 290;
    const padL = 68;
    const padR = 20;
    const padT = 18;
    const padB = 28;
    const pw = width - padL - padR;
    const ph = height - padT - padB;

    const allDays = Array.from(
      new Set(seriesList.flatMap((s) => s.data.map((p) => p.d)))
    ).sort();

    if (allDays.length < 2) {
      return null;
    }

    let minV = Infinity;
    let maxV = -Infinity;
    for (const s of seriesList) {
      for (const p of s.data) {
        if (p.v < minV) minV = p.v;
        if (p.v > maxV) maxV = p.v;
      }
    }
    if (!Number.isFinite(minV) || !Number.isFinite(maxV)) return null;
    if (minV === maxV) {
      maxV += 10;
      minV -= 10;
    }
    const margin = (maxV - minV) * 0.08;
    minV -= margin;
    maxV += margin;

    const dayToIdx = new Map(allDays.map((d, i) => [d, i]));
    const sx = (i: number) => padL + (i / (allDays.length - 1)) * pw;
    const sy = (v: number) => padT + ph - ((v - minV) / (maxV - minV)) * ph;

    const paths = seriesList.map((s) => {
      const sortedPts = s.data
        .filter((p) => dayToIdx.has(p.d))
        .sort((a, b) => (dayToIdx.get(a.d) ?? 0) - (dayToIdx.get(b.d) ?? 0));
      const dStr = sortedPts
        .map(
          (p, i) =>
            `${i === 0 ? 'M' : 'L'}${sx(dayToIdx.get(p.d)!).toFixed(1)},${sy(p.v).toFixed(1)}`
        )
        .join(' ');
      let areaStr = '';
      if (isEquityMode && sortedPts.length >= 2) {
        const firstX = sx(dayToIdx.get(sortedPts[0].d)!).toFixed(1);
        const lastX = sx(dayToIdx.get(sortedPts[sortedPts.length - 1].d)!).toFixed(1);
        const botY = (padT + ph).toFixed(1);
        areaStr = `${dStr} L${lastX},${botY} L${firstX},${botY} Z`;
      }
      return {
        ...s,
        dStr,
        areaStr,
        byDay: new Map(sortedPts.map((p) => [p.d, p])),
      };
    });

    const yTicks = [0, 0.25, 0.5, 0.75, 1].map((f) => minV + (maxV - minV) * f);
    const xIndices = [0, Math.floor(allDays.length / 2), allDays.length - 1];

    return {
      width,
      height,
      padL,
      padR,
      padT,
      padB,
      pw,
      ph,
      allDays,
      paths,
      yTicks,
      xIndices,
      sx,
      sy,
    };
  }, [seriesList, isEquityMode]);

  if (!geom) {
    return (
      <div className="h-[240px] flex items-center justify-center rounded-lg bg-[#090d14] border border-white/8 text-xs text-slate-400">
        曲线点数不足（需要至少 2 个公共交易日）
      </div>
    );
  }

  const activeIdx =
    hoverIdx !== null && hoverIdx >= 0 && hoverIdx < geom.allDays.length
      ? hoverIdx
      : geom.allDays.length - 1;
  const activeDay = geom.allDays[activeIdx];

  return (
    <div className="space-y-2.5">
      {/* Hover Readout Strip */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 px-3 py-2 rounded-lg bg-[#090d14] border border-white/8 text-xs font-mono tabular-nums">
        <span className="text-slate-400">
          日期 <strong className="text-white">{activeDay}</strong>
        </span>
        {geom.paths.map((s) => {
          const pt = s.byDay.get(activeDay);
          if (!pt) return null;
          const valText = isEquityMode
            ? `${fmtUsd(pt.v)} (回撤 ${pt.dd.toFixed(1)}%)`
            : `${pt.v >= 0 ? '+' : ''}${pt.v.toFixed(1)}% (回撤 ${pt.dd.toFixed(1)}%)`;
          return (
            <span key={s.name} className="inline-flex items-center gap-1.5">
              <span
                className="w-2 h-2 rounded-sm shrink-0"
                style={{ backgroundColor: s.color }}
                aria-hidden="true"
              />
              <span className="text-slate-300">{s.name.split(' (')[0]}:</span>
              <strong style={{ color: s.color }}>{valText}</strong>
            </span>
          );
        })}
      </div>

      {/* SVG Canvas */}
      <div className="rounded-lg bg-[#090d14] border border-white/8 p-2 select-none">
        <svg
          viewBox={`0 0 ${geom.width} ${geom.height}`}
          className="w-full h-auto overflow-hidden"
          role="img"
          aria-label={ariaLabel}
          onMouseLeave={() => setHoverIdx(null)}
        >
          <defs>
            <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#10b981" stopOpacity="0.24" />
              <stop offset="100%" stopColor="#10b981" stopOpacity="0.01" />
            </linearGradient>
          </defs>

          {geom.yTicks.map((val, i) => {
            const y = geom.sy(val);
            const label = isEquityMode
              ? `$${Math.round(val).toLocaleString('en-US')}`
              : `${val >= 0 ? '+' : ''}${val.toFixed(0)}%`;
            return (
              <g key={i}>
                <line
                  x1={geom.padL}
                  x2={geom.width - geom.padR}
                  y1={y}
                  y2={y}
                  stroke="rgba(255,255,255,0.06)"
                  strokeWidth="1"
                />
                <text
                  x={geom.padL - 8}
                  y={y + 4}
                  textAnchor="end"
                  fill="#94a3b8"
                  fontSize="11"
                  className="font-mono"
                >
                  {label}
                </text>
              </g>
            );
          })}

          {geom.xIndices.map((idx, pos) => (
            <text
              key={idx}
              x={geom.sx(idx)}
              y={geom.height - 6}
              textAnchor={pos === 0 ? 'start' : pos === 2 ? 'end' : 'middle'}
              fill="#64748b"
              fontSize="11"
              className="font-mono"
            >
              {geom.allDays[idx]}
            </text>
          ))}

          {geom.paths.map((s) => (
            <g key={s.name}>
              {s.areaStr && <path d={s.areaStr} fill={`url(#${gradId})`} />}
              <path
                d={s.dStr}
                fill="none"
                stroke={s.color}
                strokeWidth={s.width}
                strokeLinejoin="round"
              />
            </g>
          ))}

          {/* Active Crosshair */}
          <line
            x1={geom.sx(activeIdx)}
            x2={geom.sx(activeIdx)}
            y1={geom.padT}
            y2={geom.padT + geom.ph}
            stroke="rgba(255,255,255,0.28)"
            strokeDasharray="3 3"
            strokeWidth="1"
          />

          {geom.paths.map((s) => {
            const pt = s.byDay.get(activeDay);
            if (!pt) return null;
            return (
              <circle
                key={s.name}
                cx={geom.sx(activeIdx)}
                cy={geom.sy(pt.v)}
                r="4"
                fill={s.color}
                stroke="#090d14"
                strokeWidth="1.5"
              />
            );
          })}

          {/* Hover capture columns */}
          {geom.allDays.map((day, idx) => {
            const cx = geom.sx(idx);
            const left = idx === 0 ? geom.padL : (geom.sx(idx - 1) + cx) / 2;
            const right =
              idx === geom.allDays.length - 1
                ? geom.padL + geom.pw
                : (cx + geom.sx(idx + 1)) / 2;
            return (
              <rect
                key={day}
                x={left}
                y={geom.padT}
                width={Math.max(2, right - left)}
                height={geom.ph}
                fill="transparent"
                onMouseEnter={() => setHoverIdx(idx)}
              />
            );
          })}
        </svg>
      </div>
    </div>
  );
}

export function AlphaStudioView({
  token,
  status,
  activeStep,
  onActiveStepChange,
  onStatusUpdated,
  onAppliedToConsole,
}: AlphaStudioViewProps) {
  const [studio, setStudio] = useState<StudioState | null>(null);
  const [capitalInput, setCapitalInput] = useState<number>(() => {
    const eq = status.account.configured && (status.account.equity ?? 0) >= 100
      ? Math.round(status.account.equity ?? 2000)
      : 2000;
    return eq;
  });
  const [allowXyzInput, setAllowXyzInput] = useState<boolean>(status.followXyz);
  const [trackTopN, setTrackTopN] = useState<number>(40);
  const [customAddr, setCustomAddr] = useState<string>('');
  const [addingCustom, setAddingCustom] = useState<boolean>(false);
  const [checkedAddrs, setCheckedAddrs] = useState<Record<string, boolean>>({});
  const [detailLeader, setDetailLeader] = useState<StudioLeaderAnalysis | null>(null);
  const [resetConfirmOpen, setResetConfirmOpen] = useState<boolean>(false);
  const [actionAlert, setActionAlert] = useState<{ text: string; type: 'error' | 'success' } | null>(
    null
  );
  const [copiedCode, setCopiedCode] = useState<boolean>(false);
  const [applyingConfig, setApplyingConfig] = useState<boolean>(false);

  const fetchStudioState = useCallback(async () => {
    try {
      const res = await fetch('/api/studio/state', {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) return;
      const data = (await res.json()) as StudioState;
      setStudio(data);
    } catch {
      // ignore transient network blip
    }
  }, [token]);

  useEffect(() => {
    void fetchStudioState();
  }, [fetchStudioState]);

  // Poll while step 1 or step 2 is running
  const isRunning = studio?.step1.status === 'running' || studio?.step2.status === 'running';
  useEffect(() => {
    if (!isRunning) return;
    const id = setInterval(() => {
      void fetchStudioState();
    }, 1500);
    return () => clearInterval(id);
  }, [isRunning, fetchStudioState]);

  // Synchronize checkedAddrs when new step2 leaders appear, preserving user toggles
  useEffect(() => {
    if (!studio) return;
    setCheckedAddrs((prev) => {
      const next = { ...prev };
      let changed = false;
      for (const L of studio.step2.leaders) {
        if (!(L.address in next)) {
          next[L.address] = L.checked;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [studio?.step2.leaders]);

  async function postStudio(endpoint: string, body: Record<string, unknown>) {
    setActionAlert(null);
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      });
      const json = (await res.json()) as { ok?: boolean; error?: string; state?: StudioState };
      if (!res.ok || json.ok === false) {
        setActionAlert({ text: json.error || '操作失败，请稍后重试', type: 'error' });
        return null;
      }
      if (json.state) setStudio(json.state);
      else await fetchStudioState();
      return json;
    } catch {
      setActionAlert({ text: '网络请求异常，请检查服务器连接', type: 'error' });
      return null;
    }
  }

  async function handleStartStep1() {
    await postStudio('/api/studio/step1_scan', {
      capital: capitalInput,
      allow_xyz: allowXyzInput,
      track_top_n: trackTopN,
    });
  }

  async function handleLoadPreset() {
    const res = await postStudio('/api/studio/step1_preset', {
      capital: capitalInput,
      allow_xyz: allowXyzInput,
    });
    if (res) {
      setActionAlert({
        text: '已导入 5 位前期精选验证大神，可直接进入第 2 步拉取近 30 天全量操作记录。',
        type: 'success',
      });
    }
  }

  async function handleStartStep2() {
    if (!studio || studio.step1.candidates.length === 0) {
      setActionAlert({ text: '第 1 步暂无候选名单，请先完成全网海选或点击导入精选预设池。', type: 'error' });
      return;
    }
    await postStudio('/api/studio/step2_analyze', {
      capital: capitalInput,
      allow_xyz: allowXyzInput,
    });
  }

  async function handleAddCustomLeader() {
    const clean = customAddr.trim();
    if (!isValidEvmAddress(clean)) {
      setActionAlert({ text: '请输入正确的 42 位 0x 钱包地址！', type: 'error' });
      return;
    }
    setAddingCustom(true);
    try {
      const res = await postStudio('/api/studio/add_custom', {
        address: clean,
        capital: capitalInput,
        allow_xyz: allowXyzInput,
      });
      if (res) {
        setCustomAddr('');
        setCheckedAddrs((prev) => ({ ...prev, [clean]: true }));
        setActionAlert({ text: `已完成 ${clean.slice(0, 10)}... 深度分析并加入候选表。`, type: 'success' });
      }
    } finally {
      setAddingCustom(false);
    }
  }

  async function handleStartStep3() {
    const leaders = studio?.step2.leaders ?? [];
    const selected = leaders
      .filter((L) => checkedAddrs[L.address] ?? L.checked)
      .map((L) => L.address);
    if (selected.length === 0) {
      setActionAlert({ text: '请先在第 2 步至少勾选 1 位大神！', type: 'error' });
      return;
    }
    await postStudio('/api/studio/step3_optimize', {
      selected,
      capital: capitalInput,
      allow_xyz: allowXyzInput,
    });
  }

  async function handleSelectPortfolio(idx: number) {
    const res = await postStudio('/api/studio/select_portfolio', { idx });
    if (res) {
      onActiveStepChange(4);
    }
  }

  async function handleResetAll() {
    setResetConfirmOpen(false);
    const res = await postStudio('/api/studio/reset', {});
    if (res) {
      setCheckedAddrs({});
      setDetailLeader(null);
      onActiveStepChange(1);
      setActionAlert({ text: '已清空选神工作台缓存。', type: 'success' });
    }
  }

  async function handleDownloadCsv(addr: string) {
    setActionAlert(null);
    try {
      const res = await fetch(`/api/studio/csv/${addr}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        setActionAlert({ text: err.error || 'CSV 导出失败', type: 'error' });
        return;
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `trades_30d_${addr.toLowerCase().slice(0, 8)}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch {
      setActionAlert({ text: '导出 CSV 失败，请重试', type: 'error' });
    }
  }

  async function handleApplyPortfolioToConsole() {
    if (!studio || studio.step3.portfolios.length === 0) return;
    const p = studio.step3.portfolios[studio.step3.selected_idx] ?? studio.step3.portfolios[0];
    const leadersByAddr = Object.fromEntries(studio.step2.leaders.map((L) => [L.address, L]));

    const payload: LeaderConfigInput[] = p.addrs.map((addr, idx) => {
      const L = leadersByAddr[addr];
      const style = L?.style ?? '均衡';
      return {
        address: addr,
        name: `${addr.slice(2, 6)}_${style}`,
        weightPct: Number((p.weights[idx] * 100).toFixed(2)),
        initEquity: L?.real_equity && L.real_equity > 0 ? L.real_equity : undefined,
      };
    });

    setApplyingConfig(true);
    setActionAlert(null);
    try {
      const res = await fetch('/api/config/leaders', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ leaders: payload }),
      });
      const json = (await res.json()) as { ok?: boolean; error?: string; status?: ConsoleStatus };
      if (!res.ok || !json.ok) {
        setActionAlert({ text: json.error || '同步应用到跟单引擎失败', type: 'error' });
        return;
      }
      if (json.status) {
        onStatusUpdated(json.status);
      }
      setActionAlert({
        text: `已成功将 [${p.k}核] ${p.desc} 应用到当前跟单控制台！所有实盘/曲线/日志页面已同步更新。`,
        type: 'success',
      });
      if (onAppliedToConsole) {
        onAppliedToConsole();
      }
    } catch {
      setActionAlert({ text: '应用配置失败，请检查网络连接', type: 'error' });
    } finally {
      setApplyingConfig(false);
    }
  }

  const leadersByAddr = useMemo(() => {
    const map: Record<string, StudioLeaderAnalysis> = {};
    for (const L of studio?.step2.leaders ?? []) {
      map[L.address] = L;
    }
    return map;
  }, [studio?.step2.leaders]);

  const corrAddresses = useMemo(() => {
    if (!studio) return [];
    const keys = Object.keys(studio.step3.corr_matrix || {});
    return studio.step2.leaders.filter((L) =>
      keys.some((k) => k.startsWith(`${L.address}|`))
    );
  }, [studio]);

  const selectedPortfolio = useMemo(() => {
    if (!studio || studio.step3.portfolios.length === 0) return null;
    return studio.step3.portfolios[studio.step3.selected_idx] ?? studio.step3.portfolios[0];
  }, [studio]);

  const pythonSnippet = useMemo(() => {
    if (!selectedPortfolio) return '';
    return buildPythonLeadersSnippet(
      selectedPortfolio,
      leadersByAddr,
      studio?.capital ?? capitalInput,
      studio?.allow_xyz ?? allowXyzInput
    );
  }, [selectedPortfolio, leadersByAddr, studio?.capital, studio?.allow_xyz, capitalInput, allowXyzInput]);

  if (!studio) {
    return (
      <div className="space-y-4">
        <div className="h-24 rounded-xl bg-[#101622] border border-white/10 animate-pulse" />
        <div className="h-64 rounded-xl bg-[#101622] border border-white/10 animate-pulse" />
      </div>
    );
  }

  const s1Pct =
    studio.step1.total > 0 ? Math.round((studio.step1.progress / studio.step1.total) * 100) : 0;
  const s2Pct =
    studio.step2.total > 0 ? Math.round((studio.step2.progress / studio.step2.total) * 100) : 0;

  const stepMeta: { id: 1 | 2 | 3 | 4; title: string; sub: string }[] = [
    { id: 1, title: '5赛道全网海选', sub: '12条金标准严选大神' },
    { id: 2, title: '拉取操作记录 & 判定', sub: '全量30天流水 + 可跟性评分' },
    { id: 3, title: '多核组合数学寻优', sub: '相关性矩阵 + 最佳配比' },
    { id: 4, title: '收益曲线 & 一键应用', sub: '独立对比 + 合成净值 + 同步跟单' },
  ];

  return (
    <div className="space-y-6">
      {/* Header & Global Parameters */}
      <section className="bg-[#101622] border border-white/10 rounded-xl p-5 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold text-white">
            Hyperliquid 全自动量化选神与跟单寻优工作台
          </h2>
          <p className="text-xs text-slate-400 mt-1">
            无需单独端口，同台集成全网 5 赛道海选、30 天全量流水可行性体检、多核相关性寻优，并支持一键应用到当前跟单引擎
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3 shrink-0 text-xs">
          <label className="inline-flex items-center gap-2 text-slate-300">
            <span className="whitespace-nowrap">总本金 (U):</span>
            <input
              type="number"
              min={50}
              step={100}
              aria-label="选神寻优总本金"
              value={capitalInput}
              onChange={(e) => setCapitalInput(Math.max(50, Number(e.target.value) || 50))}
              className="w-24 px-2.5 py-1.5 rounded-lg bg-[#090d14] border border-white/15 font-mono tabular-nums text-white focus:outline-none focus:border-blue-500"
            />
          </label>
          <label className="inline-flex items-center gap-2 text-slate-300 cursor-pointer select-none px-2.5 py-1.5 rounded-lg bg-[#090d14] border border-white/10">
            <input
              type="checkbox"
              checked={allowXyzInput}
              onChange={(e) => setAllowXyzInput(e.target.checked)}
              className="accent-blue-500"
            />
            <span className="whitespace-nowrap">允许美股 XYZ</span>
          </label>
          <button
            type="button"
            onClick={() => setResetConfirmOpen(true)}
            className="px-3 py-1.5 rounded-lg bg-red-500/15 hover:bg-red-500/25 border border-red-500/30 text-red-300 font-medium inline-flex items-center gap-1.5 whitespace-nowrap transition-colors"
          >
            <Trash2 className="w-3.5 h-3.5" />
            清空缓存重来
          </button>
        </div>
      </section>

      {/* Inline Feedback Alert */}
      {actionAlert && (
        <div
          role="alert"
          className={`px-4 py-3 rounded-lg border text-xs flex items-center justify-between ${
            actionAlert.type === 'success'
              ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
              : 'bg-red-500/10 border-red-500/30 text-red-300'
          }`}
        >
          <span>{actionAlert.text}</span>
          <button
            type="button"
            onClick={() => setActionAlert(null)}
            className="text-slate-300 hover:text-white ml-4 whitespace-nowrap"
          >
            关闭
          </button>
        </div>
      )}

      {/* 4-Step Stepper */}
      <div
        role="tablist"
        aria-label="选神寻优步骤导航"
        className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3"
      >
        {stepMeta.map((step) => {
          const isActive = activeStep === step.id;
          return (
            <button
              key={step.id}
              type="button"
              role="tab"
              aria-selected={isActive}
              onClick={() => onActiveStepChange(step.id)}
              className={`text-left p-3.5 rounded-xl border transition-colors flex items-center gap-3 ${
                isActive
                  ? 'bg-blue-600/15 border-blue-500 text-white'
                  : 'bg-[#101622] border-white/10 text-slate-300 hover:border-white/20 hover:bg-white/[0.03]'
              }`}
            >
              <span
                className={`w-7 h-7 rounded-full flex items-center justify-center text-xs font-bold font-mono shrink-0 ${
                  isActive ? 'bg-blue-600 text-white' : 'bg-white/10 text-slate-400'
                }`}
              >
                {step.id}
              </span>
              <div className="min-w-0">
                <div className="text-xs font-semibold truncate">{step.title}</div>
                <div className="text-[11px] text-slate-400 truncate mt-0.5">{step.sub}</div>
              </div>
            </button>
          );
        })}
      </div>

      {/* STEP 1 */}
      {activeStep === 1 && (
        <section className="bg-[#101622] border border-white/10 rounded-xl p-5 space-y-5">
          <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
            <div>
              <h3 className="text-sm font-semibold text-white">
                第一步：全网 5 大独立赛道海选 & 12 条金标准审计
              </h3>
              <p className="text-xs text-slate-400 mt-1">
                从 Hyperliquid 全网约 48,000 个钱包中按总利润、综合效率、近期活跃、中小资金黑马、低换手 5 条赛道合并去重并审计
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2.5 shrink-0">
              <label className="inline-flex items-center gap-1.5 text-xs text-slate-300">
                <span>每赛道取前</span>
                <input
                  type="number"
                  min={5}
                  max={200}
                  aria-label="每赛道筛选数量"
                  value={trackTopN}
                  onChange={(e) => setTrackTopN(Math.max(5, Math.min(200, Number(e.target.value) || 40)))}
                  className="w-16 px-2 py-1.5 rounded-lg bg-[#090d14] border border-white/15 font-mono tabular-nums text-white"
                />
                <span>名</span>
              </label>
              <button
                type="button"
                onClick={() => void handleStartStep1()}
                disabled={studio.step1.status === 'running'}
                className="px-3.5 py-2 rounded-lg bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-xs font-semibold text-white inline-flex items-center gap-1.5 whitespace-nowrap transition-colors"
              >
                <Play className="w-3.5 h-3.5" />
                {studio.step1.status === 'running' ? '海选审计中...' : '开始全网海选 (约3~5分钟)'}
              </button>
              <button
                type="button"
                onClick={() => void handleLoadPreset()}
                className="px-3.5 py-2 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/35 text-xs font-semibold text-amber-300 inline-flex items-center gap-1.5 whitespace-nowrap transition-colors"
              >
                <Zap className="w-3.5 h-3.5" />
                导入已验证5位大神 (秒进第2步)
              </button>
            </div>
          </div>

          <div className="space-y-2">
            <div className="h-2.5 bg-[#090d14] border border-white/10 rounded-full overflow-hidden">
              <div
                className="h-full bg-gradient-to-r from-blue-500 to-emerald-500 transition-[width] duration-300"
                style={{ width: `${s1Pct}%` }}
              />
            </div>
            <div className="text-xs text-blue-300 tabular-nums">{studio.step1.msg}</div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5 pt-2 border-t border-white/10">
            <div>
              <h4 className="text-xs font-semibold text-slate-400 mb-2.5">淘汰漏斗统计</h4>
              {Object.keys(studio.step1.drop_stats).length === 0 ? (
                <div className="text-xs text-slate-500">暂无统计数据</div>
              ) : (
                <ul className="space-y-1.5 text-xs">
                  {Object.entries(studio.step1.drop_stats).map(([reason, count]) => (
                    <li
                      key={reason}
                      className="flex items-center justify-between py-1 border-b border-white/5 text-slate-300"
                    >
                      <span>{reason}</span>
                      <span className="font-mono tabular-nums font-semibold text-white">
                        {count}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div>
              <h4 className="text-xs font-semibold text-slate-400 mb-2.5">
                通过海选候选名单（{studio.step1.candidates.length} 人）
              </h4>
              {studio.step1.candidates.length === 0 ? (
                <div className="text-xs text-slate-500">暂无通过候选人</div>
              ) : (
                <div className="max-h-60 overflow-y-auto divide-y divide-white/5 border border-white/8 rounded-lg bg-[#090d14] px-3">
                  {studio.step1.candidates.map((w) => (
                    <div key={w.address} className="py-2 flex flex-col gap-0.5">
                      <span className="text-xs font-mono text-white break-all">{w.address}</span>
                      <span className="text-[11px] text-slate-400">
                        命中赛道: {(w.tracks || []).join(' · ')}
                        {w.real_equity ? ` · 净值 ${fmtUsd(w.real_equity, 0)}` : ''}
                        {w.age_days ? ` · ${w.age_days}天` : ''}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          <div className="flex justify-end pt-2">
            <button
              type="button"
              onClick={() => onActiveStepChange(2)}
              className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-xs font-semibold text-white whitespace-nowrap transition-colors"
            >
              下一步：拉取全量操作记录 & 智能判定 →
            </button>
          </div>
        </section>
      )}

      {/* STEP 2 */}
      {activeStep === 2 && (
        <section className="bg-[#101622] border border-white/10 rounded-xl p-5 space-y-5">
          <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
            <div>
              <h3 className="text-sm font-semibold text-white">
                第二步：获取 30 天全量操作记录 & 跟单可行性自动判定
              </h3>
              <p className="text-xs text-slate-400 mt-1">
                拉取每位大神过去 30 天全量成交并导出 CSV，结合 {fmtUsd(capitalInput, 0)} 本金计算分仓直通率与散户费率磨损，自动给出跟单建议
              </p>
            </div>
            <button
              type="button"
              onClick={() => void handleStartStep2()}
              disabled={studio.step2.status === 'running'}
              className="px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-xs font-semibold text-white inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors"
            >
              <Play className="w-3.5 h-3.5" />
              {studio.step2.status === 'running' ? '正在拉取流水...' : '获取全部操作记录并判定'}
            </button>
          </div>

          {/* Custom Address Append */}
          <div className="flex flex-wrap items-center gap-2.5">
            <input
              type="text"
              value={customAddr}
              onChange={(e) => setCustomAddr(e.target.value)}
              placeholder="可选：手动追加任意 42 位 0x 大神地址一起深度分析..."
              aria-label="追加分析大神钱包地址"
              className="flex-1 min-w-[260px] px-3 py-2 rounded-lg bg-[#090d14] border border-white/15 text-xs font-mono text-white placeholder:text-slate-500 focus:outline-none focus:border-blue-500"
            />
            <button
              type="button"
              onClick={() => void handleAddCustomLeader()}
              disabled={addingCustom}
              className="px-3.5 py-2 rounded-lg bg-white/5 hover:bg-white/10 disabled:opacity-50 border border-white/15 text-xs font-medium text-slate-200 inline-flex items-center gap-1.5 whitespace-nowrap transition-colors"
            >
              <Plus className="w-3.5 h-3.5" />
              {addingCustom ? '正在拉取该地址...' : '追加分析该地址'}
            </button>
          </div>

          <div className="space-y-2">
            <div className="h-2.5 bg-[#090d14] border border-white/10 rounded-full overflow-hidden">
              <div
                className="h-full bg-gradient-to-r from-blue-500 to-emerald-500 transition-[width] duration-300"
                style={{ width: `${s2Pct}%` }}
              />
            </div>
            <div className="text-xs text-blue-300 tabular-nums">{studio.step2.msg}</div>
          </div>

          {/* Leaders Analysis Table */}
          <div className="overflow-x-auto border border-white/10 rounded-lg">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-[#090d14] text-slate-400 border-b border-white/10">
                  <th className="py-2.5 px-3 whitespace-nowrap">参与组合</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">钱包地址 & 风格</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">资历 / 真实净值</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">近30天(笔 / 盈亏)</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">Taker / 中位持仓</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">分仓直通 / 月费率</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">跟单评分与判定</th>
                  <th className="py-2.5 px-3 whitespace-nowrap text-right">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/8">
                {studio.step2.leaders.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="py-8 text-center text-slate-500">
                      暂无深度分析结果，请先点击「获取全部操作记录并判定」或追加自定义地址
                    </td>
                  </tr>
                ) : (
                  studio.step2.leaders.map((L) => {
                    const isChecked = checkedAddrs[L.address] ?? L.checked;
                    const verdictClass = L.verdict.includes('强烈')
                      ? 'text-emerald-400'
                      : L.verdict.includes('可选')
                        ? 'text-amber-300'
                        : 'text-red-400';
                    return (
                      <tr key={L.address} className="hover:bg-white/[0.02] align-top">
                        <td className="py-3 px-3">
                          <input
                            type="checkbox"
                            aria-label={`选择大神 ${L.address}`}
                            checked={isChecked}
                            onChange={(e) =>
                              setCheckedAddrs((prev) => ({
                                ...prev,
                                [L.address]: e.target.checked,
                              }))
                            }
                            className="w-4 h-4 accent-blue-500 cursor-pointer"
                          />
                        </td>
                        <td className="py-3 px-3">
                          <div className="font-mono text-white">
                            {L.address.slice(0, 8)}...{L.address.slice(-6)}
                          </div>
                          <div className="text-[11px] text-slate-400 mt-0.5">
                            {L.style} · 纯加密 {L.crypto_share}%
                          </div>
                        </td>
                        <td className="py-3 px-3 font-mono tabular-nums">
                          <div className="text-slate-300">{L.age_days}天</div>
                          <div className="font-semibold text-white mt-0.5">
                            {fmtUsd(L.real_equity, 0)}
                          </div>
                        </td>
                        <td className="py-3 px-3 font-mono tabular-nums">
                          <div className="text-slate-300">
                            {L.fills_30d_cnt}笔 ({L.waves_30d}波)
                          </div>
                          <div
                            className={`font-semibold mt-0.5 ${
                              L.pnl_30d >= 0 ? 'text-emerald-400' : 'text-red-400'
                            }`}
                          >
                            {fmtSignedUsd(L.pnl_30d, 1)}
                          </div>
                        </td>
                        <td className="py-3 px-3 font-mono tabular-nums">
                          <div className="text-slate-300">Taker {L.taker_pct}%</div>
                          <div className="text-slate-400 mt-0.5">中位 {L.med_hold}h</div>
                        </td>
                        <td className="py-3 px-3 font-mono tabular-nums">
                          <div className="text-slate-300">直通 {L.pass_quarter_pct}%</div>
                          <div className="text-slate-400 mt-0.5">
                            月费 {(L.est_monthly_fee_rate * 100).toFixed(2)}%
                          </div>
                        </td>
                        <td className="py-3 px-3">
                          <div className={`font-semibold ${verdictClass}`}>
                            {L.verdict} ({L.score}分)
                          </div>
                          <div className="mt-1 space-y-0.5">
                            {L.reasons.map((r, idx) => (
                              <div key={idx} className="text-[11px] text-slate-400">
                                {r}
                              </div>
                            ))}
                          </div>
                        </td>
                        <td className="py-3 px-3 text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => setDetailLeader(L)}
                              className="px-2.5 py-1.5 rounded-md bg-white/5 hover:bg-white/10 border border-white/10 text-[11px] font-medium text-slate-200 inline-flex items-center gap-1 whitespace-nowrap"
                            >
                              <FileText className="w-3 h-3" />
                              详细记录
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleDownloadCsv(L.address)}
                              aria-label={`导出 ${L.address} 近30天CSV`}
                              className="px-2 py-1.5 rounded-md bg-white/5 hover:bg-white/10 border border-white/10 text-[11px] text-slate-300 inline-flex items-center gap-1 whitespace-nowrap"
                            >
                              <Download className="w-3 h-3" />
                              CSV
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>

          <div className="flex justify-end">
            <button
              type="button"
              onClick={() => onActiveStepChange(3)}
              className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-xs font-semibold text-white whitespace-nowrap transition-colors"
            >
              下一步：对勾选大神进行排列组合寻优 →
            </button>
          </div>
        </section>
      )}

      {/* STEP 3 */}
      {activeStep === 3 && (
        <section className="bg-[#101622] border border-white/10 rounded-xl p-5 space-y-5">
          <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
            <div>
              <h3 className="text-sm font-semibold text-white">
                第三步：多核排列组合数学寻优（已结合 {fmtUsd(capitalInput, 0)} 本金）
              </h3>
              <p className="text-xs text-slate-400 mt-1">
                计算勾选大神两两月度相关性矩阵，穷举 1~4 核配比（过滤低于 $200 或直通率 &lt; 82% 的无效分仓），扣除散户手续费后选出最优解
              </p>
            </div>
            <button
              type="button"
              onClick={() => void handleStartStep3()}
              className="px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-500 text-xs font-semibold text-white inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors"
            >
              <Play className="w-3.5 h-3.5" />
              计算最佳跟单组合
            </button>
          </div>

          <div className="text-xs text-blue-300 font-mono">{studio.step3.msg}</div>

          {/* Correlation Matrix */}
          <div className="space-y-2.5">
            <h4 className="text-xs font-semibold text-slate-300">
              大神月度收益相关性矩阵（越低或越负越能平滑组合曲线）
            </h4>
            {corrAddresses.length < 2 ? (
              <div className="text-xs text-slate-500">
                需要至少 2 位已完成分析的大神才可生成相关性矩阵
              </div>
            ) : (
              <div className="overflow-x-auto border border-white/10 rounded-lg">
                <table className="w-full text-left border-collapse text-xs font-mono tabular-nums">
                  <thead>
                    <tr className="bg-[#090d14] text-slate-400 border-b border-white/10">
                      <th className="py-2 px-3">地址</th>
                      {corrAddresses.map((L) => (
                        <th key={L.address} className="py-2 px-3">
                          {L.address.slice(0, 6)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/8">
                    {corrAddresses.map((L1) => (
                      <tr key={L1.address}>
                        <td className="py-2 px-3 font-semibold text-white">
                          {L1.address.slice(0, 6)}
                        </td>
                        {corrAddresses.map((L2) => {
                          const v = studio.step3.corr_matrix[`${L1.address}|${L2.address}`] ?? 0;
                          const colorCls =
                            v < 0
                              ? 'text-emerald-400'
                              : v > 0.6
                                ? 'text-amber-300'
                                : 'text-slate-200';
                          return (
                            <td key={L2.address} className={`py-2 px-3 ${colorCls}`}>
                              {v >= 0 ? '+' : ''}
                              {v.toFixed(2)}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* Portfolio Ranking Table */}
          <div className="space-y-2.5">
            <h4 className="text-xs font-semibold text-slate-300">
              寻优排行榜（点击任意方案「看曲线」进入第 4 步对比并应用）
            </h4>
            <div className="overflow-x-auto border border-white/10 rounded-lg">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-[#090d14] text-slate-400 border-b border-white/10">
                    <th className="py-2.5 px-3 whitespace-nowrap">状态</th>
                    <th className="py-2.5 px-3 whitespace-nowrap">核数与配比方案</th>
                    <th className="py-2.5 px-3 whitespace-nowrap">扣费后年化</th>
                    <th className="py-2.5 px-3 whitespace-nowrap">月度胜率</th>
                    <th className="py-2.5 px-3 whitespace-nowrap">最大连撤(月/日)</th>
                    <th className="py-2.5 px-3 whitespace-nowrap">夏普</th>
                    <th className="py-2.5 px-3 whitespace-nowrap">月均费</th>
                    <th className="py-2.5 px-3 whitespace-nowrap">直通率</th>
                    <th className="py-2.5 px-3 whitespace-nowrap text-right">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/8 font-mono tabular-nums">
                  {studio.step3.portfolios.length === 0 ? (
                    <tr>
                      <td colSpan={9} className="py-8 text-center font-sans text-slate-500">
                        暂无有效组合数据，请点击右上角「计算最佳跟单组合」
                      </td>
                    </tr>
                  ) : (
                    studio.step3.portfolios.map((p, idx) => {
                      const active = idx === studio.step3.selected_idx;
                      return (
                        <tr
                          key={p.desc}
                          className={active ? 'bg-blue-600/12' : 'hover:bg-white/[0.02]'}
                        >
                          <td className="py-2.5 px-3 font-sans">
                            {active ? (
                              <span className="text-xs font-semibold text-blue-300">当前选中</span>
                            ) : (
                              <span className="text-xs text-slate-500">#{idx + 1}</span>
                            )}
                          </td>
                          <td className="py-2.5 px-3">
                            <span className="font-sans font-semibold text-white mr-1.5">
                              [{p.k}核]
                            </span>
                            <span className="text-slate-200">{p.desc}</span>
                          </td>
                          <td className="py-2.5 px-3">
                            <div className="text-emerald-400 font-semibold">+{p.ann_ret}%</div>
                            <div className="text-[11px] text-slate-400">
                              期末 {fmtUsd(p.end_equity, 0)}
                            </div>
                          </td>
                          <td className="py-2.5 px-3 text-slate-200">
                            {p.win_months}/{p.common_months} ({p.month_wr_pct}%)
                          </td>
                          <td className="py-2.5 px-3">
                            <div className="text-red-400">
                              月-{p.max_m_dd}% / 日-{p.max_d_dd}%
                            </div>
                            <div className="text-[11px] text-slate-400">最差月 {p.worst_m}%</div>
                          </td>
                          <td className="py-2.5 px-3 font-semibold text-white">{p.sharpe}</td>
                          <td className="py-2.5 px-3 text-slate-300">${p.fee_usd}/月</td>
                          <td className="py-2.5 px-3 text-slate-300">
                            {p.pass_rates.join('% / ')}%
                          </td>
                          <td className="py-2.5 px-3 text-right font-sans">
                            <button
                              type="button"
                              onClick={() => void handleSelectPortfolio(idx)}
                              className="px-3 py-1.5 rounded-md bg-blue-600 hover:bg-blue-500 text-xs font-medium text-white whitespace-nowrap"
                            >
                              看曲线 →
                            </button>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </section>
      )}

      {/* STEP 4 */}
      {activeStep === 4 && (
        <div className="space-y-6">
          {!selectedPortfolio ? (
            <section className="bg-[#101622] border border-white/10 rounded-xl p-8 text-center space-y-3">
              <div className="text-sm text-slate-300">请先完成第 3 步「多核组合数学寻优」</div>
              <button
                type="button"
                onClick={() => onActiveStepChange(3)}
                className="px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-500 text-xs font-semibold text-white"
              >
                前往第 3 步寻优
              </button>
            </section>
          ) : (
            <>
              {/* 4 KPI Strip */}
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                <div className="bg-[#101622] border border-white/10 rounded-xl p-4">
                  <div className="text-xs text-slate-400">
                    模拟期末净值 ({selectedPortfolio.common_months}个月)
                  </div>
                  <div className="text-xl font-bold font-mono tabular-nums text-emerald-400 mt-1">
                    {fmtUsd(selectedPortfolio.end_equity, 1)}
                  </div>
                  <div className="text-[11px] text-slate-400 font-mono tabular-nums mt-0.5">
                    起始本金 {fmtUsd(studio.capital, 0)}
                  </div>
                </div>
                <div className="bg-[#101622] border border-white/10 rounded-xl p-4">
                  <div className="text-xs text-slate-400">扣费后预期年化净回报</div>
                  <div className="text-xl font-bold font-mono tabular-nums text-emerald-400 mt-1">
                    +{selectedPortfolio.ann_ret}%
                  </div>
                  <div className="text-[11px] text-slate-400 font-mono tabular-nums mt-0.5">
                    月度夏普比率 {selectedPortfolio.sharpe}
                  </div>
                </div>
                <div className="bg-[#101622] border border-white/10 rounded-xl p-4">
                  <div className="text-xs text-slate-400">组合真实最大日内回撤</div>
                  <div className="text-xl font-bold font-mono tabular-nums text-red-400 mt-1">
                    -{selectedPortfolio.max_d_dd}%
                  </div>
                  <div className="text-[11px] text-slate-400 font-mono tabular-nums mt-0.5">
                    月度胜率 {selectedPortfolio.win_months}/{selectedPortfolio.common_months} (
                    {selectedPortfolio.month_wr_pct}%)
                  </div>
                </div>
                <div className="bg-[#101622] border border-white/10 rounded-xl p-4">
                  <div className="text-xs text-slate-400">预估月均手续费摩擦</div>
                  <div className="text-xl font-bold font-mono tabular-nums text-white mt-1">
                    ${selectedPortfolio.fee_usd}/月
                  </div>
                  <div className="text-[11px] text-slate-400 font-mono tabular-nums mt-0.5">
                    最差单月 {selectedPortfolio.worst_m}%
                  </div>
                </div>
              </div>

              {/* Synthesized Portfolio Curve */}
              <section className="bg-[#101622] border border-white/10 rounded-xl p-5 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h3 className="text-sm font-semibold text-white">
                      最佳合成组合资金曲线（从 {fmtUsd(studio.capital, 0)} 起步，已扣散户手续费）
                    </h3>
                    <p className="text-xs text-slate-400 mt-0.5 font-mono">
                      [{selectedPortfolio.k}核] {selectedPortfolio.desc}
                    </p>
                  </div>
                </div>
                <StudioLineChart
                  isEquityMode={true}
                  ariaLabel="最佳合成组合资金净值曲线"
                  seriesList={[
                    {
                      name: '组合资金净值 ($)',
                      color: '#10b981',
                      width: 2.5,
                      data: selectedPortfolio.daily_series.map((pt) => ({
                        d: pt.d,
                        v: pt.eq,
                        dd: pt.dd,
                      })),
                    },
                  ]}
                />
              </section>

              {/* Individual Normalized 365d TWR Comparison */}
              <section className="bg-[#101622] border border-white/10 rounded-xl p-5 space-y-4">
                <div>
                  <h3 className="text-sm font-semibold text-white">
                    组合内每位大神近 365 天独立真实收益曲线对比（已消除充提干扰，统一起点对比）
                  </h3>
                  <div className="flex flex-wrap items-center gap-4 mt-2 text-xs text-slate-300 font-mono tabular-nums">
                    {selectedPortfolio.addrs.map((addr, i) => {
                      const L = leadersByAddr[addr];
                      const color = SERIES_COLORS[i % SERIES_COLORS.length];
                      return (
                        <span key={addr} className="inline-flex items-center gap-1.5">
                          <span
                            className="w-3 h-1 rounded-full"
                            style={{ backgroundColor: color }}
                            aria-hidden="true"
                          />
                          <span>
                            {addr.slice(0, 6)}（配 {(selectedPortfolio.weights[i] * 100).toFixed(0)}
                            %{L ? `，独立年回撤 -${L.twr_dd_365}%` : ''}）
                          </span>
                        </span>
                      );
                    })}
                  </div>
                </div>
                <StudioLineChart
                  isEquityMode={false}
                  ariaLabel="组合内每位大神独立收益曲线对比"
                  seriesList={selectedPortfolio.addrs.map((addr, i) => {
                    const L = leadersByAddr[addr];
                    return {
                      name: `${addr.slice(0, 6)} (配${(selectedPortfolio.weights[i] * 100).toFixed(0)}%)`,
                      color: SERIES_COLORS[i % SERIES_COLORS.length],
                      width: 2,
                      data: (L?.daily_curve ?? []).map((pt) => ({
                        d: pt.d,
                        v: Number(((pt.nav - 1) * 100).toFixed(1)),
                        dd: pt.dd,
                      })),
                    };
                  })}
                />
              </section>

              {/* One-Click Apply + Python Export */}
              <section className="bg-[#101622] border border-white/10 rounded-xl p-5 space-y-4">
                <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                  <div>
                    <h3 className="text-sm font-semibold text-white">
                      一键同步配置到当前跟单控制台 / 导出 Python 参数
                    </h3>
                    <p className="text-xs text-slate-400 mt-1">
                      点击右侧「一键应用到当前跟单策略」，将直接把该最佳组合的地址、比例和基线净值写入跟单引擎并刷新所有页面
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2.5 shrink-0">
                    <button
                      type="button"
                      onClick={() => void handleApplyPortfolioToConsole()}
                      disabled={applyingConfig}
                      className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-xs font-semibold text-white inline-flex items-center gap-1.5 whitespace-nowrap transition-colors"
                    >
                      <Rocket className="w-3.5 h-3.5" />
                      {applyingConfig ? '同步应用中...' : '一键应用到当前跟单策略'}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        void navigator.clipboard.writeText(pythonSnippet).then(() => {
                          setCopiedCode(true);
                          setTimeout(() => setCopiedCode(false), 2000);
                        });
                      }}
                      className="px-3.5 py-2 rounded-lg bg-white/5 hover:bg-white/10 border border-white/15 text-xs font-medium text-slate-200 inline-flex items-center gap-1.5 whitespace-nowrap transition-colors"
                    >
                      {copiedCode ? (
                        <Check className="w-3.5 h-3.5 text-emerald-400" />
                      ) : (
                        <Copy className="w-3.5 h-3.5" />
                      )}
                      {copiedCode ? '已复制代码' : '复制 Python 配置'}
                    </button>
                  </div>
                </div>
                <pre className="bg-[#090d14] border border-white/10 rounded-lg p-4 overflow-x-auto text-xs font-mono text-sky-200 leading-relaxed">
                  {pythonSnippet}
                </pre>
              </section>
            </>
          )}
        </div>
      )}

      {/* Leader Detail Modal */}
      {detailLeader && (
        <div
          className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="studio-detail-title"
          onClick={(e) => {
            if (e.target === e.currentTarget) setDetailLeader(null);
          }}
        >
          <div className="w-full max-w-4xl max-h-[88vh] overflow-y-auto bg-[#101622] border border-white/15 rounded-xl p-5 space-y-5">
            <div className="flex items-start justify-between gap-4 border-b border-white/10 pb-3">
              <div className="min-w-0">
                <h3 id="studio-detail-title" className="text-sm font-semibold text-white truncate">
                  操作记录深度档案 · <span className="font-mono">{detailLeader.address}</span>
                </h3>
                <p className="text-xs text-slate-400 mt-1">
                  此刻实时持仓: <span className="text-slate-200">{detailLeader.live_pos}</span>
                </p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => void handleDownloadCsv(detailLeader.address)}
                  className="px-3 py-1.5 rounded-lg bg-blue-600/20 hover:bg-blue-600/30 border border-blue-500/40 text-xs font-medium text-blue-300 inline-flex items-center gap-1.5 whitespace-nowrap"
                >
                  <Download className="w-3.5 h-3.5" />
                  下载完整 30 天 CSV
                </button>
                <button
                  type="button"
                  onClick={() => setDetailLeader(null)}
                  aria-label="关闭详细档案弹窗"
                  className="p-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-slate-300 hover:text-white"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            <div className="space-y-2">
              <h4 className="text-xs font-semibold text-slate-300">最近 30 天分币种战绩</h4>
              <div className="overflow-x-auto border border-white/10 rounded-lg">
                <table className="w-full text-left border-collapse text-xs font-mono tabular-nums">
                  <thead>
                    <tr className="bg-[#090d14] text-slate-400 border-b border-white/10 font-sans">
                      <th className="py-2 px-3">币种</th>
                      <th className="py-2 px-3">成交笔数</th>
                      <th className="py-2 px-3">成交额</th>
                      <th className="py-2 px-3">盈亏</th>
                      <th className="py-2 px-3">胜率</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/8">
                    {detailLeader.coin_breakdown.map((c) => (
                      <tr key={c.coin}>
                        <td className="py-2 px-3 font-semibold text-white">{c.coin}</td>
                        <td className="py-2 px-3 text-slate-300">{c.cnt}笔</td>
                        <td className="py-2 px-3 text-slate-300">{fmtUsd(c.vlm, 0)}</td>
                        <td
                          className={`py-2 px-3 ${c.pnl >= 0 ? 'text-emerald-400' : 'text-red-400'}`}
                        >
                          {fmtSignedUsd(c.pnl, 1)}
                        </td>
                        <td className="py-2 px-3 text-slate-300">{c.wr}%</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="space-y-2">
              <h4 className="text-xs font-semibold text-slate-300">最近 30 笔最新成交流水</h4>
              <div className="overflow-x-auto border border-white/10 rounded-lg">
                <table className="w-full text-left border-collapse text-xs font-mono tabular-nums">
                  <thead>
                    <tr className="bg-[#090d14] text-slate-400 border-b border-white/10 font-sans">
                      <th className="py-2 px-3">时间 (北京)</th>
                      <th className="py-2 px-3">币种</th>
                      <th className="py-2 px-3">方向</th>
                      <th className="py-2 px-3">方式</th>
                      <th className="py-2 px-3">成交额</th>
                      <th className="py-2 px-3">盈亏</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/8">
                    {detailLeader.recent_30_logs.map((row, idx) => (
                      <tr key={`${row.time}-${idx}`}>
                        <td className="py-2 px-3 text-slate-400">{row.time}</td>
                        <td className="py-2 px-3 font-semibold text-white">{row.coin}</td>
                        <td className="py-2 px-3 font-sans text-slate-300">{row.dir}</td>
                        <td className="py-2 px-3 text-slate-300">{row.mk}</td>
                        <td className="py-2 px-3 text-slate-200">{fmtUsd(row.vlm, 1)}</td>
                        <td
                          className={`py-2 px-3 ${
                            row.pnl >= 0 ? 'text-emerald-400' : 'text-red-400'
                          }`}
                        >
                          {fmtSignedUsd(row.pnl, 1)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Custom In-App Reset Confirmation Dialog */}
      {resetConfirmOpen && (
        <div
          className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="studio-reset-title"
        >
          <div className="w-full max-w-md bg-[#101622] border border-red-500/30 rounded-xl p-6 space-y-4">
            <h3 id="studio-reset-title" className="text-base font-semibold text-white">
              确定清空选神工作台缓存？
            </h3>
            <p className="text-xs text-slate-300 leading-relaxed">
              确认后将清空当前海选名单、30天流水分析缓存与多核寻优方案，不会影响您当前已保存的跟单钱包与大神配置。
            </p>
            <div className="flex items-center justify-end gap-3 pt-2">
              <button
                type="button"
                onClick={() => setResetConfirmOpen(false)}
                className="px-4 py-2 rounded-lg bg-white/5 hover:bg-white/10 text-xs font-medium text-slate-200 whitespace-nowrap"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => void handleResetAll()}
                className="px-4 py-2 rounded-lg bg-red-600 hover:bg-red-500 text-xs font-semibold text-white whitespace-nowrap"
              >
                确认清空重来
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

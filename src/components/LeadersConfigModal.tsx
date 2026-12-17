import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Plus, RotateCcw, Scale, Trash2, X } from 'lucide-react';
import { getDefaultLeadersList, isValidEvmAddress } from '../engine/copyLogic';
import type { ConsoleStatus, LeaderConfigInput } from '../types/console';

interface LeadersConfigModalProps {
  open: boolean;
  status: ConsoleStatus;
  token: string;
  onClose: () => void;
  onUpdated: (next: ConsoleStatus) => void;
}

interface DraftLeaderRow {
  id: string;
  name: string;
  address: string;
  weightPct: string;
}

function makeDraftRows(status: ConsoleStatus): DraftLeaderRow[] {
  return status.leaders.map((l, idx) => ({
    id: `${l.address}-${idx}`,
    name: l.name,
    address: l.address,
    weightPct: Number(((l.triWeight ?? l.weight ?? 0) * 100).toFixed(2)).toString(),
  }));
}

export function LeadersConfigModal({
  open,
  status,
  token,
  onClose,
  onUpdated,
}: LeadersConfigModalProps) {
  const [rows, setRows] = useState<DraftLeaderRow[]>(() => makeDraftRows(status));
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setRows(makeDraftRows(status));
    setError('');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const totalWeightPct = useMemo(
    () =>
      rows.reduce((sum, r) => {
        const v = Number(r.weightPct);
        return sum + (Number.isFinite(v) && v > 0 ? v : 0);
      }, 0),
    [rows]
  );

  const removedWithPositions = useMemo(() => {
    const draftAddrs = new Set(rows.map((r) => r.address.trim().toLowerCase()));
    return status.leaders.filter(
      (l) => !draftAddrs.has(l.address.toLowerCase()) && Object.keys(l.virtualPos ?? {}).length > 0
    );
  }, [rows, status.leaders]);

  if (!open) return null;

  function handleAddRow() {
    if (rows.length >= 10) return;
    setRows((prev) => [
      ...prev,
      {
        id: `new-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        name: `大神_${prev.length + 1}`,
        address: '',
        weightPct: '0',
      },
    ]);
  }

  function handleRemoveRow(id: string) {
    if (rows.length <= 1) return;
    setRows((prev) => prev.filter((r) => r.id !== id));
  }

  function handleEqualSplit() {
    const count = rows.length;
    if (count === 0) return;
    const base = Math.floor((10000 / count)) / 100;
    const remainder = Number((100 - base * count).toFixed(2));
    setRows((prev) =>
      prev.map((r, idx) => ({
        ...r,
        weightPct: idx === 0 ? Number((base + remainder).toFixed(2)).toString() : base.toString(),
      }))
    );
  }

  function handleNormalize() {
    const nums = rows.map((r) => {
      const v = Number(r.weightPct);
      return Number.isFinite(v) && v > 0 ? v : 0;
    });
    const sum = nums.reduce((a, b) => a + b, 0);
    if (sum <= 0) {
      handleEqualSplit();
      return;
    }
    let acc = 0;
    setRows((prev) =>
      prev.map((r, idx) => {
        if (idx === prev.length - 1) {
          return { ...r, weightPct: Number(Math.max(0, 100 - acc).toFixed(2)).toString() };
        }
        const pct = Number(((nums[idx] / sum) * 100).toFixed(2));
        acc += pct;
        return { ...r, weightPct: pct.toString() };
      })
    );
  }

  function handleResetDefaults() {
    const defaults = getDefaultLeadersList();
    setRows(
      defaults.map((d, idx) => ({
        id: `default-${idx}-${d.address}`,
        name: d.name,
        address: d.address,
        weightPct: String(d.weightPct),
      }))
    );
    setError('');
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError('');

    if (rows.length === 0) {
      setError('至少需要保留 1 位跟单大神');
      return;
    }

    const seen = new Set<string>();
    const payload: LeaderConfigInput[] = [];

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const name = row.name.trim();
      const addr = row.address.trim();
      const weightPct = Number(row.weightPct);

      if (!name) {
        setError(`第 ${i + 1} 行大神别名不能为空`);
        return;
      }
      if (!isValidEvmAddress(addr)) {
        setError(`第 ${i + 1} 行「${name}」钱包地址格式无效（需 0x 开头 42 位 EVM 地址）`);
        return;
      }
      const lower = addr.toLowerCase();
      if (seen.has(lower)) {
        setError(`钱包地址重复: ${addr}`);
        return;
      }
      seen.add(lower);
      if (!Number.isFinite(weightPct) || weightPct < 0) {
        setError(`第 ${i + 1} 行「${name}」比例必须为非负数字`);
        return;
      }
      payload.push({ address: lower, name, weightPct });
    }

    const sum = payload.reduce((acc, item) => acc + item.weightPct, 0);
    if (sum <= 0) {
      setError('所有大神的跟单比例合计必须大于 0%');
      return;
    }

    setSaving(true);
    try {
      const res = await fetch('/api/config/leaders', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ leaders: payload }),
      });
      const data = (await res.json()) as { status?: ConsoleStatus; error?: string };
      if (!res.ok || !data.status) {
        setError(data.error ?? '保存跟单大神配置失败');
        return;
      }
      onUpdated(data.status);
      onClose();
    } catch {
      setError('网络请求失败，请检查服务器连接');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="leaders-config-modal-title"
    >
      <div className="w-full max-w-3xl bg-[#101622] border border-white/10 rounded-xl p-6 max-h-[90vh] overflow-y-auto">
        <div className="flex items-start justify-between gap-4 pb-4 border-b border-white/10">
          <div>
            <h2 id="leaders-config-modal-title" className="text-base font-semibold text-white">
              手工配置跟单大神、别名与资金比例
            </h2>
            <p className="text-xs text-slate-400 mt-1">
              保存后将同步更新「总览控制台」「大神实时仓位」「全历史收益与合成曲线」「30天操作日志」以及实时跟单引擎配比（支持 1~10 位地址；非 100% 时后台自动归一化）。
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭大神配置弹窗"
            className="p-2 rounded-lg text-slate-400 hover:text-white hover:bg-white/5 shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4 mt-5">
          {/* Quick toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={handleAddRow}
                disabled={rows.length >= 10}
                className="px-3 py-1.5 rounded-lg bg-blue-600/20 hover:bg-blue-600/30 disabled:opacity-40 border border-blue-500/30 text-blue-300 font-medium inline-flex items-center gap-1.5"
              >
                <Plus className="w-3.5 h-3.5" />
                添加大神 ({rows.length}/10)
              </button>
              <button
                type="button"
                onClick={handleEqualSplit}
                className="px-3 py-1.5 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-slate-200 inline-flex items-center gap-1.5"
              >
                <Scale className="w-3.5 h-3.5" />
                等权均分
              </button>
              <button
                type="button"
                onClick={handleNormalize}
                className="px-3 py-1.5 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-slate-200"
              >
                归一化至 100%
              </button>
              <button
                type="button"
                onClick={handleResetDefaults}
                className="px-3 py-1.5 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-slate-400 hover:text-slate-200 inline-flex items-center gap-1.5"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                恢复默认4核
              </button>
            </div>

            <div className="font-mono tabular-nums">
              <span className="text-slate-400">当前合计：</span>
              <span
                className={
                  Math.abs(totalWeightPct - 100) < 0.05
                    ? 'text-emerald-400 font-semibold'
                    : totalWeightPct > 0
                      ? 'text-amber-300 font-semibold'
                      : 'text-red-400 font-semibold'
                }
              >
                {totalWeightPct.toFixed(1)}%
              </span>
            </div>
          </div>

          {/* Leader rows */}
          <div className="space-y-2.5">
            <div className="hidden sm:grid sm:grid-cols-[150px_1fr_110px_42px] gap-2 px-2 text-[11px] text-slate-400 font-medium">
              <span>自定义别名</span>
              <span>Hyperliquid 钱包地址 (0x...)</span>
              <span>占总资金比例 (%)</span>
              <span className="text-center">删除</span>
            </div>

            {rows.map((row, idx) => (
              <div
                key={row.id}
                className="grid grid-cols-1 sm:grid-cols-[150px_1fr_110px_42px] gap-2 items-center p-2.5 sm:p-2 rounded-lg bg-[#090d14] border border-white/10"
              >
                <input
                  type="text"
                  aria-label={`第 ${idx + 1} 位大神别名`}
                  maxLength={40}
                  value={row.name}
                  onChange={(e) => {
                    const val = e.target.value;
                    setRows((prev) =>
                      prev.map((r) => (r.id === row.id ? { ...r, name: val } : r))
                    );
                  }}
                  placeholder={`别名 ${idx + 1}`}
                  className="w-full px-2.5 py-2 rounded-md bg-[#101622] border border-white/15 text-xs text-white placeholder:text-slate-500 focus:outline-none focus:border-blue-500"
                />

                <input
                  type="text"
                  aria-label={`第 ${idx + 1} 位大神钱包地址`}
                  value={row.address}
                  onChange={(e) => {
                    const val = e.target.value;
                    setRows((prev) =>
                      prev.map((r) => (r.id === row.id ? { ...r, address: val } : r))
                    );
                  }}
                  placeholder="0x 开头 42 位 Hyperliquid 钱包地址"
                  className="w-full px-2.5 py-2 rounded-md bg-[#101622] border border-white/15 text-xs font-mono text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-blue-500"
                />

                <div className="relative">
                  <input
                    type="number"
                    min={0}
                    max={1000}
                    step="0.5"
                    aria-label={`第 ${idx + 1} 位大神跟单比例`}
                    value={row.weightPct}
                    onChange={(e) => {
                      const val = e.target.value;
                      setRows((prev) =>
                        prev.map((r) => (r.id === row.id ? { ...r, weightPct: val } : r))
                      );
                    }}
                    className="w-full pl-2.5 pr-6 py-2 rounded-md bg-[#101622] border border-white/15 text-xs font-mono tabular-nums text-white focus:outline-none focus:border-blue-500"
                  />
                  <span className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[11px] text-slate-400 pointer-events-none">
                    %
                  </span>
                </div>

                <button
                  type="button"
                  onClick={() => handleRemoveRow(row.id)}
                  disabled={rows.length <= 1}
                  aria-label={`删除第 ${idx + 1} 位大神`}
                  className="h-8 w-full sm:w-9 flex items-center justify-center rounded-md border border-white/10 text-slate-400 hover:text-red-400 hover:border-red-500/30 hover:bg-red-500/10 disabled:opacity-30 disabled:pointer-events-none"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            ))}
          </div>

          {removedWithPositions.length > 0 && (
            <div className="px-3.5 py-2.5 rounded-lg bg-amber-500/10 border border-amber-500/30 text-xs text-amber-200 leading-relaxed">
              注意：以下已移除的大神名下仍有模拟/实盘虚拟持仓（
              {removedWithPositions.map((l) => l.name).join('、')}
              ）。保存后引擎会自动将其置为「仅平不开收尾模式」，保留其平仓监听直至完全清空，不再为其新开仓。
            </div>
          )}

          {error && (
            <p role="alert" className="text-xs text-red-400">
              {error}
            </p>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3 pt-3 border-t border-white/10">
            <span className="text-[11px] text-slate-400">
              新加入地址的首日分母基准将由后台从 Hyperliquid 实时净值自动校准。
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 rounded-lg bg-white/5 hover:bg-white/10 text-xs font-medium text-slate-200 whitespace-nowrap"
              >
                取消
              </button>
              <button
                type="submit"
                disabled={saving}
                className="px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-xs font-semibold text-white whitespace-nowrap"
              >
                {saving ? '保存并同步全站数据...' : '保存并同步全站视图'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}

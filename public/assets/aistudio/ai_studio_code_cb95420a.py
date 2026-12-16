#!/usr/bin/env python3
# -*- coding: utf-8 -*-
import csv
import itertools
import json
import math
import os
import sys
import threading
import time
import urllib.error
import urllib.request
import webbrowser
from collections import defaultdict, deque
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

# ================= 基础服务配置 =================
STUDIO_HOST = "0.0.0.0"
STUDIO_PORT = 3005
DATA_DIR = "studio_reports"
CACHE_FILE = os.path.join(DATA_DIR, "studio_cache.json")

TZ8 = timezone(timedelta(hours=8))
LEADERBOARD_URL = "https://stats-data.hyperliquid.xyz/Mainnet/leaderboard"
INFO_URL = "https://api.hyperliquid.xyz/info"

SPOT_HEDGE_TOKENS = {"UBTC", "UETH", "USOL", "HYPE", "UZEC", "UXRP"}
STABLECOINS = {"USDC", "USDH", "USDT0"}
RETAIL_CRYPTO_TAKER = 0.00045
RETAIL_XYZ_TAKER = 0.00070

PRESET_5 = [
    "0x2312171890250347dbf1b082bdf7950504909e92",
    "0x7f1e97d8eb3ddb8659cb59d611becc438f89b7a2",
    "0xd46979f07f5d1e86ae2dcc5e6e0f3af5fe270471",
    "0xd70c9e61ba506a8cf1c25b54d14b25abdc048fd4",
    "0xf04ac903c91a028c9a6de6dcb86875920f02206c"
]
# =================================================


class RateLimiter:
    def __init__(self, max_weight_per_min=900):
        self.max_weight = max_weight_per_min
        self.history = deque()
        self.lock = threading.Lock()

    def acquire(self, weight=20):
        while True:
            with self.lock:
                now = time.time()
                while self.history and now - self.history[0][0] > 60.0:
                    self.history.popleft()
                used = sum(w for _, w in self.history)
                if used + weight <= self.max_weight:
                    self.history.append((now, weight))
                    return
                wait_s = 60.0 - (now - self.history[0][0]) + 0.1
            time.sleep(max(wait_s, 0.2))


limiter = RateLimiter()
job_lock = threading.RLock()

studio_state = {
    "capital": 2000.0,
    "allow_xyz": True,
    "step1": {"status": "idle", "progress": 0, "total": 0, "msg": "等待开始", "drop_stats": {}, "tracks_info": {}, "candidates": []},
    "step2": {"status": "idle", "progress": 0, "total": 0, "msg": "请先完成第1步", "leaders": []},
    "step3": {"status": "idle", "msg": "请先完成第2步", "corr_matrix": {}, "portfolios": [], "selected_idx": 0}
}


def save_cache():
    os.makedirs(DATA_DIR, exist_ok=True)
    with job_lock:
        tmp = CACHE_FILE + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(studio_state, f, ensure_ascii=False)
        os.replace(tmp, CACHE_FILE)


def load_cache():
    if os.path.exists(CACHE_FILE):
        try:
            with open(CACHE_FILE, "r", encoding="utf-8") as f:
                data = json.load(f)
            if isinstance(data, dict) and "step1" in data:
                with job_lock:
                    for k in ["capital", "allow_xyz", "step1", "step2", "step3"]:
                        if k in data:
                            studio_state[k] = data[k]
                    # 防止上次在running状态被强退卡死
                    for sk in ["step1", "step2", "step3"]:
                        if studio_state[sk].get("status") == "running":
                            studio_state[sk]["status"] = "idle"
                            studio_state[sk]["msg"] = "上次未完成，已重置"
        except Exception:
            pass


def get_json(url):
    req = urllib.request.Request(url, headers={"User-Agent": "HL-AlphaStudio/1.0"})
    with urllib.request.urlopen(req, timeout=120) as resp:
        return json.loads(resp.read().decode("utf-8"))


def post_info(payload, weight=20, retries=5):
    data = json.dumps(payload).encode("utf-8")
    for i in range(retries):
        limiter.acquire(weight)
        try:
            req = urllib.request.Request(
                INFO_URL, data=data,
                headers={"Content-Type": "application/json", "User-Agent": "HL-AlphaStudio/1.0"}
            )
            with urllib.request.urlopen(req, timeout=30) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            if e.code == 429:
                time.sleep(4 * (i + 1))
                continue
            return None
        except Exception:
            time.sleep(1.5 * (i + 1))
    return None


def build_daily_twr_and_monthly(port_dict, fallback_av):
    """构建无充提污染的 365 天日线净值指数(TWR) & 2年自然月统计"""
    all_d = port_dict.get("allTime", {})
    pnl_hist = all_d.get("pnlHistory", [])
    av_hist = all_d.get("accountValueHistory", [])
    if len(pnl_hist) < 5:
        return None

    first_ts = int(pnl_hist[0][0])
    now_ts = int(pnl_hist[-1][0])
    age_days = (now_ts - first_ts) / 86400000.0
    av_map = {int(ts): float(v) for ts, v in av_hist}
    live_eq = float(av_hist[-1][1]) if av_hist else fallback_av

    # 1. 按天聚合 -> 构建近365天无充提污染日线 TWR 曲线
    daily_pnl_end = {}
    daily_av_end = {}
    for ts, p_str in pnl_hist:
        ts_i = int(ts)
        day_str = datetime.fromtimestamp(ts_i / 1000, tz=TZ8).strftime("%Y-%m-%d")
        daily_pnl_end[day_str] = float(p_str)
        if ts_i in av_map and av_map[ts_i] > 0:
            daily_av_end[day_str] = av_map[ts_i]

    cutoff_day = datetime.fromtimestamp((now_ts - 365 * 86400000) / 1000, tz=TZ8).strftime("%Y-%m-%d")
    sorted_days = sorted(daily_pnl_end.keys())

    nav = 1.0
    peak_nav = 1.0
    max_twr_dd = 0.0
    prev_p = None
    prev_av = None
    daily_curve = []  # [{"d": "YYYY-MM-DD", "nav": 1.25, "ret": 0.02, "dd": -3.1, "pnl": 1234.0}]

    for day in sorted_days:
        p = daily_pnl_end[day]
        av = daily_av_end.get(day, live_eq)
        if prev_p is None:
            prev_p, prev_av = p, av
            if day >= cutoff_day:
                daily_curve.append({"d": day, "nav": 1.0, "ret": 0.0, "dd": 0.0, "pnl": round(p, 1)})
            continue

        dp = p - prev_p
        op_av = max(prev_av, av - dp, 10000.0)
        d_ret = max(min(dp / op_av, 1.0), -0.60)
        prev_p, prev_av = p, av

        if day >= cutoff_day:
            nav *= max(1.0 + d_ret, 0.05)
            peak_nav = max(peak_nav, nav)
            dd = ((nav - peak_nav) / peak_nav) * 100.0
            max_twr_dd = min(max_twr_dd, dd)
            daily_curve.append({
                "d": day,
                "nav": round(nav, 4),
                "ret": round(d_ret, 6),
                "dd": round(dd, 2),
                "pnl": round(p, 1)
            })

    # 2. 按自然月分组
    m_end, m_avs = {}, defaultdict(list)
    for ts, p_str in pnl_hist:
        ts_i = int(ts)
        ym = datetime.fromtimestamp(ts_i / 1000, tz=TZ8).strftime("%Y-%m")
        m_end[ym] = float(p_str)
        if ts_i in av_map and av_map[ts_i] > 0:
            m_avs[ym].append(av_map[ts_i])

    prev_mp = 0.0
    monthly_usd, monthly_pct, active_months = {}, {}, []
    for ym in sorted(m_end.keys()):
        mp = m_end[ym] - prev_mp
        prev_mp = m_end[ym]
        avg_av = max(sum(m_avs[ym]) / len(m_avs[ym]), 10000.0) if m_avs[ym] else max(live_eq, 10000.0)
        if abs(mp) > 1.0:
            active_months.append((ym, mp))
        monthly_usd[ym] = round(mp, 1)
        monthly_pct[ym] = round(max(min(mp / avg_av, 2.0), -0.85), 5)

    recent_12 = active_months[-12:]
    win_m = sum(1 for _, v in recent_12 if v > 0)

    cutoff_365_ms = now_ts - 365 * 86400000
    pnl_365 = [(int(ts), float(v)) for ts, v in pnl_hist if int(ts) >= cutoff_365_ms]
    pnl_gain_365 = (pnl_365[-1][1] - pnl_365[0][1]) if len(pnl_365) >= 2 else 0.0

    # 原始账面最大回撤(基于pnl峰值)
    peak_p = pnl_365[0][1] if pnl_365 else 0.0
    peak_av = max(av_map.get(pnl_365[0][0], live_eq) if pnl_365 else live_eq, live_eq, 1.0)
    raw_dd_365 = 0.0
    for ts, p in pnl_365:
        cur_av = av_map.get(ts, live_eq)
        if p > peak_p:
            peak_p = p
            peak_av = max(cur_av, live_eq, 1.0)
        drop = peak_p - p
        if drop > 0:
            raw_dd_365 = max(raw_dd_365, (drop / max(peak_av, cur_av, 1.0)) * 100.0)

    return {
        "age_days": round(age_days),
        "live_eq": round(live_eq, 1),
        "pnl_365": round(pnl_gain_365),
        "dd_365": round(raw_dd_365, 2),
        "twr_dd_365": round(abs(max_twr_dd), 2),
        "twr_roi_365": round((nav - 1.0) * 100.0, 1),
        "win_months": win_m,
        "total_months": len(recent_12),
        "monthly_usd": monthly_usd,
        "monthly_pct": monthly_pct,
        "daily_curve": daily_curve,
        "pnl_pts": [(int(ts), float(v)) for ts, v in pnl_hist],
        "av_map": av_map,
        "first_ts": first_ts
    }


def check_rescue_deposits(addr, ledger, pnl_pts, av_map, first_ts):
    dep_total, wdr_total, liq_cnt = 0.0, 0.0, 0
    inflows = []
    for ev in ledger:
        d = ev.get("delta", {})
        tp = d.get("type", "")
        t_ms = int(ev.get("time", 0))
        if tp == "liquidation": liq_cnt += 1
        elif tp == "deposit":
            amt = float(d.get("usdc", 0)); dep_total += amt
            if amt >= 1000: inflows.append((t_ms, amt))
        elif tp == "withdraw":
            wdr_total += float(d.get("usdc", 0))
        elif tp in {"send", "internalTransfer"} and d.get("token", "USDC") in STABLECOINS:
            src, dst = d.get("user", "").lower(), d.get("destination", "").lower()
            amt = float(d.get("usdc", d.get("amount", 0)))
            if dst == addr.lower() and src != addr.lower() and amt >= 1000:
                inflows.append((t_ms, amt))

    if liq_cnt > 0:
        return False, f"历史存在{liq_cnt}次强平", round(dep_total), round(wdr_total)

    def get_pnl_before(t_target):
        pts = [pt for pt in pnl_pts if pt[0] <= t_target]
        return pts[-1] if pts else (pnl_pts[0] if pnl_pts else (0, 0.0))

    for t_ms, _ in inflows:
        if t_ms <= first_ts + 7 * 86400000:
            continue
        net_24h = 0.0
        for ev in ledger:
            if abs(int(ev.get("time", 0)) - t_ms) <= 43200000:
                d = ev.get("delta", {})
                tp = d.get("type", "")
                if tp == "deposit": net_24h += float(d.get("usdc", 0))
                elif tp == "withdraw": net_24h -= float(d.get("usdc", 0))
                elif tp in {"send", "internalTransfer"} and d.get("token", "USDC") in STABLECOINS:
                    src, dst = d.get("user", "").lower(), d.get("destination", "").lower()
                    a = float(d.get("usdc", d.get("amount", 0)))
                    if dst == addr.lower() and src != addr.lower(): net_24h += a
                    elif src == addr.lower() and dst != addr.lower(): net_24h -= a
        ts_now, p_now = get_pnl_before(t_ms)
        _, p_7d = get_pnl_before(t_ms - 7 * 86400000)
        av_before = av_map.get(ts_now, 0.0)
        if av_before >= 5000 and net_24h >= 0.15 * av_before and (p_now - p_7d) < -0.15 * av_before:
            return False, "疑似浮亏>15%时紧急充钱补仓", round(dep_total), round(wdr_total)

    return True, "零救命补仓", round(dep_total), round(wdr_total)


def fetch_full_30d_fills(addr):
    now_ms = int(time.time() * 1000)
    start_ms = now_ms - (30 * 86400 * 1000)
    all_fills, seen = [], set()
    cur_start = start_ms
    while True:
        res = post_info({"type": "userFillsByTime", "user": addr, "startTime": cur_start, "endTime": now_ms, "aggregateByTime": False}, weight=40)
        if not res or not isinstance(res, list): break
        new_items = [f for f in res if str(f.get("tid", "")) not in seen]
        if not new_items: break
        for f in new_items:
            seen.add(str(f.get("tid", ""))); all_fills.append(f)
        if len(res) < 2000: break
        last_ts = int(res[-1].get("time", 0))
        cur_start = last_ts if last_ts > cur_start else cur_start + 1
    all_fills.sort(key=lambda x: (int(x.get("time", 0)), int(x.get("tid", 0) or 0)))
    return all_fills


def run_step1_worker(track_top_n, capital, allow_xyz):
    try:
        with job_lock:
            studio_state["capital"] = capital
            studio_state["allow_xyz"] = allow_xyz
            studio_state["step1"] = {"status": "running", "progress": 0, "total": 1, "msg": "正在下载 Hyperliquid 全网 4.8万地址榜单...", "drop_stats": {}, "tracks_info": {}, "candidates": []}

        rows = get_json(LEADERBOARD_URL).get("leaderboardRows", [])
        stage1 = []
        for r in rows:
            av = float(r.get("accountValue", 0))
            if av < 50000.0 or av > 2000000.0: continue
            wp = dict(r.get("windowPerformances", []))
            try:
                w_pnl = float(wp.get("week", {}).get("pnl", 0))
                m_pnl = float(wp["month"]["pnl"])
                m_roi = float(wp["month"]["roi"])
                m_vlm = float(wp["month"]["vlm"])
                all_pnl = float(wp["allTime"]["pnl"])
                all_roi = float(wp["allTime"]["roi"])
            except (KeyError, ValueError, TypeError):
                continue
            if all_pnl < 30000 or all_roi < 0.35 or m_pnl < -0.08 * av: continue
            turnover = m_vlm / av
            if turnover < 0.5 or turnover > 60.0: continue
            stage1.append({
                "address": r["ethAddress"], "av": av, "w_pnl": w_pnl, "m_pnl": m_pnl,
                "m_roi": m_roi, "all_pnl": all_pnl, "all_roi": all_roi, "turnover": turnover
            })

        tracks = {
            "A_总利润榜": sorted(stage1, key=lambda x: x["all_pnl"], reverse=True)[:track_top_n],
            "B_综合效率榜": sorted(stage1, key=lambda x: min(x["all_roi"], 15.0) * math.log10(max(x["all_pnl"], 10)), reverse=True)[:track_top_n],
            "C_近期双正活跃榜": sorted([x for x in stage1 if x["w_pnl"] > 0 and x["m_pnl"] > 0 and 0.03 <= x["m_roi"] <= 1.2], key=lambda x: x["m_roi"] * math.log10(max(x["m_pnl"], 10)), reverse=True)[:track_top_n],
            "D_中小资金黑马榜": sorted([x for x in stage1 if 50000 <= x["av"] <= 300000], key=lambda x: min(x["all_roi"], 15.0) * math.log10(max(x["all_pnl"], 10)), reverse=True)[:track_top_n],
            "E_低换手波段榜": sorted([x for x in stage1 if 0.5 <= x["turnover"] <= 15.0], key=lambda x: x["all_pnl"] / max(x["av"], 1.0), reverse=True)[:track_top_n],
        }
        tracks_info = {k: len(v) for k, v in tracks.items()}
        merged = {}
        for t_name, items in tracks.items():
            for r_i, item in enumerate(items, 1):
                addr = item["address"]
                if addr not in merged:
                    merged[addr] = dict(item); merged[addr]["tracks"] = []
                merged[addr]["tracks"].append(f"{t_name}#{r_i}")

        pool = sorted(merged.values(), key=lambda x: (len(x["tracks"]), x["all_pnl"]), reverse=True)
        drop_stats = defaultdict(int)
        winners = []

        with job_lock:
            studio_state["step1"]["total"] = len(pool)
            studio_state["step1"]["tracks_info"] = tracks_info
            studio_state["step1"]["msg"] = f"初筛合并去重共 {len(pool)} 位候选人，开始逐个 12 条金标准审计..."

        for idx, c in enumerate(pool, 1):
            addr = c["address"]
            with job_lock:
                studio_state["step1"]["progress"] = idx
                studio_state["step1"]["msg"] = f"正在审计 [{idx}/{len(pool)}] {addr[:10]}... (已通过 {len(winners)} 位)"

            port = post_info({"type": "portfolio", "user": addr}, weight=20)
            if not port: drop_stats["API超时"] += 1; continue
            p_info = build_daily_twr_and_monthly(dict(port), c["av"])
            if not p_info or p_info["age_days"] < 180 or p_info["total_months"] < 5 or (p_info["win_months"] / p_info["total_months"]) < 0.65 or p_info["dd_365"] > 35.0 or p_info["pnl_365"] <= 0:
                drop_stats["1.运行<180天/月胜率<65%/年回撤>35%"] += 1; continue

            spot = post_info({"type": "spotClearinghouseState", "user": addr}, weight=20)
            st = post_info({"type": "clearinghouseState", "user": addr}, weight=20)
            abs_res = post_info({"type": "userAbstraction", "user": addr}, weight=20)
            if not spot or not st: continue

            has_hedge = any(b["coin"] in SPOT_HEDGE_TOKENS and ((b["coin"] == "UBTC" and float(b["total"]) > 0.05) or (b["coin"] == "UETH" and float(b["total"]) > 0.5) or (b["coin"] not in {"UBTC", "UETH"} and float(b["total"]) > 50)) for b in spot.get("balances", []))
            if has_hedge: drop_stats["2.持有加密现货套利"] += 1; continue

            spot_stables = sum(float(b["total"]) for b in spot.get("balances", []) if b["coin"] in STABLECOINS)
            perp_av = float(st.get("marginSummary", {}).get("accountValue", 0))
            abs_mode = abs_res if isinstance(abs_res, str) else (abs_res.get("abstraction", "unifiedAccount") if isinstance(abs_res, dict) else "unifiedAccount")
            usable_cash = max(perp_av, spot_stables) if abs_mode in {"unifiedAccount", "portfolioMargin"} else (perp_av + spot_stables)
            if usable_cash < 40000 or (usable_cash / max(c["av"], 1.0)) < 0.70:
                drop_stats["3.实仓现金占比<70%"] += 1; continue

            positions = st.get("assetPositions", [])
            total_ntl = sum(abs(float(p["position"]["positionValue"])) for p in positions)
            total_upnl = sum(float(p["position"]["unrealizedPnl"]) for p in positions)
            eff_lev = total_ntl / usable_cash
            if eff_lev > 8.0 or total_upnl < -0.15 * usable_cash:
                drop_stats["4.杠杆>8x或正扛巨额浮亏"] += 1; continue

            ledger = post_info({"type": "userNonFundingLedgerUpdates", "user": addr, "startTime": 0}, weight=20)
            if ledger is None: continue
            ok_l, reason_l, dep_tot, wdr_tot = check_rescue_deposits(addr, ledger, p_info["pnl_pts"], p_info["av_map"], p_info["first_ts"])
            if not ok_l: drop_stats[f"5.{reason_l}"] += 1; continue

            fills = post_info({"type": "userFills", "user": addr}, weight=60)
            if not fills or len(fills) < 30: drop_stats["6.近期成交过少"] += 1; continue

            # 快速微观校验
            fills_asc = sorted(fills, key=lambda x: int(x.get("time", 0)))
            span_days = max((fills_asc[-1]["time"] - fills_asc[0]["time"]) / 86400000.0, 0.1)
            tot_v, cry_v, taker_c, maker_c, w_c, l_c, w_u, l_u, waves = 0.0, 0.0, 0, 0, 0, 0, 0.0, 0.0, 0
            last_w, open_ts, holds = {}, {}, []
            for f in fills_asc:
                cn, px, sz = f.get("coin", ""), float(f.get("px", 0)), float(f.get("sz", 0))
                v = px * sz; tot_v += v; t_ms = int(f.get("time", 0)); d = f.get("dir", "")
                if ":" not in cn and "@" not in cn and "/" not in cn: cry_v += v
                if f.get("crossed") is True: taker_c += 1
                elif f.get("crossed") is False: maker_c += 1
                if ("Open" in d or ">" in d) and t_ms - last_w.get(cn, 0) > 180000:
                    waves += 1; last_w[cn] = t_ms
                cp = float(f.get("closedPnl", 0))
                if cp > 0: w_c += 1; w_u += cp
                elif cp < 0: l_c += 1; l_u += abs(cp)
                sp = float(f.get("startPosition", 0)); sg = sz if f.get("side") == "B" else -sz
                if abs(sp) < 1e-8 and abs(sp + sg) >= 1e-8: open_ts[cn] = t_ms
                elif abs(sp) >= 1e-8 and (abs(sp + sg) < 1e-8 or sp * (sp + sg) < 0) and cn in open_ts:
                    holds.append((t_ms - open_ts.pop(cn)) / 3600000.0)
                    if sp * (sp + sg) < 0: open_ts[cn] = t_ms

            cry_pct = cry_v / max(tot_v, 1.0) * 100.0
            if not allow_xyz and cry_pct < 80.0: drop_stats["6.纯加密<80%(美股已关)"] += 1; continue
            taker_pct = taker_c / max(taker_c + maker_c, 1) * 100.0
            if taker_pct < 60.0: drop_stats["6.Maker挂单过多(Taker<60%)"] += 1; continue
            if len(holds) < 5: drop_stats["6.完整回合<5"] += 1; continue
            med_h = sorted(holds)[len(holds) // 2]
            if med_h < 6.0 or med_h > 72.0: drop_stats["6.持仓中位不在6~72h"] += 1; continue
            if waves / span_days > 5.0: drop_stats["6.日均波次>5波"] += 1; continue
            if w_c + l_c < 15: drop_stats["6.已平仓<15"] += 1; continue
            wr = w_c / (w_c + l_c) * 100.0
            pf = (w_u / l_u) if l_u > 0 else 99.0
            if wr < 45.0 or wr > 88.0 or pf < 1.35 or pf > 15.0:
                drop_stats["6.胜率/盈亏比不健康"] += 1; continue

            winners.append({
                "address": addr,
                "tracks": c["tracks"],
                "real_equity": max(p_info["live_eq"], usable_cash),
                "age_days": p_info["age_days"],
                "pnl_365": p_info["pnl_365"],
                "dd_365": p_info["dd_365"],
                "win_months": f"{p_info['win_months']}/{p_info['total_months']}",
                "dep_usd": dep_tot,
                "wdr_usd": wdr_tot,
                "eff_lev": round(eff_lev, 2)
            })
            with job_lock:
                studio_state["step1"]["candidates"] = list(winners)
                studio_state["step1"]["drop_stats"] = dict(drop_stats)

        with job_lock:
            studio_state["step1"]["status"] = "done"
            studio_state["step1"]["drop_stats"] = dict(drop_stats)
            studio_state["step1"]["candidates"] = winners
            studio_state["step1"]["msg"] = f"海选完成！全网 {len(rows):,} 地址中共有 {len(winners)} 位完全通过 12 条金标准"
        save_cache()
    except Exception as e:
        with job_lock:
            studio_state["step1"]["status"] = "error"
            studio_state["step1"]["msg"] = f"海选出错: {e}"


def load_preset_step1(capital, allow_xyz):
    with job_lock:
        studio_state["capital"] = capital
        studio_state["allow_xyz"] = allow_xyz
        studio_state["step1"] = {
            "status": "done", "progress": len(PRESET_5), "total": len(PRESET_5),
            "msg": f"已快速导入 {len(PRESET_5)} 位前期精选验证大神，请直接进入第 2 步拉取全部操作记录！",
            "drop_stats": {"快速导入预设池": len(PRESET_5)},
            "tracks_info": {"已验证精选池": len(PRESET_5)},
            "candidates": [{"address": a, "tracks": ["精选预设池"]} for a in PRESET_5]
        }
    save_cache()


def analyze_single_leader_deep(addr, capital, allow_xyz, tracks=None):
    """拉取单个大神全部操作记录，给出详尽画像与【是否建议跟单】自动判定"""
    os.makedirs(DATA_DIR, exist_ok=True)
    port = dict(post_info({"type": "portfolio", "user": addr}, weight=20) or {})
    st_main = post_info({"type": "clearinghouseState", "user": addr}, weight=20) or {}
    st_xyz = post_info({"type": "clearinghouseState", "user": addr, "dex": "xyz"}, weight=20) or {}
    spot = post_info({"type": "spotClearinghouseState", "user": addr}, weight=20) or {}
    ledger = post_info({"type": "userNonFundingLedgerUpdates", "user": addr, "startTime": 0}, weight=20) or []
    fills_30d = fetch_full_30d_fills(addr)

    p_info = build_daily_twr_and_monthly(port, 50000.0)
    if not p_info:
        return None

    live_eq = p_info["live_eq"]
    ok_l, rescue_msg, dep_tot, wdr_tot = check_rescue_deposits(addr, ledger, p_info["pnl_pts"], p_info["av_map"], p_info["first_ts"])

    # 现货套利检测
    hedge_tokens = [b["coin"] for b in spot.get("balances", []) if b["coin"] in SPOT_HEDGE_TOKENS and ((b["coin"] == "UBTC" and float(b["total"]) > 0.05) or (b["coin"] == "UETH" and float(b["total"]) > 0.5) or (b["coin"] not in {"UBTC", "UETH"} and float(b["total"]) > 50))]

    # 实时持仓与有效杠杆
    live_pos, total_ntl = [], 0.0
    for lbl, st in [("主", st_main), ("XYZ", st_xyz)]:
        for ap in st.get("assetPositions", []):
            p = ap.get("position", {})
            szi = float(p.get("szi", 0))
            if abs(szi) > 1e-8:
                ntl = abs(float(p.get("positionValue", 0)))
                total_ntl += ntl
                live_pos.append(f"[{lbl}]{p['coin']}({'多' if szi>0 else '空'} ${ntl:,.0f}, 浮盈${float(p.get('unrealizedPnl',0)):+,.0f})")
    eff_lev = total_ntl / max(live_eq, 1.0)

    # 导出 30天全量 CSV
    csv_path = os.path.join(DATA_DIR, f"trades_30d_{addr[:8]}.csv")
    with open(csv_path, "w", newline="", encoding="utf-8-sig") as f:
        w = csv.writer(f)
        w.writerow(["时间(北京)", "币种", "方向", "价格", "数量", "名义额(USD)", "平仓盈亏", "手续费", "Taker/Maker", "Tid"])
        for x in fills_30d:
            px, sz = float(x.get("px", 0)), float(x.get("sz", 0))
            w.writerow([
                datetime.fromtimestamp(int(x["time"])/1000, tz=TZ8).strftime("%Y-%m-%d %H:%M:%S"),
                x.get("coin", ""), x.get("dir", ""), px, sz, round(px*sz, 2),
                float(x.get("closedPnl", 0)), float(x.get("fee", 0)),
                "Taker" if x.get("crossed") is True else "Maker", x.get("tid", "")
            ])

    # 统计 30 天全量操作记录特征
    vlm_all, pnl_all, vlm_cry, pnl_cry, fee_est_30d = 0.0, 0.0, 0.0, 0.0, 0.0
    taker_c, maker_c, wins_c, loss_c, w_usd, l_usd, long_c, short_c = 0, 0, 0, 0, 0.0, 0.0, 0, 0
    coin_stats = defaultdict(lambda: {"cnt": 0, "vlm": 0.0, "pnl": 0.0, "wins": 0, "losses": 0})
    batches_all, batches_cry, waves_set = defaultdict(float), defaultdict(float), set()
    open_ts, holds, recent_30_logs = {}, [], []

    for x in fills_30d:
        c = x.get("coin", "")
        if "@" in c or "/" in c: continue
        px, sz = float(x.get("px", 0)), float(x.get("sz", 0))
        v = px * sz
        cp = float(x.get("closedPnl", 0))
        d = x.get("dir", "")
        t_ms = int(x["time"])
        is_xyz = (":" in c)

        vlm_all += v; pnl_all += cp
        fee_est_30d += v * (RETAIL_XYZ_TAKER if is_xyz else RETAIL_CRYPTO_TAKER)
        batches_all[(c, x.get("side"), int(t_ms // 3000))] += v
        if not is_xyz:
            vlm_cry += v; pnl_cry += cp
            batches_cry[(c, x.get("side"), int(t_ms // 3000))] += v
        if "Open" in d or ">" in d:
            waves_set.add((c, int(t_ms // 180000)))
        if x.get("crossed") is True: taker_c += 1
        else: maker_c += 1
        if "Long" in d: long_c += 1
        elif "Short" in d: short_c += 1
        if cp > 0: wins_c += 1; w_usd += cp
        elif cp < 0: loss_c += 1; l_usd += abs(cp)

        cs = coin_stats[c]
        cs["cnt"] += 1; cs["vlm"] += v; cs["pnl"] += cp
        if cp > 0: cs["wins"] += 1
        elif cp < 0: cs["losses"] += 1

        sp = float(x.get("startPosition", 0)); sg = sz if x.get("side") == "B" else -sz
        if abs(sp) < 1e-8 and abs(sp + sg) >= 1e-8: open_ts[c] = t_ms
        elif abs(sp) >= 1e-8 and (abs(sp + sg) < 1e-8 or sp * (sp + sg) < 0) and c in open_ts:
            holds.append((t_ms - open_ts.pop(c)) / 3600000.0)
            if sp * (sp + sg) < 0: open_ts[c] = t_ms

    for x in fills_30d[-30:][::-1]:
        px, sz = float(x.get("px", 0)), float(x.get("sz", 0))
        recent_30_logs.append({
            "time": datetime.fromtimestamp(int(x["time"])/1000, tz=TZ8).strftime("%m-%d %H:%M:%S"),
            "coin": x.get("coin", ""), "dir": x.get("dir", ""),
            "vlm": round(px * sz, 1), "px": px,
            "pnl": round(float(x.get("closedPnl", 0)), 1),
            "mk": "Taker" if x.get("crossed") is True else "Maker"
        })

    taker_pct = round(taker_c / max(taker_c + maker_c, 1) * 100, 1)
    med_hold = round(sorted(holds)[len(holds) // 2], 1) if holds else 0.0
    wr_30d = round(wins_c / max(wins_c + loss_c, 1) * 100, 1)
    pf_30d = round((w_usd / l_usd) if l_usd > 0 else 99.0, 2)
    crypto_share = round(vlm_cry / max(vlm_all, 1) * 100, 1)
    style = "偏多" if long_c > short_c * 2 else ("偏空" if short_c > long_c * 2 else "多空均衡")

    # 模拟 1/4 本金(例如 $2000 里配 $500) 下的 3秒聚合直通率
    test_alloc = max(capital * 0.25, 250.0)
    r_test = test_alloc / max(live_eq, 1.0)
    target_batches = batches_all if allow_xyz else batches_cry
    target_vlm = vlm_all if allow_xyz else vlm_cry
    pass_quarter_pct = round(sum(v for v in target_batches.values() if v * r_test >= 10.5) / max(target_vlm, 1.0) * 100.0, 1)

    est_monthly_fee_rate = (fee_est_30d if allow_xyz else vlm_cry * RETAIL_CRYPTO_TAKER) / max(live_eq, 1.0)
    last_trade_days = (time.time() * 1000 - int(fills_30d[-1]["time"])) / 86400000.0 if fills_30d else 99.0

    # --- 自动跟单可行性评分与判定引擎 ---
    score = 50
    reasons = []
    if p_info["age_days"] >= 365: score += 15; reasons.append(f"✅ 资历深厚({p_info['age_days']}天)")
    elif p_info["age_days"] >= 180: score += 8; reasons.append(f"✅ 存续超半年({p_info['age_days']}天)")
    else: score -= 20; reasons.append(f"❌ 资历太浅({p_info['age_days']}天)")

    if ok_l: score += 10; reasons.append("✅ 零强平且零浮亏救火补仓")
    else: score -= 40; reasons.append(f"❌ {rescue_msg}")

    if hedge_tokens: score -= 45; reasons.append(f"❌ 疑似持有现货套利({','.join(hedge_tokens)})")
    if taker_pct >= 75: score += 10; reasons.append(f"✅ 高Taker({taker_pct}%)无挂单返利差")
    elif taker_pct < 55: score -= 15; reasons.append(f"⚠️ Maker过多(Taker仅{taker_pct}%)")

    if pass_quarter_pct >= 90: score += 10; reasons.append(f"✅ 分仓直通率极高({pass_quarter_pct}%)")
    elif pass_quarter_pct < 80: score -= 15; reasons.append(f"⚠️ 分仓直通率偏低({pass_quarter_pct}%)")

    if est_monthly_fee_rate <= 0.015: score += 10; reasons.append(f"✅ 极低换手费率({est_monthly_fee_rate*100:.2f}%/月)")
    elif est_monthly_fee_rate > 0.04: score -= 10; reasons.append(f"⚠️ 高换手费磨损({est_monthly_fee_rate*100:.2f}%/月)")

    if p_info["dd_365"] <= 20: score += 5
    elif p_info["dd_365"] > 35: score -= 15; reasons.append(f"⚠️ 年回撤偏大({p_info['dd_365']}%)")

    if not allow_xyz and crypto_share < 70:
        score -= 25; reasons.append(f"⚠️ 主做美股(纯加密仅{crypto_share}%)，未开XYZ将漏单")
    elif allow_xyz and crypto_share < 50:
        reasons.append(f"ℹ️ 含美股XYZ({100-crypto_share:.0f}%)，注意跳空与权重控制")

    if last_trade_days > 25:
        score -= 10; reasons.append(f"⚠️ 近{last_trade_days:.0f}天未交易")

    score = max(0, min(100, score))
    if score >= 80 and ok_l and not hedge_tokens:
        verdict = "✅ 强烈建议跟单"
        checked = True
    elif score >= 60 and ok_l and not hedge_tokens:
        verdict = "🟡 可选作组合/卫星仓"
        checked = True
    else:
        verdict = "❌ 不建议跟单"
        checked = False

    coin_breakdown = [
        {"coin": c, "cnt": s["cnt"], "vlm": round(s["vlm"]), "pnl": round(s["pnl"], 1), "wr": round(s["wins"]/max(s["wins"]+s["losses"], 1)*100, 1)}
        for c, s in sorted(coin_stats.items(), key=lambda item: item[1]["vlm"], reverse=True)[:8]
    ]

    return {
        "address": addr,
        "tracks": tracks or ["手动/预设"],
        "real_equity": live_eq,
        "age_days": p_info["age_days"],
        "pnl_365": p_info["pnl_365"],
        "dd_365": p_info["dd_365"],
        "twr_dd_365": p_info["twr_dd_365"],
        "twr_roi_365": p_info["twr_roi_365"],
        "win_months": f"{p_info['win_months']}/{p_info['total_months']}",
        "dep_usd": dep_tot, "wdr_usd": wdr_tot,
        "eff_lev": round(eff_lev, 2),
        "fills_30d_cnt": len(fills_30d),
        "waves_30d": len(waves_set),
        "vlm_30d": round(vlm_all if allow_xyz else vlm_cry),
        "pnl_30d": round(pnl_all if allow_xyz else pnl_cry, 1),
        "crypto_share": crypto_share,
        "taker_pct": taker_pct,
        "med_hold": med_h,
        "wr_30d": wr_30d,
        "pf_30d": pf_30d,
        "style": style,
        "pass_quarter_pct": pass_quarter_pct,
        "est_monthly_fee_rate": est_monthly_fee_rate,
        "live_pos": " | ".join(live_pos) if live_pos else "当前空仓观望",
        "score": score,
        "verdict": verdict,
        "checked": checked,
        "reasons": reasons,
        "csv_path": csv_path,
        "monthly_usd": p_info["monthly_usd"],
        "monthly_pct": p_info["monthly_pct"],
        "daily_curve": p_info["daily_curve"],
        "batches": {f"{k[0]}|{k[1]}|{k[2]}": v for k, v in target_batches.items()},
        "target_vlm": target_vlm,
        "coin_breakdown": coin_breakdown,
        "recent_30_logs": recent_30_logs
    }


def run_step2_worker(capital, allow_xyz):
    try:
        with job_lock:
            cands = list(studio_state["step1"].get("candidates", []))
            studio_state["capital"] = capital
            studio_state["allow_xyz"] = allow_xyz
            studio_state["step2"] = {"status": "running", "progress": 0, "total": len(cands), "msg": "正在拉取每位大神近30天全量操作记录并做可行性判定...", "leaders": []}

        analyzed = []
        for idx, c in enumerate(cands, 1):
            addr = c["address"]
            with job_lock:
                studio_state["step2"]["progress"] = idx
                studio_state["step2"]["msg"] = f"正在深挖 [{idx}/{len(cands)}] {addr[:10]}... 的全量操作流水"
            res = analyze_single_leader_deep(addr, capital, allow_xyz, c.get("tracks"))
            if res:
                analyzed.append(res)

        analyzed.sort(key=lambda x: x["score"], reverse=True)
        with job_lock:
            studio_state["step2"]["status"] = "done"
            studio_state["step2"]["leaders"] = analyzed
            studio_state["step2"]["msg"] = f"全量流水分析完成！共深度体检 {len(analyzed)} 位大神，已给出自动跟单判定"
        save_cache()
    except Exception as e:
        with job_lock:
            studio_state["step2"]["status"] = "error"
            studio_state["step2"]["msg"] = f"第2步分析出错: {e}"


def pearson_corr(xs, ys):
    n = len(xs)
    if n < 3: return 0.0
    mx, my = sum(xs)/n, sum(ys)/n
    num = sum((x-mx)*(y-my) for x, y in zip(xs, ys))
    dx = math.sqrt(sum((x-mx)**2 for x in xs))
    dy = math.sqrt(sum((y-my)**2 for y in ys))
    return (num / (dx * dy)) if (dx > 0 and dy > 0) else 0.0


def run_step3_optimization(selected_addrs, capital, allow_xyz):
    with job_lock:
        studio_state["capital"] = capital
        studio_state["allow_xyz"] = allow_xyz
        all_leaders = {L["address"]: L for L in studio_state["step2"].get("leaders", [])}

    pool = [all_leaders[a] for a in selected_addrs if a in all_leaders]
    if not pool:
        with job_lock:
            studio_state["step3"] = {"status": "error", "msg": "请至少勾选 1 位大神！", "corr_matrix": {}, "portfolios": [], "selected_idx": 0}
        return

    # 1. 相关性矩阵
    corr_matrix = {}
    for i in range(len(pool)):
        for j in range(i, len(pool)):
            a, b = pool[i], pool[j]
            common = sorted(set(a["monthly_pct"].keys()) & set(b["monthly_pct"].keys()))
            val = 1.0 if i == j else (pearson_corr([a["monthly_pct"][m] for m in common], [b["monthly_pct"][m] for m in common]) if len(common) >= 4 else 0.0)
            corr_matrix[f"{a['address']}|{b['address']}"] = round(val, 2)
            corr_matrix[f"{b['address']}|{a['address']}"] = round(val, 2)

    # 2. 穷举 1~4 核排列组合寻优 (考虑 MY_CAPITAL = 2000U 门槛与手续费)
    portfolios = []
    max_k = min(4, len(pool))
    for k in range(1, max_k + 1):
        for subset in itertools.combinations(pool, k):
            common_yms = sorted(set.intersection(*(set(L["monthly_pct"].keys()) for L in subset)))
            common_days = sorted(set.intersection(*(set(pt["d"] for pt in L["daily_curve"]) for L in subset)))
            if len(common_yms) < 4 or len(common_days) < 30:
                continue

            if k == 1:
                weight_tuples = [(1.0,)]
            elif k == 2:
                weight_tuples = [(round(w1/100, 2), round(1.0 - w1/100, 2)) for w1 in range(25, 80, 5)]
            elif k == 3:
                weight_tuples = [(round(w1/100, 2), round(w2/100, 2), round((100-w1-w2)/100, 2))
                                 for w1 in range(20, 65, 5) for w2 in range(20, 100-w1-15, 5) if 100-w1-w2 >= 20]
            else:
                weight_tuples = [(round(w1/100, 2), round(w2/100, 2), round(w3/100, 2), round((100-w1-w2-w3)/100, 2))
                                 for w1 in range(20, 45, 5) for w2 in range(20, 100-w1-35, 5)
                                 for w3 in range(20, 100-w1-w2-15, 5) if 100-w1-w2-w3 >= 20]

            day_maps = [{pt["d"]: pt["ret"] for pt in L["daily_curve"]} for L in subset]

            for ws in weight_tuples:
                valid, prs = True, []
                for L, w in zip(subset, ws):
                    alloc = capital * w
                    if k > 1 and alloc < 200.0:
                        valid = False; break
                    r_alloc = alloc / max(L["real_equity"], 1.0)
                    pr = sum(v for v in L["batches"].values() if v * r_alloc >= 10.5) / max(L["target_vlm"], 1.0) * 100.0
                    if pr < 82.0:
                        valid = False; break
                    prs.append(round(pr, 1))
                if not valid:
                    continue

                # 月度指标
                m_rets, eq_m, pk_m, max_m_dd = [], 1.0, 1.0, 0.0
                for ym in common_yms:
                    r = sum(w * (L["monthly_pct"][ym] - L["est_monthly_fee_rate"]) for L, w in zip(subset, ws))
                    m_rets.append(r)
                    eq_m *= max(1.0 + r, 0.05)
                    pk_m = max(pk_m, eq_m)
                    max_m_dd = max(max_m_dd, (pk_m - eq_m) / pk_m * 100.0)

                win_m = sum(1 for r in m_rets if r > 0)
                m_wr = win_m / len(m_rets)
                mean_r = sum(m_rets) / len(m_rets)
                std_r = math.sqrt(sum((r - mean_r)**2 for r in m_rets) / len(m_rets)) or 0.01
                sharpe = mean_r / std_r
                ann_ret = ((eq_m ** (12.0 / len(m_rets))) - 1.0) * 100.0
                fee_usd = sum(capital * w * L["est_monthly_fee_rate"] for L, w in zip(subset, ws))

                # 合成逐日真实模拟资金曲线 (从 MY_CAPITAL 起滚，扣除日均手续费)
                sim_eq = capital
                pk_d = capital
                max_daily_dd = 0.0
                daily_series = []
                for day in common_days:
                    d_r = sum(w * (dm[day] - (L["est_monthly_fee_rate"] / 30.0)) for L, w, dm in zip(subset, ws, day_maps))
                    sim_eq *= max(1.0 + d_r, 0.05)
                    pk_d = max(pk_d, sim_eq)
                    dd_d = ((sim_eq - pk_d) / pk_d) * 100.0
                    max_daily_dd = min(max_daily_dd, dd_d)
                    daily_series.append({"d": day, "eq": round(sim_eq, 2), "dd": round(dd_d, 2)})

                score = (sharpe * 2.0) + (m_wr * 3.0) - (max_m_dd / 30.0) + (0.20 * (k - 1))
                desc = " + ".join(f"{L['address'][:6]}({w*100:.0f}%)" for L, w in zip(subset, ws))
                portfolios.append({
                    "k": k, "desc": desc,
                    "addrs": [L["address"] for L in subset],
                    "weights": list(ws), "pass_rates": prs,
                    "common_months": len(common_yms), "win_months": win_m,
                    "month_wr_pct": round(m_wr * 100, 1),
                    "ann_ret": round(ann_ret, 1),
                    "max_m_dd": round(max_m_dd, 1),
                    "max_d_dd": round(abs(max_daily_dd), 1),
                    "worst_m": round(min(m_rets) * 100, 1),
                    "end_equity": round(sim_eq, 1),
                    "sharpe": round(sharpe, 2),
                    "fee_usd": round(fee_usd, 2),
                    "score": round(score, 3),
                    "daily_series": daily_series
                })

    portfolios.sort(key=lambda x: x["score"], reverse=True)
    # 去重保留 Top 8 综合最高 + Top 4 最高收益
    top_smooth = portfolios[:6]
    top_ret = sorted([p for p in portfolios if p["max_m_dd"] <= 28.0], key=lambda x: x["ann_ret"], reverse=True)[:4]
    merged_ports = []
    seen_desc = set()
    for p in top_smooth + top_ret:
        if p["desc"] not in seen_desc:
            seen_desc.add(p["desc"])
            merged_ports.append(p)

    with job_lock:
        studio_state["step3"] = {
            "status": "done",
            "msg": f"寻优完成！共评估 {len(portfolios)} 组有效方案，已为您选出最佳组合" if portfolios else "没有找到同时满足82%直通率的组合，请调大本金或减少组合人数",
            "corr_matrix": corr_matrix,
            "portfolios": merged_ports,
            "selected_idx": 0
        }
    save_cache()


# ================= 前端单页交互式四步工作台 (纯SVG图表，无外网依赖) =================
HTML_STUDIO = r"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Hyperliquid 全自动量化选神与跟单工作台</title>
<style>
  :root { --bg:#0a0e17; --card:#121826; --card2:#182032; --border:#232f46; --text:#e2e8f0; --muted:#8b9bb4; --green:#10b981; --red:#ef4444; --amber:#f59e0b; --blue:#3b82f6; --purple:#8b5cf6; }
  * { box-sizing:border-box; margin:0; padding:0; }
  body { background:var(--bg); color:var(--text); font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; padding:20px; line-height:1.5; }
  .wrap { max-width:1360px; margin:0 auto; }
  .header { display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:12px; margin-bottom:18px; padding-bottom:14px; border-bottom:1px solid var(--border); }
  .title { font-size:21px; font-weight:700; display:flex; align-items:center; gap:10px; }
  .stepper { display:grid; grid-template-columns:repeat(4,1fr); gap:10px; margin-bottom:20px; }
  .step-tab { background:var(--card); border:1px solid var(--border); border-radius:10px; padding:12px 14px; cursor:pointer; transition:0.15s; display:flex; align-items:center; gap:10px; }
  .step-tab.active { border-color:var(--blue); background:rgba(59,130,246,0.12); }
  .step-num { width:28px; height:28px; border-radius:50%; background:#1e293b; color:var(--muted); display:flex; align-items:center; justify-content:center; font-weight:700; font-size:13px; flex-shrink:0; }
  .step-tab.active .step-num { background:var(--blue); color:#fff; }
  .step-title { font-size:14px; font-weight:600; }
  .step-sub { font-size:11px; color:var(--muted); }
  .panel { display:none; }
  .panel.active { display:block; }
  .card { background:var(--card); border:1px solid var(--border); border-radius:12px; padding:18px; margin-bottom:16px; }
  .row { display:flex; flex-wrap:wrap; gap:12px; align-items:center; }
  input[type="number"], input[type="text"] { background:#0a0e17; border:1px solid var(--border); color:#fff; padding:8px 12px; border-radius:8px; font-size:13px; }
  button { cursor:pointer; border:none; border-radius:8px; padding:9px 16px; font-size:13px; font-weight:600; transition:0.15s; }
  button:disabled { opacity:0.5; cursor:not-allowed; }
  .btn-blue { background:var(--blue); color:#fff; }
  .btn-green { background:var(--green); color:#fff; }
  .btn-amber { background:rgba(245,158,11,0.2); color:var(--amber); border:1px solid rgba(245,158,11,0.4); }
  .btn-gray { background:#1e293b; color:var(--text); border:1px solid var(--border); }
  .btn-red { background:rgba(239,68,68,0.2); color:var(--red); border:1px solid rgba(239,68,68,0.4); }
  .badge { font-size:12px; padding:2px 8px; border-radius:6px; font-weight:600; display:inline-block; }
  .bg-green { background:rgba(16,185,129,0.18); color:var(--green); }
  .bg-amber { background:rgba(245,158,11,0.18); color:var(--amber); }
  .bg-red { background:rgba(239,68,68,0.18); color:var(--red); }
  .bg-blue { background:rgba(59,130,246,0.18); color:#60a5fa; }
  .prog-bar { height:10px; background:#0a0e17; border-radius:999px; overflow:hidden; margin:12px 0; border:1px solid var(--border); }
  .prog-fill { height:100%; background:linear-gradient(90deg,var(--blue),var(--green)); width:0%; transition:0.3s; }
  table { width:100%; border-collapse:collapse; font-size:13px; }
  th, td { text-align:left; padding:10px 8px; border-bottom:1px solid var(--border); }
  th { color:var(--muted); font-weight:500; font-size:12px; }
  .mono { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; }
  .pos { color:var(--green); } .neg { color:var(--red); }
  .grid-2 { display:grid; grid-template-columns:repeat(auto-fit,minmax(420px,1fr)); gap:16px; }
  .grid-4 { display:grid; grid-template-columns:repeat(auto-fit,minmax(210px,1fr)); gap:12px; margin-bottom:16px; }
  .svg-wrap { position:relative; background:#080b11; border:1px solid var(--border); border-radius:10px; padding:14px; }
  .tooltip { position:absolute; background:rgba(15,23,42,0.95); border:1px solid var(--blue); border-radius:8px; padding:8px 12px; font-size:12px; pointer-events:none; display:none; z-index:20; white-space:nowrap; box-shadow:0 4px 12px rgba(0,0,0,0.5); }
  .modal { position:fixed; inset:0; background:rgba(5,8,14,0.85); display:none; align-items:center; justify-content:center; z-index:99; padding:20px; }
  .modal-card { background:var(--card); border:1px solid var(--border); border-radius:12px; max-width:950px; width:100%; max-height:88vh; overflow-y:auto; padding:22px; }
  pre { background:#080b11; border:1px solid var(--border); border-radius:8px; padding:14px; overflow-x:auto; font-size:12px; color:#a5f3fc; }
</style>
</head>
<body>
<div class="wrap">
  <div class="header">
    <div class="title">⚡ Hyperliquid 全自动量化选神与跟单工作台 <span class="badge bg-blue">单文件全闭环版</span></div>
    <div class="row">
      <label style="font-size:13px;color:var(--muted);">总本金(U): <input type="number" id="capInput" value="2000" style="width:100px;"></label>
      <label style="font-size:13px;cursor:pointer;"><input type="checkbox" id="xyzCheck" checked> 允许美股XYZ</label>
      <button class="btn-red" onclick="resetAll()">🗑️ 清空缓存重来</button>
    </div>
  </div>

  <!-- 4步导航 -->
  <div class="stepper">
    <div class="step-tab active" onclick="goStep(1)">
      <div class="step-num">1</div>
      <div><div class="step-title">5赛道全网海选</div><div class="step-sub">12条金标准严选大神</div></div>
    </div>
    <div class="step-tab" onclick="goStep(2)">
      <div class="step-num">2</div>
      <div><div class="step-title">拉取操作记录 & 判定</div><div class="step-sub">全量30天流水+可跟性评分</div></div>
    </div>
    <div class="step-tab" onclick="goStep(3)">
      <div class="step-num">3</div>
      <div><div class="step-title">2000U 多核组合寻优</div><div class="step-sub">相关性矩阵+最佳配比</div></div>
    </div>
    <div class="step-tab" onclick="goStep(4)">
      <div class="step-num">4</div>
      <div><div class="step-title">收益曲线 & 配置导出</div><div class="step-sub">独立曲线+合成净值+代码</div></div>
    </div>
  </div>

  <!-- STEP 1 -->
  <div id="panel-1" class="panel active">
    <div class="card">
      <div class="row" style="justify-content:space-between;margin-bottom:12px;">
        <div>
          <h3>第一步：全网 5 大独立赛道海选 & 12 条金标准审计</h3>
          <p style="font-size:13px;color:var(--muted);">从约 48,000 个钱包中按总利润、综合效率、近期活跃、中小资金黑马、低换手 5 条赛道合并去重审计。</p>
        </div>
        <div class="row">
          <label style="font-size:13px;">每赛道取前 <input type="number" id="trackN" value="40" style="width:70px;"> 名</label>
          <button class="btn-blue" id="btnStep1" onclick="startStep1()">▶ 开始全网海选 (约3~5分钟)</button>
          <button class="btn-amber" onclick="loadPreset()">⚡ 导入已验证5位大神 (秒进第2步)</button>
        </div>
      </div>
      <div class="prog-bar"><div class="prog-fill" id="s1Prog"></div></div>
      <div id="s1Msg" style="font-size:13px;color:var(--blue);margin-bottom:12px;">等待操作...</div>
      <div class="grid-2">
        <div>
          <h4 style="font-size:13px;color:var(--muted);margin-bottom:8px;">淘汰漏斗统计</h4>
          <div id="s1Drops" style="font-size:13px;">暂无数据</div>
        </div>
        <div>
          <h4 style="font-size:13px;color:var(--muted);margin-bottom:8px;">通过海选候选名单 (<span id="s1WinCnt">0</span>人)</h4>
          <div id="s1Winners" style="font-size:13px;max-height:240px;overflow-y:auto;">暂无数据</div>
        </div>
      </div>
      <div style="margin-top:16px;text-align:right;">
        <button class="btn-green" onclick="goStep(2)">下一步：拉取全量操作记录 & 智能判定 →</button>
      </div>
    </div>
  </div>

  <!-- STEP 2 -->
  <div id="panel-2" class="panel">
    <div class="card">
      <div class="row" style="justify-content:space-between;margin-bottom:12px;">
        <div>
          <h3>第二步：获取所有操作记录 & 跟单可行性自动判定</h3>
          <p style="font-size:13px;color:var(--muted);">拉取过去30天全量成交并导出CSV，按你输入的本金计算直通率与散户费率磨损，自动给出【是否建议跟单】结论。</p>
        </div>
        <div class="row">
          <button class="btn-blue" id="btnStep2" onclick="startStep2()">▶ 获取全部操作记录并判定</button>
        </div>
      </div>
      <div class="row" style="margin-bottom:12px;">
        <input type="text" id="customAddrInput" placeholder="可选：手动追加任意 0x 大神地址一起分析..." style="flex:1;min-width:280px;">
        <button class="btn-gray" onclick="addCustomLeader()">➕ 追加分析该地址</button>
      </div>
      <div class="prog-bar"><div class="prog-fill" id="s2Prog"></div></div>
      <div id="s2Msg" style="font-size:13px;color:var(--blue);margin-bottom:12px;">请点击上方按钮拉取全量操作记录...</div>
      <div style="overflow-x:auto;">
        <table>
          <thead>
            <tr><th>参与组合</th><th>钱包地址</th><th>资历/净值</th><th>近30天(笔/盈亏)</th><th>Taker / 中位持仓</th><th>分仓直通/月费率</th><th>跟单评分与判定</th><th>操作</th></tr>
          </thead>
          <tbody id="s2Body"><tr><td colspan="8" style="color:var(--muted);">暂无分析结果</td></tr></tbody>
        </table>
      </div>
      <div style="margin-top:16px;text-align:right;">
        <button class="btn-green" onclick="goStep(3)">下一步：对勾选大神进行 2,000 U 排列组合寻优 →</button>
      </div>
    </div>
  </div>

  <!-- STEP 3 -->
  <div id="panel-3" class="panel">
    <div class="card">
      <div class="row" style="justify-content:space-between;margin-bottom:14px;">
        <div>
          <h3>第三步：多核排列组合数学寻优（已结合你的 <span id="s3CapLbl">2000</span> U 本金）</h3>
          <p style="font-size:13px;color:var(--muted);">计算勾选大神两两相关性矩阵，穷举 1~4 核配比（过滤低于$200或直通率<82%的无效分仓），扣除散户手续费后选出最优解。</p>
        </div>
        <button class="btn-blue" onclick="startStep3()">▶ 计算最佳跟单组合</button>
      </div>
      <div id="s3Msg" style="font-size:13px;color:var(--blue);margin-bottom:14px;">等待计算...</div>
      <h4 style="font-size:14px;margin-bottom:8px;">🔗 大神月度收益相关性矩阵 (越低或越负越能平滑曲线)</h4>
      <div id="corrBox" style="overflow-x:auto;margin-bottom:18px;">暂无数据</div>
      <h4 style="font-size:14px;margin-bottom:8px;">🏆 寻优排行榜（点击任意行设为最终方案并生成曲线）</h4>
      <div style="overflow-x:auto;">
        <table>
          <thead>
            <tr><th>选择</th><th>核数与配比方案</th><th>扣费后年化</th><th>月度胜率</th><th>最大连撤(月/日)</th><th>夏普</th><th>月均费</th><th>直通率</th><th>查看曲线</th></tr>
          </thead>
          <tbody id="s3Body"><tr><td colspan="9" style="color:var(--muted);">暂无组合数据</td></tr></tbody>
        </table>
      </div>
    </div>
  </div>

  <!-- STEP 4 -->
  <div id="panel-4" class="panel">
    <div class="grid-4" id="s4Kpis"></div>
    <div class="card">
      <div class="sec-title" style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">
        <h3>📈 最佳合成组合资金曲线（从 $<span id="s4StartCap">2,000</span> 起步，已扣散户手续费）& 水下回撤曲线</h3>
        <span id="s4PortDesc" class="badge bg-blue">--</span>
      </div>
      <div class="svg-wrap" id="portSvgWrap" style="height:360px;"></div>
    </div>

    <div class="card">
      <div class="sec-title" style="margin-bottom:10px;">
        <h3>📊 组合内每位大神近 365 天独立真实收益曲线对比（已消除充提干扰，统一起点 100% 对比）</h3>
      </div>
      <div id="indivLegend" class="row" style="margin-bottom:10px;font-size:12px;"></div>
      <div class="svg-wrap" id="indivSvgWrap" style="height:340px;"></div>
    </div>

    <div class="card">
      <h3 style="margin-bottom:10px;">⚙️ 一键导出：最佳跟单配置代码（直接贴入 hl_copy_bot.py）</h3>
      <pre id="exportCodeBox">请先完成第3步寻优...</pre>
    </div>
  </div>
</div>

<!-- 大神详细流水弹窗 -->
<div id="detailModal" class="modal" onclick="if(event.target===this)closeModal()">
  <div class="modal-card">
    <div class="row" style="justify-content:space-between;margin-bottom:14px;">
      <h3 id="modalTitle">大神详细操作记录</h3>
      <button class="btn-gray" onclick="closeModal()">关闭 ✕</button>
    </div>
    <div id="modalBody"></div>
  </div>
</div>

<script>
let appState = null;
let pollTimer = null;

function esc(s) { return String(s || "").replace(/[&<>"']/g, m => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[m])); }
function fmtUsd(v) { const n = Number(v || 0); return (n < 0 ? "-$" : "$") + Math.abs(n).toLocaleString("en-US", { maximumFractionDigits: 1 }); }

function goStep(n) {
  document.querySelectorAll('.step-tab').forEach((t, i) => t.classList.toggle('active', i === n - 1));
  document.querySelectorAll('.panel').forEach((p, i) => p.classList.toggle('active', i === n - 1));
  if (n === 4) renderStep4();
}

async function fetchState() {
  const r = await fetch("/api/state");
  appState = await r.json();
  document.getElementById("s3CapLbl").innerText = document.getElementById("capInput").value;
  renderStep1();
  renderStep2();
  renderStep3();
  if (document.getElementById("panel-4").classList.contains("active")) renderStep4();

  const anyRunning = ["step1", "step2"].some(k => appState[k].status === "running");
  if (anyRunning && !pollTimer) {
    pollTimer = setInterval(fetchState, 1500);
  } else if (!anyRunning && pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

async function apiPost(url, body) {
  const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const res = await r.json();
  await fetchState();
  return res;
}

function getParams() {
  return {
    capital: Number(document.getElementById("capInput").value) || 2000,
    allow_xyz: document.getElementById("xyzCheck").checked,
    track_top_n: Number(document.getElementById("trackN").value) || 40
  };
}

function startStep1() { apiPost("/api/step1_scan", getParams()); }
function loadPreset() { apiPost("/api/step1_preset", getParams()); }
function startStep2() { apiPost("/api/step2_analyze", getParams()); }
function resetAll() { if (confirm("确定清空所有缓存重新开始吗？")) apiPost("/api/reset", {}); }

async function addCustomLeader() {
  const addr = document.getElementById("customAddrInput").value.trim();
  if (!addr.startsWith("0x") || addr.length !== 42) { alert("请输入正确的 42 位 0x 钱包地址！"); return; }
  document.getElementById("s2Msg").innerText = "正在拉取自定义地址全量操作记录...";
  const res = await apiPost("/api/add_custom", { address: addr, ...getParams() });
  if (!res.ok) alert(res.error || "添加失败");
  else document.getElementById("customAddrInput").value = "";
}

function startStep3() {
  const checks = Array.from(document.querySelectorAll(".leader-chk:checked")).map(el => el.value);
  if (!checks.length) { alert("请至少勾选 1 位大神！"); return; }
  apiPost("/api/step3_optimize", { selected: checks, ...getParams() });
}

function selectPortfolio(idx) {
  apiPost("/api/select_portfolio", { idx: idx }).then(() => goStep(4));
}

function renderStep1() {
  const s1 = appState.step1;
  const pct = s1.total > 0 ? Math.round((s1.progress / s1.total) * 100) : 0;
  document.getElementById("s1Prog").style.width = pct + "%";
  document.getElementById("s1Msg").innerText = s1.msg;
  document.getElementById("btnStep1").disabled = (s1.status === "running");

  const drops = Object.entries(s1.drop_stats || {});
  document.getElementById("s1Drops").innerHTML = drops.length
    ? drops.map(([k, v]) => `<div style="margin-bottom:4px;">● ${esc(k)}: <b>${v}</b></div>`).join("")
    : "暂无数据";

  const wins = s1.candidates || [];
  document.getElementById("s1WinCnt").innerText = wins.length;
  document.getElementById("s1Winners").innerHTML = wins.length
    ? wins.map(w => `<div style="padding:6px 0;border-bottom:1px solid var(--border);"><span class="mono">${esc(w.address)}</span><br><span style="font-size:11px;color:var(--muted);">命中: ${esc((w.tracks||[]).join(", "))}</span></div>`).join("")
    : "暂无数据";
}

function renderStep2() {
  const s2 = appState.step2;
  const pct = s2.total > 0 ? Math.round((s2.progress / s2.total) * 100) : 0;
  document.getElementById("s2Prog").style.width = pct + "%";
  document.getElementById("s2Msg").innerText = s2.msg;
  document.getElementById("btnStep2").disabled = (s2.status === "running");

  const ls = s2.leaders || [];
  const tb = document.getElementById("s2Body");
  if (!ls.length) {
    tb.innerHTML = `<tr><td colspan="8" style="color:var(--muted);">暂无分析结果</td></tr>`;
    return;
  }
  tb.innerHTML = ls.map(L => {
    const vCls = L.verdict.includes("强烈") ? "bg-green" : (L.verdict.includes("可选") ? "bg-amber" : "bg-red");
    const reasonHtml = L.reasons.map(r => `<div style="font-size:11px;color:var(--muted);">${esc(r)}</div>`).join("");
    return `
      <tr>
        <td><input type="checkbox" class="leader-chk" value="${esc(L.address)}" ${L.checked ? "checked" : ""}></td>
        <td class="mono" style="font-size:12px;">${esc(L.address.slice(0,8))}...${esc(L.address.slice(-6))}<br><span style="font-size:11px;color:var(--muted);">${esc(L.style)} | 纯加密${L.crypto_share}%</span></td>
        <td>${L.age_days}天<br><b>${fmtUsd(L.real_equity)}</b></td>
        <td>${L.fills_30d_cnt}笔 (${L.waves_30d}波)<br><b class="${L.pnl_30d>=0?'pos':'neg'}">${fmtUsd(L.pnl_30d)}</b></td>
        <td>Taker ${L.taker_pct}%<br>中位 ${L.med_hold}h</td>
        <td>直通 ${L.pass_quarter_pct}%<br>月费 ${(L.est_monthly_fee_rate*100).toFixed(2)}%</td>
        <td><span class="badge ${vCls}">${esc(L.verdict)} (${L.score}分)</span>${reasonHtml}</td>
        <td><button class="btn-gray" style="padding:5px 10px;font-size:12px;" onclick="openDetail('${esc(L.address)}')">📋 详细记录</button></td>
      </tr>
    `;
  }).join("");
}

function openDetail(addr) {
  const L = (appState.step2.leaders || []).find(x => x.address === addr);
  if (!L) return;
  document.getElementById("modalTitle").innerText = `操作记录深度档案: ${addr}`;
  const coinRows = (L.coin_breakdown || []).map(c => `<tr><td><b>${esc(c.coin)}</b></td><td>${c.cnt}笔</td><td>${fmtUsd(c.vlm)}</td><td class="${c.pnl>=0?'pos':'neg'}">${fmtUsd(c.pnl)}</td><td>${c.wr}%</td></tr>`).join("");
  const logRows = (L.recent_30_logs || []).map(x => `<tr><td class="mono">${x.time}</td><td><b>${esc(x.coin)}</b></td><td>${esc(x.dir)}</td><td>${x.mk}</td><td class="mono">${fmtUsd(x.vlm)}</td><td class="mono ${x.pnl>=0?'pos':'neg'}">${fmtUsd(x.pnl)}</td></tr>`).join("");
  document.getElementById("modalBody").innerHTML = `
    <p style="font-size:13px;margin-bottom:10px;"><b>此刻实时持仓：</b>${esc(L.live_pos)} | <b>CSV已保存：</b><span class="mono">${esc(L.csv_path)}</span></p>
    <h4 style="margin:12px 0 6px;">最近30天分币种战绩</h4>
    <table><thead><tr><th>币种</th><th>成交笔数</th><th>成交额</th><th>盈亏</th><th>胜率</th></tr></thead><tbody>${coinRows}</tbody></table>
    <h4 style="margin:16px 0 6px;">最近30笔最新成交流水</h4>
    <table><thead><tr><th>时间</th><th>币种</th><th>方向</th><th>方式</th><th>成交额</th><th>盈亏</th></tr></thead><tbody>${logRows}</tbody></table>
  `;
  document.getElementById("detailModal").style.display = "flex";
}
function closeModal() { document.getElementById("detailModal").style.display = "none"; }

function renderStep3() {
  const s3 = appState.step3;
  document.getElementById("s3Msg").innerText = s3.msg;
  const ls = (appState.step2.leaders || []).filter(L => {
    const kPrefix = L.address + "|";
    return Object.keys(s3.corr_matrix || {}).some(k => k.startsWith(kPrefix));
  });

  const cb = document.getElementById("corrBox");
  if (ls.length >= 2) {
    let h = `<table><thead><tr><th>地址</th>` + ls.map(L => `<th>${L.address.slice(0,6)}</th>`).join("") + `</tr></thead><tbody>`;
    ls.forEach(L1 => {
      h += `<tr><td class="mono"><b>${L1.address.slice(0,6)}</b></td>` + ls.map(L2 => {
        const v = s3.corr_matrix[L1.address + "|" + L2.address] ?? 0;
        const col = v < 0 ? "var(--green)" : (v > 0.6 ? "var(--amber)" : "var(--text)");
        return `<td class="mono" style="color:${col};">${v >= 0 ? "+" : ""}${v.toFixed(2)}</td>`;
      }).join("") + `</tr>`;
    });
    cb.innerHTML = h + `</tbody></table>`;
  } else { cb.innerHTML = `<span style="color:var(--muted);font-size:13px;">需要至少2位大神才生成相关性矩阵</span>`; }

  const tb = document.getElementById("s3Body");
  const ps = s3.portfolios || [];
  if (!ps.length) {
    tb.innerHTML = `<tr><td colspan="9" style="color:var(--muted);">暂无有效组合</td></tr>`;
    return;
  }
  tb.innerHTML = ps.map((p, idx) => {
    const active = (idx === s3.selected_idx);
    return `
      <tr style="${active ? 'background:rgba(59,130,246,0.12);' : ''}">
        <td>${active ? '<span class="badge bg-blue">当前选中</span>' : ''}</td>
        <td><b>[${p.k}核]</b> <span class="mono" style="font-size:12px;">${esc(p.desc)}</span></td>
        <td class="pos"><b>+${p.ann_ret}%</b><br><span style="font-size:11px;color:var(--muted);">期末${fmtUsd(p.end_equity)}</span></td>
        <td><b>${p.win_months}/${p.common_months}</b> (${p.month_wr_pct}%)</td>
        <td class="neg">月-${p.max_m_dd}% / 日-${p.max_d_dd}%<br><span style="font-size:11px;color:var(--muted);">最差月${p.worst_m}%</span></td>
        <td class="mono"><b>${p.sharpe}</b></td>
        <td>$${p.fee_usd}/月</td>
        <td style="font-size:12px;">${p.pass_rates.join("% / ")}%</td>
        <td><button class="btn-blue" style="padding:5px 10px;font-size:12px;" onclick="selectPortfolio(${idx})">📈 看曲线</button></td>
      </tr>
    `;
  }).join("");
}

function renderStep4() {
  const s3 = appState.step3;
  const ps = s3.portfolios || [];
  if (!ps.length) return;
  const p = ps[s3.selected_idx || 0] || ps[0];
  const cap = Number(appState.capital || 2000);

  document.getElementById("s4StartCap").innerText = cap.toLocaleString();
  document.getElementById("s4PortDesc").innerText = `[${p.k}核] ${p.desc}`;
  document.getElementById("s4Kpis").innerHTML = `
    <div class="card"><div class="kpi-label">模拟期末净值 (${p.common_months}个月)</div><div class="kpi-val pos mono">${fmtUsd(p.end_equity)}</div><div class="kpi-sub">起始本金: ${fmtUsd(cap)}</div></div>
    <div class="card"><div class="kpi-label">扣费后预期年化净回报</div><div class="kpi-val pos mono">+${p.ann_ret}%</div><div class="kpi-sub">月度夏普比率: ${p.sharpe}</div></div>
    <div class="card"><div class="kpi-label">组合真实最大回撤</div><div class="kpi-val neg mono">-${p.max_d_dd}%</div><div class="kpi-sub">月度胜率: ${p.win_months}/${p.common_months} (${p.month_wr_pct}%)</div></div>
    <div class="card"><div class="kpi-label">预估月均手续费摩擦</div><div class="kpi-val mono">$${p.fee_usd}/月</div><div class="kpi-sub">最差单月: ${p.worst_m}%</div></div>
  `;

  // 1. 绘制组合净值 + 回撤曲线
  drawInteractiveChart("portSvgWrap", [
    { name: "组合资金净值 ($)", color: "#10b981", width: 2.5, data: p.daily_series.map(pt => ({ d: pt.d, v: pt.eq, dd: pt.dd })) }
  ], true);

  // 2. 绘制选中大神各自 365天 独立TWR收益曲线 (归一化为 +%)
  const allLeaders = Object.fromEntries((appState.step2.leaders || []).map(L => [L.address, L]));
  const colors = ["#3b82f6", "#f59e0b", "#8b5cf6", "#ec4899"];
  const indivSeries = p.addrs.map((addr, i) => {
    const L = allLeaders[addr];
    return {
      name: `${addr.slice(0,6)} (配${(p.weights[i]*100).toFixed(0)}%, 独立年回撤-${L.twr_dd_365}%)`,
      color: colors[i % colors.length],
      width: 1.8,
      data: (L.daily_curve || []).map(pt => ({ d: pt.d, v: Number(((pt.nav - 1) * 100).toFixed(1)), dd: pt.dd }))
    };
  });
  document.getElementById("indivLegend").innerHTML = indivSeries.map(s => `<div class="row" style="gap:6px;"><span style="width:12px;height:3px;background:${s.color};display:inline-block;"></span><span>${esc(s.name)}</span></div>`).join("");
  drawInteractiveChart("indivSvgWrap", indivSeries, false);

  // 3. 生成可直接复制进 hl_copy_bot.py 的配置代码
  const anchor = p.addrs[p.weights.indexOf(Math.max(...p.weights))];
  let code = `FOLLOW_XYZ = ${appState.allow_xyz ? "True" : "False"}\nLEADERS = {\n`;
  p.addrs.forEach((addr, i) => {
    const L = allLeaders[addr];
    code += `    "${addr}": {\n        "name": "${addr.slice(2,6)}_${L.style}",\n        "tri_weight": ${p.weights[i]},\n        "dual_weight": ${p.weights[i]},\n        "init_equity": ${L.real_equity.toFixed(1)}\n    },\n`;
  });
  code += `}\nANCHOR_ADDR = "${anchor}"\nENTER_MULTI_EQUITY = ${Math.round(cap * 0.55)}.0\nEXIT_MULTI_EQUITY  = ${Math.round(cap * 0.45)}.0`;
  document.getElementById("exportCodeBox").textContent = code;
}

function drawInteractiveChart(wrapId, seriesList, isEquityMode) {
  const wrap = document.getElementById(wrapId);
  const w = wrap.clientWidth - 28 || 1000;
  const h = wrap.clientHeight - 28 || 300;
  const padL = 62, padR = 20, padT = 18, padB = 26;
  const pw = w - padL - padR, ph = h - padT - padB;

  const allDays = Array.from(new Set(seriesList.flatMap(s => s.data.map(p => p.d)))).sort();
  if (allDays.length < 2) { wrap.innerHTML = `<div style="color:var(--muted);text-align:center;padding-top:120px;">曲线点数不足</div>`; return; }

  let minV = Infinity, maxV = -Infinity;
  seriesList.forEach(s => s.data.forEach(p => { if (p.v < minV) minV = p.v; if (p.v > maxV) maxV = p.v; }));
  if (minV === maxV) { maxV += 10; minV -= 10; }
  const margin = (maxV - minV) * 0.08;
  minV -= margin; maxV += margin;

  const dayToIdx = Object.fromEntries(allDays.map((d, i) => [d, i]));
  const sx = i => padL + (i / (allDays.length - 1)) * pw;
  const sy = v => padT + ph - ((v - minV) / (maxV - minV)) * ph;

  let svg = `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" style="display:block;">`;
  for (let i = 0; i <= 4; i++) {
    const val = minV + (maxV - minV) * (i / 4);
    const y = sy(val);
    const lbl = isEquityMode ? ("$" + Math.round(val).toLocaleString()) : ((val >= 0 ? "+" : "") + val.toFixed(0) + "%");
    svg += `<line x1="${padL}" y1="${y}" x2="${w - padR}" y2="${y}" stroke="#1f2a3d" stroke-dasharray="3,3"/>`;
    svg += `<text x="${padL - 8}" y="${y + 4}" fill="#8b9bb4" font-size="11" text-anchor="end" class="mono">${lbl}</text>`;
  }

  // X轴日期标签
  [0, Math.floor(allDays.length/2), allDays.length - 1].forEach(idx => {
    svg += `<text x="${sx(idx)}" y="${h - 6}" fill="#8b9bb4" font-size="11" text-anchor="middle" class="mono">${allDays[idx]}</text>`;
  });

  seriesList.forEach(s => {
    const dStr = s.data.map((p, i) => `${i===0?'M':'L'} ${sx(dayToIdx[p.d]).toFixed(1)} ${sy(p.v).toFixed(1)}`).join(" ");
    svg += `<path d="${dStr}" fill="none" stroke="${s.color}" stroke-width="${s.width}"/>`;
  });
  svg += `<line id="${wrapId}_cross" x1="0" y1="${padT}" x2="0" y2="${padT+ph}" stroke="#60a5fa" stroke-width="1" stroke-dasharray="2,2" style="display:none;"/>`;
  svg += `</svg><div class="tooltip" id="${wrapId}_tip"></div>`;
  wrap.innerHTML = svg;

  const svgEl = wrap.querySelector("svg");
  const cross = document.getElementById(`${wrapId}_cross`);
  const tip = document.getElementById(`${wrapId}_tip`);
  const seriesMaps = seriesList.map(s => Object.fromEntries(s.data.map(p => [p.d, p])));

  svgEl.onmousemove = e => {
    const rect = svgEl.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const idx = Math.max(0, Math.min(allDays.length - 1, Math.round(((x - padL) / pw) * (allDays.length - 1))));
    const day = allDays[idx];
    const cx = sx(idx);
    cross.setAttribute("x1", cx); cross.setAttribute("x2", cx); cross.style.display = "block";

    let html = `<div class="mono" style="margin-bottom:4px;color:#fff;"><b>${day}</b></div>`;
    seriesList.forEach((s, si) => {
      const pt = seriesMaps[si][day];
      if (pt) {
        const valStr = isEquityMode ? `$${pt.v.toLocaleString()} (回撤 ${pt.dd}%)` : `${pt.v >= 0 ? "+" : ""}${pt.v}% (回撤 ${pt.dd}%)`;
        html += `<div style="color:${s.color};">● ${esc(s.name.split(" (")[0])}: <b>${valStr}</b></div>`;
      }
    });
    tip.innerHTML = html;
    tip.style.display = "block";
    tip.style.left = (cx + 15 > w - 180 ? cx - 190 : cx + 15) + "px";
    tip.style.top = "16px";
  };
  svgEl.onmouseleave = () => { cross.style.display = "none"; tip.style.display = "none"; };
}

fetchState();
</script>
</body>
</html>
"""


class StudioHandler(BaseHTTPRequestHandler):
    def setup(self):
        super().setup()
        self.request.settimeout(20)

    def log_message(self, format, *args):
        pass

    def _send_json(self, code, data):
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path = self.path.split("?")[0]
        if path in {"/", "/index.html"}:
            body = HTML_STUDIO.encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        elif path == "/api/state":
            with job_lock:
                # 剔除过大原始列表减小前端传输体积
                light = json.loads(json.dumps(studio_state))
                for L in light["step2"].get("leaders", []):
                    L.pop("batches", None)
                    L.pop("monthly_pct", None)
                self._send_json(200, light)
        else:
            self.send_response(404)
            self.end_headers()

    def do_POST(self):
        length = int(self.headers.get("Content-Length", 0))
        raw = self.rfile.read(length) if length > 0 else b"{}"
        try: body = json.loads(raw.decode("utf-8"))
        except Exception: body = {}

        cap = float(body.get("capital", 2000.0))
        allow_xyz = bool(body.get("allow_xyz", True))

        if self.path == "/api/step1_scan":
            track_n = int(body.get("track_top_n", 40))
            threading.Thread(target=run_step1_worker, args=(track_n, cap, allow_xyz), daemon=True).start()
            self._send_json(200, {"ok": True})
        elif self.path == "/api/step1_preset":
            load_preset_step1(cap, allow_xyz)
            self._send_json(200, {"ok": True})
        elif self.path == "/api/step2_analyze":
            threading.Thread(target=run_step2_worker, args=(cap, allow_xyz), daemon=True).start()
            self._send_json(200, {"ok": True})
        elif self.path == "/api/add_custom":
            addr = str(body.get("address", "")).strip()
            res = analyze_single_leader_deep(addr, cap, allow_xyz, ["手动添加"])
            if not res:
                self._send_json(200, {"ok": False, "error": "无法拉取该地址历史数据"})
                return
            with job_lock:
                ls = [x for x in studio_state["step2"].get("leaders", []) if x["address"].lower() != addr.lower()]
                ls.insert(0, res)
                studio_state["step2"]["leaders"] = ls
                studio_state["step2"]["status"] = "done"
            save_cache()
            self._send_json(200, {"ok": True})
        elif self.path == "/api/step3_optimize":
            sel = body.get("selected", [])
            threading.Thread(target=run_step3_optimization, args=(sel, cap, allow_xyz), daemon=True).start()
            self._send_json(200, {"ok": True})
        elif self.path == "/api/select_portfolio":
            idx = int(body.get("idx", 0))
            with job_lock:
                studio_state["step3"]["selected_idx"] = idx
            save_cache()
            self._send_json(200, {"ok": True})
        elif self.path == "/api/reset":
            with job_lock:
                studio_state["step1"] = {"status": "idle", "progress": 0, "total": 0, "msg": "等待开始", "drop_stats": {}, "tracks_info": {}, "candidates": []}
                studio_state["step2"] = {"status": "idle", "progress": 0, "total": 0, "msg": "请先完成第1步", "leaders": []}
                studio_state["step3"] = {"status": "idle", "msg": "请先完成第2步", "corr_matrix": {}, "portfolios": [], "selected_idx": 0}
            if os.path.exists(CACHE_FILE): os.remove(CACHE_FILE)
            self._send_json(200, {"ok": True})
        else:
            self._send_json(404, {"error": "Not found"})


if __name__ == "__main__":
    os.makedirs(DATA_DIR, exist_ok=True)
    load_cache()
    server = ThreadingHTTPServer((STUDIO_HOST, STUDIO_PORT), StudioHandler)
    url = f"http://{STUDIO_HOST}:{STUDIO_PORT}"
    print("=" * 75)
    print(f"🚀 Hyperliquid 全自动量化选神与跟单工作台已启动！")
    print(f"🌐 请在浏览器打开: {url}")
    print("=" * 75)
    try:
        webbrowser.open(url)
    except Exception:
        pass
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n🛑 工作台已安全关闭。")
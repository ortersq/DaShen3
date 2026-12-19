import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import { createServer as createViteServer } from 'vite';
import {
  claimInitialPassword,
  hasEnvPassword,
  isAuthConfigured,
  issueSessionToken,
  requireAuth,
  verifyPassword,
} from './src/server/auth';
import { AuthThrottle } from './src/server/authThrottle';
import { HyperliquidCopyEngine } from './src/server/botEngine';

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const IS_PROD = process.env.NODE_ENV === 'production';

function parseTrustProxySetting(raw: string): boolean | number | string {
  const value = raw.trim();
  if (!value || value === 'false') return false;
  if (value === 'true') return true;
  if (/^\d+$/.test(value)) return Number(value);
  return value;
}

async function main() {
  const app = express();
  // Only trust X-Forwarded-* when a reverse proxy is explicitly configured.
  // Trusting every hop on a direct public listener lets clients spoof req.ip.
  app.set('trust proxy', parseTrustProxySetting(process.env.TRUST_PROXY ?? ''));
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });
  app.use(express.json({ limit: '256kb' }));

  const ipAuthThrottle = new AuthThrottle({
    capacity: 8,
    refillWindowMs: 15 * 60_000,
    failureWindowMs: 15 * 60_000,
    failureThreshold: 5,
    blockMs: 15 * 60_000,
  });
  const globalAuthThrottle = new AuthThrottle({
    capacity: 60,
    refillWindowMs: 60_000,
    failureWindowMs: 15 * 60_000,
    failureThreshold: 30,
    blockMs: 15 * 60_000,
  });
  const getAuthClientKey = (req: Request): string =>
    req.ip || req.socket.remoteAddress || 'unknown';
  const authRateLimit = (req: Request, res: Response, next: NextFunction): void => {
    const now = Date.now();
    const globalDecision = globalAuthThrottle.checkAndConsume('global', now);
    const ipDecision = ipAuthThrottle.checkAndConsume(getAuthClientKey(req), now);
    const denied = !globalDecision.allowed
      ? globalDecision
      : !ipDecision.allowed
        ? ipDecision
        : null;
    if (denied) {
      const retryAfterSec = Math.max(1, Math.ceil(denied.retryAfterMs / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      res.status(429).json({ error: `认证尝试过于频繁，请约 ${retryAfterSec} 秒后重试` });
      return;
    }
    next();
  };
  const recordAuthFailure = (req: Request): void => {
    const now = Date.now();
    ipAuthThrottle.recordFailure(getAuthClientKey(req), now);
    globalAuthThrottle.recordFailure('global', now);
  };
  const recordAuthSuccess = (req: Request): void => {
    ipAuthThrottle.recordSuccess(getAuthClientKey(req));
    globalAuthThrottle.recordSuccess('global');
  };

  const engine = new HyperliquidCopyEngine();
  await engine.start();

  // Auth routes
  app.get('/api/auth/status', (_req, res) => {
    res.json({
      authConfigured: isAuthConfigured(),
      hasEnvPassword: hasEnvPassword(),
    });
  });

  app.post('/api/auth/claim', authRateLimit, (req, res) => {
    if (isAuthConfigured()) {
      res.status(409).json({ error: '控制台密码已设置，请直接登录' });
      return;
    }
    const password = String(req.body?.password ?? '');
    try {
      const ok = claimInitialPassword(password);
      if (!ok) {
        res.status(409).json({ error: '控制台密码已设置，请直接登录' });
        return;
      }
      recordAuthSuccess(req);
      const token = issueSessionToken();
      res.json({ token });
    } catch (e) {
      recordAuthFailure(req);
      res.status(400).json({ error: e instanceof Error ? e.message : '设置密码失败' });
    }
  });

  app.post('/api/auth/login', authRateLimit, (req, res) => {
    if (!isAuthConfigured()) {
      res.status(400).json({ error: '请先设置初始访问密码' });
      return;
    }
    const password = String(req.body?.password ?? '');
    if (!verifyPassword(password)) {
      recordAuthFailure(req);
      res.status(401).json({ error: '密码错误，请重新输入' });
      return;
    }
    recordAuthSuccess(req);
    const token = issueSessionToken();
    res.json({ token });
  });

  // Protected API routes
  app.get('/api/status', requireAuth, (_req, res) => {
    res.json(engine.getStatusSnapshot());
  });

  app.post('/api/refresh', requireAuth, async (_req, res) => {
    try {
      await engine.refreshAll(true);
      res.json({ ok: true, status: engine.getStatusSnapshot() });
    } catch (e) {
      res.status(500).json({ error: e instanceof Error ? e.message : '刷新失败' });
    }
  });

  app.post('/api/config/wallet', requireAuth, async (req, res) => {
    try {
      const result = await engine.configureWallet({
        masterAddress: typeof req.body?.masterAddress === 'string' ? req.body.masterAddress : undefined,
        agentPrivateKey:
          typeof req.body?.agentPrivateKey === 'string' ? req.body.agentPrivateKey : undefined,
        clear: req.body?.clear === true,
      });
      res.json({ ok: true, ...result, status: engine.getStatusSnapshot() });
    } catch (e) {
      res.status(400).json({ error: e instanceof Error ? e.message : '钱包配置失败' });
    }
  });

  app.post('/api/config/settings', requireAuth, async (req, res) => {
    try {
      await engine.updateSettings({
        dryRun: typeof req.body?.dryRun === 'boolean' ? req.body.dryRun : undefined,
        followXyz: typeof req.body?.followXyz === 'boolean' ? req.body.followXyz : undefined,
        notifyWebhookUrl:
          typeof req.body?.notifyWebhookUrl === 'string' ? req.body.notifyWebhookUrl : undefined,
        tgBotToken: typeof req.body?.tgBotToken === 'string' ? req.body.tgBotToken : undefined,
        tgChatId: typeof req.body?.tgChatId === 'string' ? req.body.tgChatId : undefined,
      });
      res.json({ ok: true, status: engine.getStatusSnapshot() });
    } catch (e) {
      res.status(400).json({ error: e instanceof Error ? e.message : '更新设置失败' });
    }
  });

  app.post('/api/toggle_leader', requireAuth, (req, res) => {
    const address = String(req.body?.address ?? '');
    engine.toggleLeaderPause(address);
    res.json({ ok: true, status: engine.getStatusSnapshot() });
  });

  app.post('/api/toggle_global_pause', requireAuth, (_req, res) => {
    engine.toggleGlobalPause();
    res.json({ ok: true, status: engine.getStatusSnapshot() });
  });

  app.post('/api/emergency_close_all', requireAuth, async (_req, res) => {
    try {
      await engine.emergencyCloseAll();
      res.json({ ok: true, status: engine.getStatusSnapshot() });
    } catch (e) {
      res.status(400).json({ error: e instanceof Error ? e.message : '一键全平失败' });
    }
  });

  app.post('/api/notify/test', requireAuth, async (_req, res) => {
    try {
      const result = await engine.sendTestNotification();
      res.json({ ...result, status: engine.getStatusSnapshot() });
    } catch (e) {
      res.status(400).json({ error: e instanceof Error ? e.message : '发送测试通知失败' });
    }
  });

  app.get('/api/leader_trades', requireAuth, async (req, res) => {
    try {
      const rawDays = Number(req.query.days ?? 30);
      const days =
        Number.isFinite(rawDays) && rawDays === 0
          ? 0
          : Math.min(730, Math.max(1, Number.isFinite(rawDays) ? rawDays : 30));
      const force = req.query.force === 'true' || req.query.force === '1';
      const data = await engine.getLeaderDetailedTrades(days, force, {
        leader: typeof req.query.leader === 'string' ? req.query.leader : 'all',
        market: typeof req.query.market === 'string' ? req.query.market : 'all',
        action: typeof req.query.action === 'string' ? req.query.action : 'all',
        execution: typeof req.query.execution === 'string' ? req.query.execution : 'all',
        q: typeof req.query.q === 'string' ? req.query.q : '',
        sort: typeof req.query.sort === 'string' ? req.query.sort : 'time_desc',
        page: Number(req.query.page ?? 1) || 1,
        pageSize: Number(req.query.pageSize ?? 50) || 50,
      });
      res.json(data);
    } catch (e) {
      res.status(500).json({
        ok: false,
        error: e instanceof Error ? e.message : '获取大神操作日志失败',
      });
    }
  });

  app.get('/api/leader_trades/export', requireAuth, async (req, res) => {
    try {
      const rawDays = Number(req.query.days ?? 30);
      const days =
        Number.isFinite(rawDays) && rawDays === 0
          ? 0
          : Math.min(730, Math.max(1, Number.isFinite(rawDays) ? rawDays : 30));
      const csvContent = await engine.exportLeaderDetailedTradesCsv(days, {
        leader: typeof req.query.leader === 'string' ? req.query.leader : 'all',
        market: typeof req.query.market === 'string' ? req.query.market : 'all',
        action: typeof req.query.action === 'string' ? req.query.action : 'all',
        execution: typeof req.query.execution === 'string' ? req.query.execution : 'all',
        q: typeof req.query.q === 'string' ? req.query.q : '',
        sort: typeof req.query.sort === 'string' ? req.query.sort : 'time_desc',
      });
      const ts = new Date().toISOString().slice(0, 10);
      const tag = days === 0 ? 'all_history' : `${days}d`;
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="hyperliquid_leader_trades_${tag}_${ts}.csv"`
      );
      res.send(csvContent);
    } catch (e) {
      res.status(500).json({
        ok: false,
        error: e instanceof Error ? e.message : '导出全量明细 CSV 失败',
      });
    }
  });

  app.get('/api/leader_performance_1y', requireAuth, async (req, res) => {
    try {
      const force = req.query.force === 'true' || req.query.force === '1';
      const rawRange = String(req.query.range ?? 'all');
      const range: 'all' | '1y' | '90d' | '30d' =
        rawRange === '1y' || rawRange === '90d' || rawRange === '30d' ? rawRange : 'all';
      const capital = Math.max(50, Number(req.query.capital ?? 2000) || 2000);
      const applyFriction = req.query.friction !== '0' && req.query.friction !== 'false';
      const data = await engine.getLeaderPerformance1y(force, range, {
        initialCapitalUsd: capital,
        applyFriction,
      });
      res.json(data);
    } catch (e) {
      res.status(500).json({
        ok: false,
        error: e instanceof Error ? e.message : '获取历史收益曲线失败',
      });
    }
  });

  app.post('/api/config/leaders', requireAuth, async (req, res) => {
    try {
      const leaders = Array.isArray(req.body?.leaders) ? req.body.leaders : [];
      await engine.updateLeaders(leaders);
      res.json({ ok: true, status: engine.getStatusSnapshot() });
    } catch (e) {
      res.status(400).json({
        ok: false,
        error: e instanceof Error ? e.message : '更新跟单大神配置失败',
      });
    }
  });

  app.get('/api/audit_logs', requireAuth, (req, res) => {
    try {
      const rawDays = Number(req.query.days ?? 0);
      const data = engine.getCopyAuditLogs({
        days: Number.isFinite(rawDays) && rawDays > 0 ? rawDays : 0,
        mode: typeof req.query.mode === 'string' ? req.query.mode : 'all',
        leader: typeof req.query.leader === 'string' ? req.query.leader : 'all',
        market: typeof req.query.market === 'string' ? req.query.market : 'all',
        outcome: typeof req.query.outcome === 'string' ? req.query.outcome : 'all',
        q: typeof req.query.q === 'string' ? req.query.q : '',
        page: Number(req.query.page ?? 1) || 1,
        pageSize: Number(req.query.pageSize ?? 50) || 50,
      });
      res.json(data);
    } catch (e) {
      res.status(500).json({
        ok: false,
        error: e instanceof Error ? e.message : '读取跟单对账审计日志失败',
      });
    }
  });

  app.get('/api/audit_logs/export', requireAuth, (req, res) => {
    try {
      const rawDays = Number(req.query.days ?? 0);
      const query = {
        days: Number.isFinite(rawDays) && rawDays > 0 ? rawDays : 0,
        mode: typeof req.query.mode === 'string' ? req.query.mode : 'all',
        leader: typeof req.query.leader === 'string' ? req.query.leader : 'all',
        market: typeof req.query.market === 'string' ? req.query.market : 'all',
        outcome: typeof req.query.outcome === 'string' ? req.query.outcome : 'all',
        q: typeof req.query.q === 'string' ? req.query.q : '',
      };
      const ts = new Date().toISOString().slice(0, 10);
      const fmt = String(req.query.format ?? 'csv').toLowerCase();
      if (fmt === 'jsonl') {
        const content = engine.exportCopyAuditLogsJsonl(query);
        res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="hl_copy_audit_${ts}.jsonl"`
        );
        res.send(content);
      } else {
        const csvContent = engine.exportCopyAuditLogsCsv(query);
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="hl_copy_audit_${ts}.csv"`
        );
        res.send(csvContent);
      }
    } catch (e) {
      res.status(500).json({
        ok: false,
        error: e instanceof Error ? e.message : '导出跟单对账审计失败',
      });
    }
  });

  app.get('/api/logs/raw', requireAuth, (req, res) => {
    try {
      const q = typeof req.query.q === 'string' ? req.query.q : '';
      const limit = Number(req.query.limit ?? 1000) || 1000;
      res.json(engine.getRawRuntimeLogs({ q, limit }));
    } catch (e) {
      res.status(500).json({ error: e instanceof Error ? e.message : '读取运行日志失败' });
    }
  });

  app.get('/api/logs/raw/export', requireAuth, (_req, res) => {
    const content = engine.exportRawRuntimeLogs();
    const ts = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '_');
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="hl_runtime_logs_${ts}.log"`);
    res.send(content);
  });

  app.get('/api/daily_reports', requireAuth, async (req, res) => {
    try {
      const sync = req.query.sync !== '0' && req.query.sync !== 'false';
      const data = await engine.getDailyReportsSnapshot(sync);
      res.json(data);
    } catch (e) {
      res.status(500).json({
        ok: false,
        error: e instanceof Error ? e.message : '读取每日早报失败',
      });
    }
  });

  app.post('/api/daily_reports/trigger', requireAuth, async (_req, res) => {
    try {
      const report = await engine.generateAndSendDailyReport(true);
      const snapshot = await engine.getDailyReportsSnapshot(false);
      res.json({
        ...snapshot,
        report,
      });
    } catch (e) {
      const message = e instanceof Error ? e.message : '生成与发送早报失败';
      res.status(message.includes('正在生成') ? 409 : 500).json({
        ok: false,
        error: message,
      });
    }
  });

  // Download standalone Python v6.3 script if user wants it
  app.get('/api/download/python-bot', requireAuth, (_req, res) => {
    const pyPath = path.resolve(process.cwd(), 'python', 'hl_copy_bot.py');
    if (!fs.existsSync(pyPath)) {
      res.status(404).json({ error: 'hl_copy_bot.py not found' });
      return;
    }
    res.download(pyPath, 'hl_copy_bot.py');
  });

  if (!IS_PROD) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const server = app.listen(PORT, HOST, () => {
    console.log(`Hyperliquid Copy Console listening on http://${HOST}:${PORT}`);
  });

  const shutdown = () => {
    engine.stop();
    server.close(() => process.exit(0));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});

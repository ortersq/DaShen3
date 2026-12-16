import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { createServer as createViteServer } from 'vite';
import {
  claimInitialPassword,
  hasEnvPassword,
  isAuthConfigured,
  issueSessionToken,
  requireAuth,
  verifyPassword,
} from './src/server/auth';
import { HyperliquidCopyEngine } from './src/server/botEngine';
import { AlphaStudioService } from './src/server/studioService';

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const IS_PROD = process.env.NODE_ENV === 'production';

async function main() {
  const app = express();
  app.set('trust proxy', true);
  app.use(express.json({ limit: '256kb' }));

  const engine = new HyperliquidCopyEngine();
  const studio = new AlphaStudioService();
  await engine.start();

  // Auth routes
  app.get('/api/auth/status', (_req, res) => {
    res.json({
      authConfigured: isAuthConfigured(),
      hasEnvPassword: hasEnvPassword(),
    });
  });

  app.post('/api/auth/claim', (req, res) => {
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
      const token = issueSessionToken();
      res.json({ token });
    } catch (e) {
      res.status(400).json({ error: e instanceof Error ? e.message : '设置密码失败' });
    }
  });

  app.post('/api/auth/login', (req, res) => {
    if (!isAuthConfigured()) {
      res.status(400).json({ error: '请先设置初始访问密码' });
      return;
    }
    const password = String(req.body?.password ?? '');
    if (!verifyPassword(password)) {
      res.status(401).json({ error: '密码错误，请重新输入' });
      return;
    }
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
        clear: Boolean(req.body?.clear),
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
      const days = Math.min(60, Math.max(1, Number(req.query.days ?? 30)));
      const force = req.query.force === 'true' || req.query.force === '1';
      const data = await engine.getLeaderDetailedTrades(days, force);
      res.json(data);
    } catch (e) {
      res.status(500).json({
        ok: false,
        error: e instanceof Error ? e.message : '获取大神操作日志失败',
      });
    }
  });

  app.get('/api/leader_performance_1y', requireAuth, async (req, res) => {
    try {
      const force = req.query.force === 'true' || req.query.force === '1';
      const range = req.query.range === '1y' ? '1y' : 'all';
      const data = await engine.getLeaderPerformance1y(force, range);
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

  // Alpha Studio workbench routes (integrated on same port)
  app.get('/api/studio/state', requireAuth, (_req, res) => {
    res.json(studio.getLightState());
  });

  app.post('/api/studio/step1_scan', requireAuth, (req, res) => {
    const cap = Math.max(50, Number(req.body?.capital ?? 2000) || 2000);
    const allowXyz = req.body?.allow_xyz !== false;
    const trackTopN = Math.min(200, Math.max(5, Number(req.body?.track_top_n ?? 40) || 40));
    studio.startStep1Scan(trackTopN, cap, allowXyz);
    res.json({ ok: true, state: studio.getLightState() });
  });

  app.post('/api/studio/step1_preset', requireAuth, (req, res) => {
    const cap = Math.max(50, Number(req.body?.capital ?? 2000) || 2000);
    const allowXyz = req.body?.allow_xyz !== false;
    studio.loadPresetStep1(cap, allowXyz);
    res.json({ ok: true, state: studio.getLightState() });
  });

  app.post('/api/studio/step2_analyze', requireAuth, (req, res) => {
    const cap = Math.max(50, Number(req.body?.capital ?? 2000) || 2000);
    const allowXyz = req.body?.allow_xyz !== false;
    studio.startStep2Analyze(cap, allowXyz);
    res.json({ ok: true, state: studio.getLightState() });
  });

  app.post('/api/studio/add_custom', requireAuth, async (req, res) => {
    try {
      const addr = String(req.body?.address ?? '').trim();
      const cap = Math.max(50, Number(req.body?.capital ?? 2000) || 2000);
      const allowXyz = req.body?.allow_xyz !== false;
      const result = await studio.addCustomLeader(addr, cap, allowXyz);
      if (!result.ok) {
        res.status(400).json({ ok: false, error: result.error || '添加失败' });
        return;
      }
      res.json({ ok: true, state: studio.getLightState() });
    } catch (e) {
      res.status(500).json({
        ok: false,
        error: e instanceof Error ? e.message : '追加分析失败',
      });
    }
  });

  app.post('/api/studio/step3_optimize', requireAuth, (req, res) => {
    const selected = Array.isArray(req.body?.selected)
      ? req.body.selected.map((x: unknown) => String(x))
      : [];
    const cap = Math.max(50, Number(req.body?.capital ?? 2000) || 2000);
    const allowXyz = req.body?.allow_xyz !== false;
    studio.runStep3Optimize(selected, cap, allowXyz);
    res.json({ ok: true, state: studio.getLightState() });
  });

  app.post('/api/studio/select_portfolio', requireAuth, (req, res) => {
    const idx = Number(req.body?.idx ?? 0) || 0;
    studio.selectPortfolio(idx);
    res.json({ ok: true, state: studio.getLightState() });
  });

  app.post('/api/studio/reset', requireAuth, (_req, res) => {
    studio.reset();
    res.json({ ok: true, state: studio.getLightState() });
  });

  app.get('/api/studio/csv/:address', requireAuth, (req, res) => {
    const addr = String(req.params.address ?? '');
    const csvPath = studio.getCsvPathIfExists(addr);
    if (!csvPath) {
      res.status(404).json({ ok: false, error: '未找到该地址的 30 天成交记录文件，请先在第 2 步完成分析' });
      return;
    }
    res.download(csvPath, path.basename(csvPath));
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

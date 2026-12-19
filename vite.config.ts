import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { execFileSync } from 'node:child_process';
import fs from 'fs';
import path from 'path';
import {defineConfig} from 'vite';

function readGit(args: string[], fallback = ''): string {
  try {
    return execFileSync('git', args, {
      cwd: __dirname,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return fallback;
  }
}

function formatBeijingTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '未知';
  // Asia/Shanghai has no daylight-saving transitions; format deterministically.
  return new Date(ms + 8 * 3600_000).toISOString().slice(0, 19).replace('T', ' ');
}

function getAppBuildInfo() {
  const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, 'package.json'), 'utf8')) as {
    version?: string;
  };
  const commitFull =
    process.env.APP_COMMIT_SHA?.trim() || readGit(['rev-parse', 'HEAD'], 'unknown');
  const commitTimeIso =
    process.env.APP_COMMIT_TIME?.trim() || readGit(['show', '-s', '--format=%cI', 'HEAD']);
  const dirty =
    process.env.APP_BUILD_DIRTY === 'true' ||
    (process.env.APP_BUILD_DIRTY !== 'false' &&
      Boolean(readGit(['status', '--porcelain', '--untracked-files=no'])));
  const shortHash = commitFull === 'unknown' ? 'unknown' : commitFull.slice(0, 7);
  return {
    version: pkg.version || '0.0.0',
    commitFull,
    commitShort: dirty ? `${shortHash}-dirty` : shortHash,
    commitTimeIso,
    lastModified: formatBeijingTime(commitTimeIso),
    builtAt: new Date().toISOString(),
    dirty,
  };
}

export default defineConfig(() => {
  const buildInfo = getAppBuildInfo();
  return {
    define: {
      __APP_BUILD_INFO__: JSON.stringify(buildInfo),
    },
    plugins: [
      react(),
      tailwindcss(),
      // Copies src/assets into dist/ so root-relative URLs like
      // "/src/assets/images/..." (e.g. generate_image output) still resolve
      // in production builds. Do not remove.
      {
        name: 'copy-unbundled-src-assets',
        apply: 'build',
        closeBundle(error?: Error): void {
          if (error) {
            return;
          }
          const distDir = path.resolve(__dirname, 'dist');
          const srcAssets = path.resolve(__dirname, 'src/assets');
          const distAssets = path.resolve(distDir, 'src/assets');
          if (fs.existsSync(distDir) && fs.existsSync(srcAssets)) {
            fs.cpSync(srcAssets, distAssets, {recursive: true, force: true});
          }
        },
      },
    ],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});

import fs from 'node:fs';
import path from 'node:path';
import type { InfoClient } from '@nktkas/hyperliquid';
import type { RawFillInput } from '../engine/tradeReplay';

export interface StoredRawFill extends RawFillInput {
  feeToken: string;
  hash: string;
  twapId: number | null;
}

interface DiskFillCacheFile {
  version: 1;
  address: string;
  syncedAt: number;
  lastFillTime: number;
  fills: StoredRawFill[];
}

const FRESH_TTL_MS = 120_000;
const PAGE_LIMIT = 2000;
const MAX_PAGES_PER_SYNC = 60; // up to 120,000 fills per sync

function fillDedupKey(f: {
  tid?: number | string;
  oid?: number | string;
  time?: number;
  coin?: string;
  side?: string;
  sz?: number | string;
  px?: number | string;
}): string {
  return `${String(f.tid ?? '')}|${String(f.oid ?? '')}|${Number(f.time ?? 0)}|${String(
    f.coin ?? ''
  )}|${String(f.side ?? '')}|${String(f.sz ?? '')}|${String(f.px ?? '')}`;
}

function normalizeFill(raw: any): StoredRawFill | null {
  const time = Number(raw?.time ?? 0);
  const px = Number(raw?.px ?? 0);
  const sz = Math.abs(Number(raw?.sz ?? 0));
  if (!Number.isFinite(time) || time <= 0 || !(px > 0) || !(sz > 0)) {
    return null;
  }
  return {
    time,
    coin: String(raw?.coin ?? ''),
    side: raw?.side === 'B' ? 'B' : 'A',
    dir: String(raw?.dir ?? ''),
    px,
    sz,
    closedPnl: Number(raw?.closedPnl ?? 0) || 0,
    fee: Number(raw?.fee ?? 0) || 0,
    feeToken: String(raw?.feeToken ?? 'USDC'),
    crossed: Boolean(raw?.crossed),
    oid: Number(raw?.oid ?? 0),
    tid: raw?.tid ?? '',
    startPosition: Number(raw?.startPosition ?? 0) || 0,
    hash: String(raw?.hash ?? ''),
    twapId: raw?.twapId ?? null,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class LeaderFillsStore {
  private memoryCache = new Map<string, DiskFillCacheFile>();
  private inflightSyncs = new Map<string, Promise<StoredRawFill[]>>();
  private readonly cacheDir: string;

  constructor(cacheDir = path.resolve(process.cwd(), '.cache', 'hl_fills')) {
    this.cacheDir = cacheDir;
  }

  private getFilePath(address: string): string {
    const clean = address.toLowerCase().replace(/[^a-z0-9x]/g, '');
    return path.join(this.cacheDir, `${clean}.json`);
  }

  private readDiskCache(address: string): DiskFillCacheFile | null {
    const key = address.toLowerCase();
    const mem = this.memoryCache.get(key);
    if (mem) return mem;

    const fp = this.getFilePath(key);
    if (!fs.existsSync(fp)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(fp, 'utf8')) as DiskFillCacheFile;
      if (parsed && parsed.version === 1 && Array.isArray(parsed.fills)) {
        this.memoryCache.set(key, parsed);
        return parsed;
      }
    } catch {
      // ignore corrupted cache and re-sync cleanly
    }
    return null;
  }

  private writeDiskCache(address: string, payload: DiskFillCacheFile): void {
    const key = address.toLowerCase();
    this.memoryCache.set(key, payload);
    try {
      fs.mkdirSync(this.cacheDir, { recursive: true });
      const fp = this.getFilePath(key);
      const tmp = `${fp}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(payload), 'utf8');
      fs.renameSync(tmp, fp);
    } catch (err) {
      console.error(`Failed to write fills cache for ${key}:`, err);
    }
  }

  public async syncLeaderFullFills(
    infoClient: InfoClient,
    address: string,
    options?: {
      forceFullResync?: boolean;
      maxWaitFreshMs?: number;
    }
  ): Promise<{
    fills: StoredRawFill[];
    syncedAt: number;
    incrementalAdded: number;
    fromCache: boolean;
  }> {
    const key = address.toLowerCase();
    const forceFull = Boolean(options?.forceFullResync);
    const freshTtl = options?.maxWaitFreshMs ?? FRESH_TTL_MS;

    const existing = forceFull ? null : this.readDiskCache(key);
    const now = Date.now();
    if (existing && !forceFull && now - existing.syncedAt < freshTtl && existing.fills.length > 0) {
      return {
        fills: existing.fills,
        syncedAt: existing.syncedAt,
        incrementalAdded: 0,
        fromCache: true,
      };
    }

    let pending = this.inflightSyncs.get(key);
    let incrementalAdded = 0;
    if (!pending) {
      pending = (async () => {
        const baseFills: StoredRawFill[] = existing ? [...existing.fills] : [];
        const seen = new Set<string>(baseFills.map((f) => fillDedupKey(f)));

        // Re-scan slightly before lastFillTime to never miss same-millisecond siblings
        let curStart = existing && existing.lastFillTime > 0 ? Math.max(0, existing.lastFillTime - 2000) : 0;
        const endTime = Date.now() + 60_000;
        let pages = 0;

        while (pages < MAX_PAGES_PER_SYNC) {
          pages += 1;
          let rawPage: any[] | null = null;

          for (let attempt = 0; attempt < 4; attempt++) {
            try {
              const res = await infoClient.userFillsByTime({
                user: address,
                startTime: curStart,
                endTime,
                aggregateByTime: false,
              });
              rawPage = Array.isArray(res) ? res : [];
              break;
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              const backoffMs = msg.includes('429') ? 1600 * (attempt + 1) : 600 * (attempt + 1);
              if (attempt === 3) {
                // If we already have cached history and incremental hit rate limit, preserve existing data gracefully
                if (baseFills.length > 0) {
                  rawPage = null;
                  break;
                }
                throw err;
              }
              await sleep(backoffMs);
            }
          }

          if (!rawPage || rawPage.length === 0) break;

          let addedThisPage = 0;
          let maxTsInPage = curStart;
          for (const item of rawPage) {
            const norm = normalizeFill(item);
            if (!norm) continue;
            if (norm.time > maxTsInPage) maxTsInPage = norm.time;
            const k = fillDedupKey(norm);
            if (!seen.has(k)) {
              seen.add(k);
              baseFills.push(norm);
              addedThisPage += 1;
              incrementalAdded += 1;
            }
          }

          if (rawPage.length < PAGE_LIMIT) {
            break;
          }

          if (addedThisPage === 0) {
            // Advance past stalled timestamp if >2000 fills share identical ms
            curStart = maxTsInPage + 1;
          } else {
            curStart = maxTsInPage;
          }

          await sleep(110);
        }

        baseFills.sort((a, b) => a.time - b.time);
        const lastFillTime = baseFills.length > 0 ? baseFills[baseFills.length - 1].time : 0;
        this.writeDiskCache(key, {
          version: 1,
          address: key,
          syncedAt: Date.now(),
          lastFillTime,
          fills: baseFills,
        });
        return baseFills;
      })();

      this.inflightSyncs.set(key, pending);
      try {
        await pending;
      } finally {
        this.inflightSyncs.delete(key);
      }
    } else {
      await pending;
    }

    const latest = this.readDiskCache(key);
    return {
      fills: latest?.fills ?? [],
      syncedAt: latest?.syncedAt ?? Date.now(),
      incrementalAdded,
      fromCache: false,
    };
  }

  public getCachedFills(address: string): StoredRawFill[] {
    const cached = this.readDiskCache(address.toLowerCase());
    return cached?.fills ?? [];
  }
}

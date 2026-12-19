import fs from 'node:fs';
import path from 'node:path';
import type { CopyAuditRecord } from '../engine/auditLogger';
import type { DailyReportData } from '../engine/dailyReport';

const DEFAULT_AUDIT_DIR = path.resolve(process.cwd(), '.cache');

const MAX_MEMORY_RECORDS = 15_000;
const MAX_RUNTIME_LOG_BYTES = 8 * 1024 * 1024; // 8 MB soft trim threshold
const MAX_DAILY_REPORTS = 60;

export class CopyAuditStore {
  private readonly auditDir: string;
  private readonly auditJsonlPath: string;
  private readonly runtimeLogPath: string;
  private readonly dailyReportsPath: string;
  private records: CopyAuditRecord[] = [];
  private nextSeq = 1;
  private loaded = false;

  constructor(baseDir = DEFAULT_AUDIT_DIR) {
    this.auditDir = baseDir;
    this.auditJsonlPath = path.join(baseDir, 'copy_audit_records.jsonl');
    this.runtimeLogPath = path.join(baseDir, 'runtime_logs.log');
    this.dailyReportsPath = path.join(baseDir, 'daily_reports.json');
  }

  private ensureDir(): void {
    if (!fs.existsSync(this.auditDir)) {
      fs.mkdirSync(this.auditDir, { recursive: true });
    }
  }

  public init(): void {
    if (this.loaded) return;
    this.loaded = true;
    try {
      this.ensureDir();
      if (fs.existsSync(this.auditJsonlPath)) {
        const content = fs.readFileSync(this.auditJsonlPath, 'utf8');
        const lines = content.split('\n').filter((l) => l.trim().length > 0);
        const parsed: CopyAuditRecord[] = [];
        for (const line of lines) {
          try {
            const obj = JSON.parse(line) as CopyAuditRecord;
            if (obj && typeof obj.id === 'string' && typeof obj.coin === 'string') {
              parsed.push(obj);
              if (typeof obj.seq === 'number' && obj.seq >= this.nextSeq) {
                this.nextSeq = obj.seq + 1;
              }
            }
          } catch {
            // skip malformed line
          }
        }
        this.records =
          parsed.length > MAX_MEMORY_RECORDS
            ? parsed.slice(parsed.length - MAX_MEMORY_RECORDS)
            : parsed;
      }
    } catch {
      this.records = [];
    }
  }

  public allocateSeq(): number {
    this.init();
    const seq = this.nextSeq;
    this.nextSeq += 1;
    return seq;
  }

  public appendRecord(record: CopyAuditRecord): void {
    this.init();
    this.records.push(record);
    if (this.records.length > MAX_MEMORY_RECORDS) {
      this.records.shift();
    }
    try {
      this.ensureDir();
      fs.appendFileSync(this.auditJsonlPath, JSON.stringify(record) + '\n', 'utf8');
    } catch {
      // ignore disk write issues in read-only containers
    }
  }

  public getAllRecords(): CopyAuditRecord[] {
    this.init();
    return this.records;
  }

  public getRawJsonl(): string {
    this.init();
    try {
      if (fs.existsSync(this.auditJsonlPath)) {
        return fs.readFileSync(this.auditJsonlPath, 'utf8');
      }
    } catch {
      // fallback to memory
    }
    return this.records.map((r) => JSON.stringify(r)).join('\n');
  }

  public clearAuditRecords(): void {
    this.init();
    this.records = [];
    this.nextSeq = 1;
    try {
      if (fs.existsSync(this.auditJsonlPath)) {
        fs.writeFileSync(this.auditJsonlPath, '', 'utf8');
      }
    } catch {
      // ignore
    }
  }

  public appendRuntimeLogLine(line: string): void {
    try {
      this.ensureDir();
      if (fs.existsSync(this.runtimeLogPath)) {
        const stat = fs.statSync(this.runtimeLogPath);
        if (stat.size > MAX_RUNTIME_LOG_BYTES) {
          const prev = fs.readFileSync(this.runtimeLogPath, 'utf8');
          const lines = prev.split('\n');
          const kept = lines.slice(Math.max(0, lines.length - 8000)).join('\n');
          fs.writeFileSync(this.runtimeLogPath, kept + '\n', 'utf8');
        }
      }
      fs.appendFileSync(this.runtimeLogPath, line + '\n', 'utf8');
    } catch {
      // ignore
    }
  }

  public readRuntimeLogTail(limit = 300): string[] {
    try {
      if (!fs.existsSync(this.runtimeLogPath)) return [];
      const content = fs.readFileSync(this.runtimeLogPath, 'utf8');
      const lines = content.split('\n').filter((l) => l.length > 0);
      return lines.slice(Math.max(0, lines.length - limit));
    } catch {
      return [];
    }
  }

  public getFullRuntimeLogText(): string {
    try {
      if (fs.existsSync(this.runtimeLogPath)) {
        return fs.readFileSync(this.runtimeLogPath, 'utf8');
      }
    } catch {
      // ignore
    }
    return '';
  }

  public saveDailyReport(report: DailyReportData): void {
    try {
      this.ensureDir();
      const existing = this.getDailyReports().filter((r) => r.id !== report.id);
      const next = [report, ...existing]
        .sort((a, b) => b.createdAtMs - a.createdAtMs)
        .slice(0, MAX_DAILY_REPORTS);
      const tmp = `${this.dailyReportsPath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
      fs.renameSync(tmp, this.dailyReportsPath);
    } catch {
      // ignore disk write issues in read-only containers
    }
  }

  public getDailyReports(): DailyReportData[] {
    try {
      if (!fs.existsSync(this.dailyReportsPath)) return [];
      const parsed = JSON.parse(fs.readFileSync(this.dailyReportsPath, 'utf8'));
      if (!Array.isArray(parsed)) return [];
      return (parsed as DailyReportData[]).sort((a, b) => b.createdAtMs - a.createdAtMs);
    } catch {
      return [];
    }
  }
}

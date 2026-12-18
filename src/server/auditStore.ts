import fs from 'node:fs';
import path from 'node:path';
import type { CopyAuditRecord } from '../engine/auditLogger';

const AUDIT_DIR = path.resolve(process.cwd(), '.cache');
const AUDIT_JSONL_PATH = path.join(AUDIT_DIR, 'copy_audit_records.jsonl');
const RUNTIME_LOG_PATH = path.join(AUDIT_DIR, 'runtime_logs.log');

const MAX_MEMORY_RECORDS = 15_000;
const MAX_RUNTIME_LOG_BYTES = 8 * 1024 * 1024; // 8 MB soft trim threshold

export class CopyAuditStore {
  private records: CopyAuditRecord[] = [];
  private nextSeq = 1;
  private loaded = false;

  private ensureDir(): void {
    if (!fs.existsSync(AUDIT_DIR)) {
      fs.mkdirSync(AUDIT_DIR, { recursive: true });
    }
  }

  public init(): void {
    if (this.loaded) return;
    this.loaded = true;
    try {
      this.ensureDir();
      if (fs.existsSync(AUDIT_JSONL_PATH)) {
        const content = fs.readFileSync(AUDIT_JSONL_PATH, 'utf8');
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
      fs.appendFileSync(AUDIT_JSONL_PATH, JSON.stringify(record) + '\n', 'utf8');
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
      if (fs.existsSync(AUDIT_JSONL_PATH)) {
        return fs.readFileSync(AUDIT_JSONL_PATH, 'utf8');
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
      if (fs.existsSync(AUDIT_JSONL_PATH)) {
        fs.writeFileSync(AUDIT_JSONL_PATH, '', 'utf8');
      }
    } catch {
      // ignore
    }
  }

  public appendRuntimeLogLine(line: string): void {
    try {
      this.ensureDir();
      if (fs.existsSync(RUNTIME_LOG_PATH)) {
        const stat = fs.statSync(RUNTIME_LOG_PATH);
        if (stat.size > MAX_RUNTIME_LOG_BYTES) {
          const prev = fs.readFileSync(RUNTIME_LOG_PATH, 'utf8');
          const lines = prev.split('\n');
          const kept = lines.slice(Math.max(0, lines.length - 8000)).join('\n');
          fs.writeFileSync(RUNTIME_LOG_PATH, kept + '\n', 'utf8');
        }
      }
      fs.appendFileSync(RUNTIME_LOG_PATH, line + '\n', 'utf8');
    } catch {
      // ignore
    }
  }

  public readRuntimeLogTail(limit = 300): string[] {
    try {
      if (!fs.existsSync(RUNTIME_LOG_PATH)) return [];
      const content = fs.readFileSync(RUNTIME_LOG_PATH, 'utf8');
      const lines = content.split('\n').filter((l) => l.length > 0);
      return lines.slice(Math.max(0, lines.length - limit));
    } catch {
      return [];
    }
  }

  public getFullRuntimeLogText(): string {
    try {
      if (fs.existsSync(RUNTIME_LOG_PATH)) {
        return fs.readFileSync(RUNTIME_LOG_PATH, 'utf8');
      }
    } catch {
      // ignore
    }
    return '';
  }
}

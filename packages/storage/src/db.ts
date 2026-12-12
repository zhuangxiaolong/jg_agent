import { DatabaseSync, type SQLInputValue as SqlValue } from 'node:sqlite';
import { existsSync, mkdirSync, renameSync, unlinkSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

export type { SqlValue };

export class Database extends DatabaseSync {
  run(query: string, params?: SqlValue[]): void {
    if (params) this.prepare(query).run(...params);
    else this.exec(query);
  }

  getRowsModified(): number {
    return Number(this.prepare('SELECT changes() AS n').get()!.n);
  }
}

/** 统一的 SQLite 连接封装，供各领域 Repository 共享同一事务与连接实例。 */
export class StorageDb {
  private closed = false;

  constructor(readonly raw: Database, readonly filePath: string) {}

  assertOpen(): void {
    if (this.closed) throw new Error('本地数据库已关闭。');
  }

  run(query: string, params?: SqlValue[]): void {
    this.assertOpen();
    this.raw.run(query, params);
  }

  exec(query: string): void {
    this.assertOpen();
    this.raw.exec(query);
  }

  prepare(query: string) {
    this.assertOpen();
    return this.raw.prepare(query);
  }

  getRowsModified(): number {
    this.assertOpen();
    return this.raw.getRowsModified();
  }

  rows<T>(query: string, params: SqlValue[] = []): T[] {
    this.assertOpen();
    return this.raw.prepare(query).all(...params).map(row => JSON.parse(String(row.value)) as T);
  }

  records<T extends Record<string, unknown>>(query: string, params: SqlValue[] = []): T[] {
    this.assertOpen();
    return this.raw.prepare(query).all(...params) as T[];
  }

  transaction(action: () => void): void {
    this.assertOpen();
    this.raw.exec('BEGIN IMMEDIATE');
    try {
      action();
      this.raw.exec('COMMIT');
    } catch (error) {
      if (this.raw.isTransaction) this.raw.exec('ROLLBACK');
      throw error;
    }
  }

  contextRevision(): string {
    const changes = this.records<{ version: number }>('SELECT total_changes() AS version')[0].version;
    const other = this.records<{ data_version: number }>('PRAGMA data_version')[0].data_version;
    return changes + ':' + other;
  }

  backup(destination: string): void {
    this.assertOpen();
    if (resolve(destination) === this.filePath) throw new Error('备份文件不能覆盖正在使用的数据库。');
    mkdirSync(dirname(resolve(destination)), { recursive: true });
    const temporary = `${resolve(destination)}.${randomUUID()}.tmp`;
    try {
      this.raw.prepare('VACUUM INTO ?').run(temporary);
      renameSync(temporary, resolve(destination));
    } finally {
      if (existsSync(temporary)) unlinkSync(temporary);
    }
  }

  close(): void {
    if (!this.closed) {
      this.raw.close();
      this.closed = true;
    }
  }
}

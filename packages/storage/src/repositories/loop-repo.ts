import type { LoopRun, LoopRunListFilter, LoopTemplate } from '../../../domain/src/loop';
import type { SqlValue, StorageDb } from '../db';

/** LOOP 模板与运行实例存储仓储。 */
export class LoopRepository {
  constructor(private readonly db: StorageDb) {}

  listLoopTemplates(): LoopTemplate[] {
    return this.db.rows<LoopTemplate>('SELECT value FROM loop_templates ORDER BY builtin DESC, updated_at DESC, id');
  }

  getLoopTemplate(id: string): LoopTemplate | undefined {
    return this.db.rows<LoopTemplate>('SELECT value FROM loop_templates WHERE id = ?', [id])[0];
  }

  saveLoopTemplate(template: LoopTemplate): void {
    this.db.run(
      'INSERT OR REPLACE INTO loop_templates(id, category, builtin, updated_at, value) VALUES (?, ?, ?, ?, ?)',
      [template.id, template.category, template.builtin ? 1 : 0, template.updatedAt, JSON.stringify(template)],
    );
  }

  deleteLoopTemplate(id: string): void {
    this.db.run('DELETE FROM loop_templates WHERE id = ? AND builtin = 0', [id]);
  }

  listLoopRuns(filter: LoopRunListFilter = {}): LoopRun[] {
    const clauses: string[] = [];
    const params: SqlValue[] = [];
    if (filter.projectId) {
      clauses.push('project_id = ?');
      params.push(filter.projectId);
    }
    if (filter.status) {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    if (filter.workMode) {
      clauses.push('work_mode = ?');
      params.push(filter.workMode);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    return this.db.rows<LoopRun>(`SELECT value FROM loop_runs ${where} ORDER BY updated_at DESC, created_at DESC`, params);
  }

  getLoopRun(id: string): LoopRun | undefined {
    return this.db.rows<LoopRun>('SELECT value FROM loop_runs WHERE id = ?', [id])[0];
  }

  saveLoopRun(run: LoopRun): void {
    this.db.run(
      'INSERT OR REPLACE INTO loop_runs(id, template_id, project_id, work_mode, status, created_at, updated_at, value) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [run.id, run.templateId, run.projectId ?? null, run.workMode, run.status, run.createdAt, run.updatedAt, JSON.stringify(run)],
    );
  }

  deleteLoopRun(id: string): void {
    this.db.run('DELETE FROM loop_runs WHERE id = ?', [id]);
  }
}

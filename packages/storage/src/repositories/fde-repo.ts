import type { FdeEvidenceSnapshot } from '../../../domain/src/fde';
import { createEmptyEnvironmentVault, type ProjectEnvironmentVault } from '../../../domain/src/environment-vault';
import type { StorageDb } from '../db';

/** FDE 四级证据持久化与项目环境保险箱仓储。 */
export class FdeRepository {
  constructor(private readonly db: StorageDb) {}

  getFdeEvidence(sessionId: string): FdeEvidenceSnapshot | undefined {
    return this.db.rows<FdeEvidenceSnapshot>(
      'SELECT value FROM fde_evidence_records WHERE session_id = ?',
      [sessionId],
    )[0];
  }

  saveFdeEvidence(snapshot: FdeEvidenceSnapshot): FdeEvidenceSnapshot {
    const record: FdeEvidenceSnapshot = {
      ...snapshot,
      updatedAt: new Date().toISOString(),
    };
    this.db.run(
      `INSERT INTO fde_evidence_records(session_id, project_id, updated_at, value)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         project_id = excluded.project_id,
         updated_at = excluded.updated_at,
         value = excluded.value`,
      [record.sessionId, record.projectId ?? null, record.updatedAt, JSON.stringify(record)],
    );
    return record;
  }

  getEnvironmentVault(projectId: string): ProjectEnvironmentVault {
    return this.db.rows<ProjectEnvironmentVault>(
      'SELECT value FROM project_environment_vaults WHERE project_id = ?',
      [projectId],
    )[0] ?? createEmptyEnvironmentVault(projectId);
  }

  saveEnvironmentVault(vault: ProjectEnvironmentVault): ProjectEnvironmentVault {
    const normalized: ProjectEnvironmentVault = {
      projectId: vault.projectId,
      databases: (vault.databases ?? []).map(db => ({
        ...db,
        // 正式库强制只读，防止配置误操作绕过生产写保护。
        readonly: db.env === 'production' ? true : Boolean(db.readonly),
        maxRows: Math.max(1, Math.min(2000, Math.floor(db.maxRows || 200))),
        timeoutMs: Math.max(1000, Math.min(120000, Math.floor(db.timeoutMs || 15000))),
      })),
      apis: vault.apis ?? [],
      updatedAt: new Date().toISOString(),
    };
    this.db.run(
      `INSERT INTO project_environment_vaults(project_id, updated_at, value)
       VALUES (?, ?, ?)
       ON CONFLICT(project_id) DO UPDATE SET
         updated_at = excluded.updated_at,
         value = excluded.value`,
      [normalized.projectId, normalized.updatedAt, JSON.stringify(normalized)],
    );
    return normalized;
  }
}

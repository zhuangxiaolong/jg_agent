import { randomUUID } from 'node:crypto';
import { executionStatusOf, reconcileTaskStates } from '../../agent-orchestrator/src';
import type { ExpertComparison, ExpertRun } from '../../domain/src/expert';
import type { AgentEvent, AgentTask, ProviderProfile, ProviderSettings, Session } from '../../domain/src/index';
import { builtinProfiles } from '../../expert-engine/src';
import { benchmarkCases } from '../../expert-engine/src/cases';
import type { StorageDb } from './db';
import { backfillContextFts, ensureContextFtsTable } from './context-fts';
import type { EngineeringRepository } from './repositories/engineering-repo';
import { LEGACY_PROVIDER_ID, normalizeSession } from './validators';

export const SCHEMA_VERSION = 37;

/** 执行从历史版本（v0~v30）到当前 Schema 版本的增量原地迁移。 */
export function runMigrations(db: StorageDb, version: number): void {
  if (version === 0) {
    db.transaction(() => {
      db.run(`
        CREATE TABLE projects (id TEXT PRIMARY KEY, path TEXT UNIQUE NOT NULL, value TEXT NOT NULL);
        CREATE TABLE sessions (id TEXT PRIMARY KEY, project_id TEXT REFERENCES projects(id), created_at TEXT NOT NULL, value TEXT NOT NULL);
        CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, session_id TEXT NOT NULL REFERENCES sessions(id), value TEXT NOT NULL);
        CREATE INDEX events_session ON events(session_id, seq);
        CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        PRAGMA user_version = 1;
      `);
    });
  }
  if (version <= 1) {
    db.transaction(() => {
      db.run(`
        CREATE TABLE model_providers (id TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE documents (id TEXT PRIMARY KEY, kind TEXT NOT NULL, created_at TEXT NOT NULL, value TEXT NOT NULL);
        CREATE TABLE memories (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, value TEXT NOT NULL);
        PRAGMA user_version = 2;
      `);
      const legacy = db.rows<ProviderSettings>('SELECT value FROM settings WHERE key = ?', ['provider'])[0] ?? { baseUrl: '', model: '', hasKey: false };
      if (legacy.baseUrl && legacy.model) {
        const profile: ProviderProfile = { id: LEGACY_PROVIDER_ID, name: '原有模型服务', baseUrl: legacy.baseUrl, models: [legacy.model], hasKey: legacy.hasKey };
        db.run('INSERT INTO model_providers(id, value) VALUES (?, ?)', [profile.id, JSON.stringify(profile)]);
      }
    });
  }
  if (version <= 2) {
    db.transaction(() => {
      db.run(`
        CREATE TABLE wecom_targets (id TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE wecom_deliveries (id TEXT PRIMARY KEY, idempotency_key TEXT UNIQUE NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, value TEXT NOT NULL);
        CREATE INDEX wecom_deliveries_created ON wecom_deliveries(created_at DESC);
        PRAGMA user_version = 3;
      `);
    });
  }
  if (version <= 3) {
    db.transaction(() => {
      db.run(`
        CREATE TABLE workspaces (id TEXT PRIMARY KEY, value TEXT NOT NULL);
        PRAGMA user_version = 4;
      `);
    });
  }
  if (version <= 4) {
    // SQLite 不能直接修改列的 NOT NULL 约束；同时重建 events 保留其外键和历史序号。
    // 迁移前暂时关闭外键检查，事务完成后立即恢复。
    db.run('PRAGMA foreign_keys = OFF');
    try {
      db.transaction(() => {
        db.run(`
          CREATE TABLE sessions_v5 (id TEXT PRIMARY KEY, project_id TEXT REFERENCES projects(id), created_at TEXT NOT NULL, value TEXT NOT NULL);
          INSERT INTO sessions_v5(id, project_id, created_at, value) SELECT id, project_id, created_at, value FROM sessions;
          CREATE TABLE events_v5 (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, session_id TEXT NOT NULL REFERENCES sessions_v5(id), value TEXT NOT NULL);
          INSERT INTO events_v5(seq, id, session_id, value) SELECT seq, id, session_id, value FROM events;
          DROP TABLE events;
          DROP TABLE sessions;
          ALTER TABLE sessions_v5 RENAME TO sessions;
          ALTER TABLE events_v5 RENAME TO events;
          CREATE INDEX events_session ON events(session_id, seq);
          PRAGMA user_version = 5;
        `);
      });
    } finally {
      db.run('PRAGMA foreign_keys = ON');
    }
  }
  if (version <= 5) {
    db.transaction(() => {
      db.run(`
        CREATE TABLE plugins (id TEXT PRIMARY KEY, name TEXT NOT NULL, version TEXT NOT NULL, status TEXT NOT NULL, trust_status TEXT NOT NULL, enabled INTEGER NOT NULL, content_hash TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, value TEXT NOT NULL);
        CREATE TABLE plugin_versions (id TEXT PRIMARY KEY, plugin_id TEXT NOT NULL REFERENCES plugins(id) ON DELETE CASCADE, version TEXT NOT NULL, installed_at TEXT NOT NULL, is_active INTEGER NOT NULL, value TEXT NOT NULL);
        CREATE INDEX plugin_versions_plugin ON plugin_versions(plugin_id, installed_at DESC);
        CREATE UNIQUE INDEX plugin_versions_one_active ON plugin_versions(plugin_id) WHERE is_active = 1;
        CREATE TABLE plugin_skills (id TEXT PRIMARY KEY, plugin_id TEXT NOT NULL REFERENCES plugins(id) ON DELETE CASCADE, name TEXT NOT NULL, enabled INTEGER NOT NULL, value TEXT NOT NULL);
        CREATE INDEX plugin_skills_plugin ON plugin_skills(plugin_id, name);
        CREATE TABLE plugin_mcp_servers (id TEXT PRIMARY KEY, plugin_id TEXT NOT NULL REFERENCES plugins(id) ON DELETE CASCADE, server_name TEXT NOT NULL, transport TEXT NOT NULL, enabled INTEGER NOT NULL, health_status TEXT NOT NULL, value TEXT NOT NULL);
        CREATE INDEX plugin_mcp_servers_plugin ON plugin_mcp_servers(plugin_id, server_name);
        CREATE TABLE runtime_plugin_bindings (id TEXT PRIMARY KEY, plugin_id TEXT NOT NULL REFERENCES plugins(id) ON DELETE CASCADE, runtime_kind TEXT NOT NULL, profile_id TEXT NOT NULL, install_state TEXT NOT NULL, value TEXT NOT NULL);
        CREATE UNIQUE INDEX runtime_plugin_binding_scope ON runtime_plugin_bindings(plugin_id, runtime_kind, profile_id);
        CREATE TABLE session_plugin_snapshots (session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE, profile_id TEXT NOT NULL, created_at TEXT NOT NULL, value TEXT NOT NULL);
        CREATE TABLE plugin_audit_logs (id TEXT PRIMARY KEY, action TEXT NOT NULL, plugin_id TEXT REFERENCES plugins(id) ON DELETE SET NULL, runtime_kind TEXT, result TEXT NOT NULL, created_at TEXT NOT NULL, value TEXT NOT NULL);
        CREATE INDEX plugin_audit_created ON plugin_audit_logs(created_at DESC);
        CREATE INDEX plugin_audit_plugin ON plugin_audit_logs(plugin_id, created_at DESC);
        PRAGMA user_version = 6;
      `);
    });
  }
  if (version <= 6) {
    db.transaction(() => {
      db.run(`
        CREATE TABLE agent_tasks (id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, project_id TEXT REFERENCES projects(id), status TEXT NOT NULL, created_at TEXT NOT NULL, value TEXT NOT NULL);
        CREATE INDEX agent_tasks_session ON agent_tasks(session_id, created_at, id);
        PRAGMA user_version = 7;
      `);
    });
  }
  if (version <= 7) {
    db.transaction(() => {
      db.run(`
        CREATE TABLE agent_task_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, task_id TEXT NOT NULL REFERENCES agent_tasks(id) ON DELETE CASCADE, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, created_at TEXT NOT NULL, value TEXT NOT NULL);
        CREATE INDEX agent_task_events_task ON agent_task_events(task_id, seq);
        PRAGMA user_version = 8;
      `);
    });
  }
  if (version <= 8) {
    db.transaction(() => {
      db.run(`
        CREATE TABLE agent_task_contracts (task_id TEXT NOT NULL, session_id TEXT NOT NULL, version INTEGER NOT NULL, content_hash TEXT NOT NULL, created_at TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(task_id, version));
        CREATE INDEX agent_task_contracts_session ON agent_task_contracts(session_id, task_id, version);
        CREATE TABLE agent_task_lifecycle_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, task_id TEXT NOT NULL, session_id TEXT NOT NULL, aggregate_version INTEGER NOT NULL, previous_hash TEXT NOT NULL, content_hash TEXT NOT NULL, created_at TEXT NOT NULL, value TEXT NOT NULL);
        CREATE INDEX agent_task_lifecycle_task ON agent_task_lifecycle_events(session_id, task_id, seq);
        CREATE TABLE agent_task_evidence (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, session_id TEXT NOT NULL, content_hash TEXT NOT NULL, created_at TEXT NOT NULL, value TEXT NOT NULL);
        CREATE INDEX agent_task_evidence_task ON agent_task_evidence(session_id, task_id, created_at);
        CREATE TABLE verification_executions (run_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, project_id TEXT, record_hash TEXT NOT NULL, manifest_hash TEXT NOT NULL, created_at TEXT NOT NULL, value TEXT NOT NULL);
        CREATE INDEX verification_executions_session ON verification_executions(session_id, created_at);
        PRAGMA user_version = 9;
      `);
    });
  }
  if (version <= 9) {
    db.transaction(() => {
      db.run(`
        CREATE TRIGGER agent_task_contracts_no_update BEFORE UPDATE ON agent_task_contracts BEGIN SELECT RAISE(ABORT, 'task contracts are append-only'); END;
        CREATE TRIGGER agent_task_contracts_no_delete BEFORE DELETE ON agent_task_contracts BEGIN SELECT RAISE(ABORT, 'task contracts are append-only'); END;
        CREATE TRIGGER agent_task_lifecycle_no_update BEFORE UPDATE ON agent_task_lifecycle_events BEGIN SELECT RAISE(ABORT, 'task lifecycle events are append-only'); END;
        CREATE TRIGGER agent_task_lifecycle_no_delete BEFORE DELETE ON agent_task_lifecycle_events BEGIN SELECT RAISE(ABORT, 'task lifecycle events are append-only'); END;
        CREATE TRIGGER agent_task_evidence_no_update BEFORE UPDATE ON agent_task_evidence BEGIN SELECT RAISE(ABORT, 'task evidence is append-only'); END;
        CREATE TRIGGER agent_task_evidence_no_delete BEFORE DELETE ON agent_task_evidence BEGIN SELECT RAISE(ABORT, 'task evidence is append-only'); END;
        CREATE TRIGGER verification_executions_no_update BEFORE UPDATE ON verification_executions BEGIN SELECT RAISE(ABORT, 'verification executions are append-only'); END;
        CREATE TRIGGER verification_executions_no_delete BEFORE DELETE ON verification_executions BEGIN SELECT RAISE(ABORT, 'verification executions are append-only'); END;
        PRAGMA user_version = 10;
      `);
    });
  }
  if (version <= 10) {
    db.transaction(() => {
      db.run('PRAGMA user_version = 11;');
    });
  }
  if (version <= 11) {
    db.transaction(() => {
      db.run(`
        CREATE TABLE IF NOT EXISTS project_workspace_contexts (id TEXT PRIMARY KEY, status TEXT NOT NULL, updated_at TEXT NOT NULL, value TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS project_workspace_contexts_status ON project_workspace_contexts(status, updated_at DESC);
        CREATE TABLE IF NOT EXISTS project_resource_links (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, status TEXT NOT NULL, linked_at TEXT NOT NULL, value TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS project_resource_links_project ON project_resource_links(project_id, status, linked_at DESC);
        CREATE TABLE IF NOT EXISTS project_facts (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, status TEXT NOT NULL, updated_at TEXT NOT NULL, value TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS project_facts_project ON project_facts(project_id, status, updated_at DESC);
        CREATE TABLE IF NOT EXISTS project_decisions (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, status TEXT NOT NULL, updated_at TEXT NOT NULL, value TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS project_decisions_project ON project_decisions(project_id, status, updated_at DESC);
        CREATE TABLE IF NOT EXISTS project_context_snapshots (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, created_at TEXT NOT NULL, value TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS project_context_snapshots_project ON project_context_snapshots(project_id, created_at DESC);
        CREATE TABLE IF NOT EXISTS mapping_jobs (id TEXT PRIMARY KEY, project_id TEXT, status TEXT NOT NULL, updated_at TEXT NOT NULL, value TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS mapping_jobs_project ON mapping_jobs(project_id, updated_at DESC);
        CREATE TABLE IF NOT EXISTS mapping_rule_sets (id TEXT PRIMARY KEY, project_id TEXT, status TEXT NOT NULL, created_at TEXT NOT NULL, value TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS mapping_rule_sets_project ON mapping_rule_sets(project_id, created_at DESC);
        CREATE TABLE IF NOT EXISTS mapping_runs (id TEXT PRIMARY KEY, job_id TEXT NOT NULL, status TEXT NOT NULL, started_at TEXT NOT NULL, value TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS mapping_runs_job ON mapping_runs(job_id, started_at DESC);
        CREATE TABLE IF NOT EXISTS mapping_validation_issues (id TEXT PRIMARY KEY, mapping_run_id TEXT NOT NULL, severity TEXT NOT NULL, status TEXT NOT NULL, value TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS mapping_validation_issues_run ON mapping_validation_issues(mapping_run_id, severity, status);
        CREATE TABLE IF NOT EXISTS task_plans (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, project_id TEXT, revision INTEGER NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, value TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS task_plans_task ON task_plans(task_id, revision DESC);
        CREATE TABLE IF NOT EXISTS task_plan_steps (id TEXT PRIMARY KEY, plan_id TEXT NOT NULL, step_order INTEGER NOT NULL, status TEXT NOT NULL, value TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS task_plan_steps_plan ON task_plan_steps(plan_id, step_order, id);
        CREATE TABLE IF NOT EXISTS task_checkpoints (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, plan_id TEXT NOT NULL, created_at TEXT NOT NULL, recovery_status TEXT NOT NULL, value TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS task_checkpoints_task ON task_checkpoints(task_id, created_at DESC);
        CREATE TABLE IF NOT EXISTS impact_reports (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, project_id TEXT, status TEXT NOT NULL, created_at TEXT NOT NULL, value TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS impact_reports_task ON impact_reports(task_id, created_at DESC);
        CREATE TABLE IF NOT EXISTS review_runs (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, project_id TEXT, diff_fingerprint TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, value TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS review_runs_task ON review_runs(task_id, created_at DESC);
        CREATE TABLE IF NOT EXISTS review_findings (id TEXT PRIMARY KEY, review_run_id TEXT NOT NULL, fingerprint TEXT NOT NULL, severity TEXT NOT NULL, status TEXT NOT NULL, value TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS review_findings_run ON review_findings(review_run_id, severity, status);
        CREATE TABLE IF NOT EXISTS delivery_packages (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, project_id TEXT, status TEXT NOT NULL, created_at TEXT NOT NULL, value TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS delivery_packages_task ON delivery_packages(task_id, created_at DESC);
        CREATE TABLE IF NOT EXISTS jira_writeback_records (id TEXT PRIMARY KEY, jira_key TEXT NOT NULL, operation TEXT NOT NULL, result_status TEXT NOT NULL, created_at TEXT NOT NULL, value TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS jira_writeback_records_issue ON jira_writeback_records(jira_key, created_at DESC);
        PRAGMA user_version = 12;
      `);
    });
  }
  if (version <= 12) {
    db.transaction(() => {
      db.run(`
        CREATE TABLE IF NOT EXISTS skill_scopes (skill_id TEXT PRIMARY KEY REFERENCES plugin_skills(id) ON DELETE CASCADE, scope TEXT NOT NULL, project_id TEXT, updated_at TEXT NOT NULL, value TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS skill_scopes_project ON skill_scopes(scope, project_id);
        CREATE TABLE IF NOT EXISTS skill_usage_events (id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, turn_id TEXT NOT NULL, skill_id TEXT NOT NULL, plugin_id TEXT NOT NULL, event_type TEXT NOT NULL, created_at TEXT NOT NULL, value TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS skill_usage_events_session ON skill_usage_events(session_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS skill_usage_events_skill ON skill_usage_events(skill_id, created_at DESC);
        PRAGMA user_version = 13;
      `);
    });
  }
  if (version <= 13) {
    db.transaction(() => db.run(`
      CREATE TABLE IF NOT EXISTS learning_candidates (id TEXT PRIMARY KEY, status TEXT NOT NULL, updated_at TEXT NOT NULL, value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS learning_candidates_status ON learning_candidates(status, updated_at DESC);
      CREATE TABLE IF NOT EXISTS learning_skill_feedback (event_id TEXT PRIMARY KEY, feedback TEXT NOT NULL, created_at TEXT NOT NULL, value TEXT NOT NULL);
      PRAGMA user_version = 14;
    `));
  }
  if (version <= 14) {
    db.transaction(() => {
      const taskColumns = db.prepare('PRAGMA table_info(agent_tasks)').all();
      if (!taskColumns.some(column => column.name === 'orchestration_id')) db.run('ALTER TABLE agent_tasks ADD COLUMN orchestration_id TEXT');
      db.run(`
        CREATE INDEX IF NOT EXISTS agent_tasks_orchestration ON agent_tasks(session_id, orchestration_id, created_at, id);
        CREATE TABLE IF NOT EXISTS runtime_capability_certifications (id TEXT PRIMARY KEY, runtime_kind TEXT NOT NULL, provider_id TEXT NOT NULL, model_id TEXT NOT NULL, wire_api TEXT NOT NULL, capability TEXT NOT NULL, tested_at TEXT NOT NULL, value TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS runtime_capability_certifications_scope ON runtime_capability_certifications(runtime_kind, provider_id, model_id, wire_api);
        PRAGMA user_version = 15;
      `);
    });
  }
  if (version <= 15) {
    db.transaction(() => db.run(`
      CREATE TABLE IF NOT EXISTS orchestration_tool_calls (session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, orchestration_id TEXT NOT NULL, tool_call_id TEXT NOT NULL, tool_name TEXT NOT NULL, request_hash TEXT NOT NULL, state TEXT NOT NULL, result_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(session_id, orchestration_id, tool_call_id));
      CREATE INDEX IF NOT EXISTS orchestration_tool_calls_state ON orchestration_tool_calls(state, updated_at);
      PRAGMA user_version = 16;
    `));
  }
  if (version <= 16) {
    db.transaction(() => db.run(`
      CREATE TABLE IF NOT EXISTS operation_manuals (id TEXT PRIMARY KEY, product_type TEXT NOT NULL, status TEXT NOT NULL, sha256 TEXT NOT NULL, updated_at TEXT NOT NULL, value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS operation_manuals_product_status ON operation_manuals(product_type, status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS operation_manuals_sha256 ON operation_manuals(product_type, sha256);
      CREATE TABLE IF NOT EXISTS operation_manual_chunks (id TEXT PRIMARY KEY, manual_id TEXT NOT NULL REFERENCES operation_manuals(id) ON DELETE CASCADE, product_type TEXT NOT NULL, content_hash TEXT NOT NULL, ordinal INTEGER NOT NULL, value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS operation_manual_chunks_manual ON operation_manual_chunks(manual_id, ordinal);
      CREATE INDEX IF NOT EXISTS operation_manual_chunks_product ON operation_manual_chunks(product_type, manual_id);
      CREATE UNIQUE INDEX IF NOT EXISTS operation_manual_chunks_hash ON operation_manual_chunks(manual_id, content_hash);
      CREATE TABLE IF NOT EXISTS operation_manual_chunk_terms (chunk_id TEXT NOT NULL REFERENCES operation_manual_chunks(id) ON DELETE CASCADE, manual_id TEXT NOT NULL REFERENCES operation_manuals(id) ON DELETE CASCADE, term TEXT NOT NULL, PRIMARY KEY(chunk_id, term));
      CREATE INDEX IF NOT EXISTS operation_manual_chunk_terms_term ON operation_manual_chunk_terms(term, manual_id, chunk_id);
      CREATE TABLE IF NOT EXISTS operation_manual_jobs (id TEXT PRIMARY KEY, manual_id TEXT NOT NULL REFERENCES operation_manuals(id) ON DELETE CASCADE, status TEXT NOT NULL, updated_at TEXT NOT NULL, value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS operation_manual_jobs_manual ON operation_manual_jobs(manual_id, updated_at DESC);
      PRAGMA user_version = 17;
    `));
  }
  if (version < 18) db.transaction(() => {
    db.run(`
      CREATE TABLE IF NOT EXISTS expert_profiles (id TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS expert_bindings (id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS expert_runs (id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS expert_runs_session ON expert_runs(session_id);
      CREATE TABLE IF NOT EXISTS expert_eval_cases (id TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS expert_eval_runs (id TEXT PRIMARY KEY, value TEXT NOT NULL);
      PRAGMA user_version = 18;
    `);
    for (const item of builtinProfiles) db.run('INSERT OR IGNORE INTO expert_profiles VALUES (?,?)', [item.id, JSON.stringify(item)]);
    for (const item of benchmarkCases) db.run('INSERT OR IGNORE INTO expert_eval_cases VALUES (?,?)', [item.id, JSON.stringify(item)]);
  });
  if (version < 19) db.transaction(() => {
    if (!db.prepare('PRAGMA table_info(operation_manuals)').all().some(column => column.name === 'active_generation')) {
      db.exec("ALTER TABLE operation_manuals ADD COLUMN active_generation TEXT NOT NULL DEFAULT ''; ALTER TABLE operation_manual_chunks ADD COLUMN generation TEXT NOT NULL DEFAULT ''");
    }
    db.exec('DROP INDEX IF EXISTS operation_manual_chunks_hash; CREATE UNIQUE INDEX operation_manual_chunks_hash ON operation_manual_chunks(manual_id, generation, content_hash); PRAGMA user_version = 19');
  });
  if (version < 20) db.transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS agent_runs (id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, project_id TEXT, status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS agent_runs_session ON agent_runs(session_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS agent_runs_status ON agent_runs(status, updated_at DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS agent_runs_active_session ON agent_runs(session_id) WHERE status IN ('queued', 'preparing', 'running', 'waiting_tool', 'stopping');
      CREATE TABLE IF NOT EXISTS agent_run_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, run_id TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, event_type TEXT NOT NULL, created_at TEXT NOT NULL, value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS agent_run_events_run ON agent_run_events(run_id, seq);
      CREATE TABLE IF NOT EXISTS agent_run_checkpoints (id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, created_at TEXT NOT NULL, value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS agent_run_checkpoints_run ON agent_run_checkpoints(run_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS runtime_benchmark_runs (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, status TEXT NOT NULL, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS runtime_benchmark_samples (id TEXT PRIMARY KEY, benchmark_run_id TEXT NOT NULL REFERENCES runtime_benchmark_runs(id) ON DELETE CASCADE, sample_index INTEGER NOT NULL, created_at TEXT NOT NULL, value TEXT NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS runtime_benchmark_sample_order ON runtime_benchmark_samples(benchmark_run_id, sample_index);
      PRAGMA user_version = 20;
    `);
  });
  if (version < 21) db.transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS expert_collaboration_plans (id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, project_id TEXT, status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS expert_collaboration_plans_session ON expert_collaboration_plans(session_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS expert_collaboration_plans_status ON expert_collaboration_plans(status, updated_at DESC);
      PRAGMA user_version = 21;
    `);
  });
  if (version < 22) db.transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS knowledge_sources (id TEXT PRIMARY KEY, kind TEXT NOT NULL, status TEXT NOT NULL, project_id TEXT, updated_at TEXT NOT NULL, value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS knowledge_sources_project ON knowledge_sources(project_id, updated_at DESC);
      CREATE TABLE IF NOT EXISTS knowledge_documents (id TEXT PRIMARY KEY, source_id TEXT NOT NULL REFERENCES knowledge_sources(id) ON DELETE CASCADE, project_id TEXT, updated_at TEXT NOT NULL, value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS knowledge_documents_source ON knowledge_documents(source_id, updated_at DESC);
      CREATE TABLE IF NOT EXISTS knowledge_chunks (id TEXT PRIMARY KEY, document_id TEXT NOT NULL REFERENCES knowledge_documents(id) ON DELETE CASCADE, source_id TEXT NOT NULL, project_id TEXT, content_hash TEXT NOT NULL, value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS knowledge_chunks_source ON knowledge_chunks(source_id, project_id);
      CREATE INDEX IF NOT EXISTS knowledge_chunks_hash ON knowledge_chunks(content_hash);
      CREATE TABLE IF NOT EXISTS knowledge_symbols (id TEXT PRIMARY KEY, source_id TEXT NOT NULL REFERENCES knowledge_sources(id) ON DELETE CASCADE, project_id TEXT NOT NULL, file_path TEXT NOT NULL, content_hash TEXT NOT NULL, value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS knowledge_symbols_project ON knowledge_symbols(project_id, file_path);
      CREATE INDEX IF NOT EXISTS knowledge_symbols_hash ON knowledge_symbols(project_id, content_hash);
      CREATE TABLE IF NOT EXISTS knowledge_relations (id TEXT PRIMARY KEY, from_id TEXT NOT NULL, to_id TEXT NOT NULL, relation TEXT NOT NULL, value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS knowledge_relations_from ON knowledge_relations(from_id, relation);
      CREATE TABLE IF NOT EXISTS project_knowledge_items (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, updated_at TEXT NOT NULL, value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS project_knowledge_items_project ON project_knowledge_items(project_id, updated_at DESC);
      CREATE TABLE IF NOT EXISTS knowledge_index_jobs (id TEXT PRIMARY KEY, source_id TEXT NOT NULL, status TEXT NOT NULL, updated_at TEXT NOT NULL, value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS knowledge_index_jobs_source ON knowledge_index_jobs(source_id, updated_at DESC);
      PRAGMA user_version = 22;
    `);
  });
  if (version < 23) db.transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS delivery_projects (id TEXT PRIMARY KEY, code TEXT COLLATE NOCASE, status TEXT NOT NULL, updated_at TEXT NOT NULL, value TEXT NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS delivery_projects_code ON delivery_projects(code COLLATE NOCASE) WHERE code IS NOT NULL AND code <> '';
      CREATE INDEX IF NOT EXISTS delivery_projects_status ON delivery_projects(status, updated_at DESC);
      CREATE TABLE IF NOT EXISTS delivery_milestones (id TEXT PRIMARY KEY, delivery_project_id TEXT NOT NULL REFERENCES delivery_projects(id), status TEXT NOT NULL, updated_at TEXT NOT NULL, value TEXT NOT NULL, UNIQUE(id, delivery_project_id));
      CREATE INDEX IF NOT EXISTS delivery_milestones_project ON delivery_milestones(delivery_project_id, updated_at DESC);
      CREATE TABLE IF NOT EXISTS delivery_tasks (id TEXT PRIMARY KEY, delivery_project_id TEXT NOT NULL REFERENCES delivery_projects(id), milestone_id TEXT, status TEXT NOT NULL, updated_at TEXT NOT NULL, value TEXT NOT NULL, UNIQUE(id, delivery_project_id), FOREIGN KEY(milestone_id, delivery_project_id) REFERENCES delivery_milestones(id, delivery_project_id));
      CREATE INDEX IF NOT EXISTS delivery_tasks_project ON delivery_tasks(delivery_project_id, updated_at DESC);
      CREATE TABLE IF NOT EXISTS delivery_issues (id TEXT PRIMARY KEY, delivery_project_id TEXT NOT NULL REFERENCES delivery_projects(id), linked_milestone_id TEXT, status TEXT NOT NULL, updated_at TEXT NOT NULL, value TEXT NOT NULL, FOREIGN KEY(linked_milestone_id, delivery_project_id) REFERENCES delivery_milestones(id, delivery_project_id));
      CREATE INDEX IF NOT EXISTS delivery_issues_project ON delivery_issues(delivery_project_id, updated_at DESC);
      CREATE TABLE IF NOT EXISTS delivery_meetings (id TEXT PRIMARY KEY, delivery_project_id TEXT NOT NULL REFERENCES delivery_projects(id), status TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL, value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS delivery_meetings_project ON delivery_meetings(delivery_project_id, updated_at DESC);
      CREATE TABLE IF NOT EXISTS delivery_documents (id TEXT PRIMARY KEY, delivery_project_id TEXT NOT NULL REFERENCES delivery_projects(id), status TEXT NOT NULL, updated_at TEXT NOT NULL, value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS delivery_documents_project ON delivery_documents(delivery_project_id, updated_at DESC);
      CREATE TABLE IF NOT EXISTS delivery_reports (id TEXT PRIMARY KEY, delivery_project_id TEXT NOT NULL REFERENCES delivery_projects(id), status TEXT NOT NULL, updated_at TEXT NOT NULL, value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS delivery_reports_project ON delivery_reports(delivery_project_id, updated_at DESC);
      CREATE TABLE IF NOT EXISTS delivery_activities (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, delivery_project_id TEXT NOT NULL REFERENCES delivery_projects(id), created_at TEXT NOT NULL, value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS delivery_activities_project ON delivery_activities(delivery_project_id, created_at DESC, seq DESC);
      PRAGMA user_version = 23;
    `);
  });
  if (version < 24) db.transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS diagnostic_cases (id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, status TEXT NOT NULL, product TEXT NOT NULL, priority TEXT NOT NULL, delivery_project_id TEXT REFERENCES delivery_projects(id) ON DELETE SET NULL, updated_at TEXT NOT NULL, value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS diagnostic_cases_project ON diagnostic_cases(delivery_project_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS diagnostic_cases_status ON diagnostic_cases(status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS diagnostic_cases_priority ON diagnostic_cases(priority, status, updated_at DESC);
      CREATE TABLE IF NOT EXISTS diagnostic_runs (id TEXT PRIMARY KEY, case_id TEXT NOT NULL REFERENCES diagnostic_cases(id) ON DELETE CASCADE, revision INTEGER NOT NULL, status TEXT NOT NULL, value TEXT NOT NULL, UNIQUE(case_id, revision));
      CREATE INDEX IF NOT EXISTS diagnostic_runs_case ON diagnostic_runs(case_id, revision DESC);
      CREATE TABLE IF NOT EXISTS diagnostic_steps (id TEXT PRIMARY KEY, case_id TEXT NOT NULL REFERENCES diagnostic_cases(id) ON DELETE CASCADE, run_id TEXT NOT NULL REFERENCES diagnostic_runs(id) ON DELETE CASCADE, plan_revision INTEGER NOT NULL, step_order INTEGER NOT NULL, status TEXT NOT NULL, updated_at TEXT NOT NULL, value TEXT NOT NULL, UNIQUE(case_id, plan_revision, step_order));
      CREATE INDEX IF NOT EXISTS diagnostic_steps_case ON diagnostic_steps(case_id, plan_revision, step_order);
      CREATE TABLE IF NOT EXISTS diagnostic_evidence (id TEXT PRIMARY KEY, case_id TEXT NOT NULL REFERENCES diagnostic_cases(id) ON DELETE CASCADE, kind TEXT NOT NULL, status TEXT NOT NULL, sha256 TEXT NOT NULL, created_at TEXT NOT NULL, value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS diagnostic_evidence_case ON diagnostic_evidence(case_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS diagnostic_hypotheses (id TEXT PRIMARY KEY, case_id TEXT NOT NULL REFERENCES diagnostic_cases(id) ON DELETE CASCADE, run_id TEXT NOT NULL REFERENCES diagnostic_runs(id) ON DELETE CASCADE, status TEXT NOT NULL, value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS diagnostic_hypotheses_case ON diagnostic_hypotheses(case_id, status);
      CREATE TABLE IF NOT EXISTS diagnostic_resolutions (id TEXT PRIMARY KEY, case_id TEXT NOT NULL REFERENCES diagnostic_cases(id) ON DELETE CASCADE, created_at TEXT NOT NULL, value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS diagnostic_resolutions_case ON diagnostic_resolutions(case_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS diagnostic_knowledge_cases (id TEXT PRIMARY KEY, source_case_id TEXT NOT NULL REFERENCES diagnostic_cases(id) ON DELETE CASCADE, status TEXT NOT NULL, shared_across_projects INTEGER NOT NULL, product TEXT NOT NULL, updated_at TEXT NOT NULL, value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS diagnostic_knowledge_shared ON diagnostic_knowledge_cases(status, shared_across_projects, product, updated_at DESC);
      CREATE INDEX IF NOT EXISTS diagnostic_knowledge_source ON diagnostic_knowledge_cases(source_case_id, updated_at DESC);
      CREATE TABLE IF NOT EXISTS diagnostic_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, case_id TEXT NOT NULL REFERENCES diagnostic_cases(id) ON DELETE CASCADE, event_type TEXT NOT NULL, created_at TEXT NOT NULL, value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS diagnostic_events_case ON diagnostic_events(case_id, seq DESC);
      PRAGMA user_version = 24;
    `);
  });
  if (version < 25) db.transaction(() => {
    db.exec(`
      CREATE INDEX IF NOT EXISTS diagnostic_cases_delivery_issue ON diagnostic_cases(delivery_project_id, json_extract(value, '$.deliveryIssueId'));
      PRAGMA user_version = 25;
    `);
  });
  if (version < 26) db.transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS work_delivery_projects (id TEXT PRIMARY KEY, name TEXT COLLATE NOCASE UNIQUE NOT NULL, value TEXT NOT NULL);
      PRAGMA user_version = 26;
    `);
  });
  if (version < 27) db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS evidence_records (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, origin TEXT NOT NULL, origin_id TEXT NOT NULL,
      session_id TEXT, project_id TEXT, task_id TEXT, case_id TEXT, run_id TEXT,
      created_at TEXT NOT NULL, content_hash TEXT NOT NULL, value TEXT NOT NULL,
      UNIQUE (origin, origin_id)
    );
    CREATE INDEX IF NOT EXISTS evidence_by_session ON evidence_records(session_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS evidence_by_project ON evidence_records(project_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS evidence_by_task ON evidence_records(task_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS evidence_by_case ON evidence_records(case_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS evidence_by_run ON evidence_records(run_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS evidence_by_kind ON evidence_records(kind, created_at DESC);
    ALTER TABLE diagnostic_knowledge_cases RENAME TO diagnostic_knowledge_cases_v26;
    CREATE TABLE diagnostic_knowledge_cases (
      id TEXT PRIMARY KEY, source_case_id TEXT REFERENCES diagnostic_cases(id) ON DELETE CASCADE,
      status TEXT NOT NULL, shared_across_projects INTEGER NOT NULL, product TEXT NOT NULL,
      updated_at TEXT NOT NULL, value TEXT NOT NULL
    );
    INSERT INTO diagnostic_knowledge_cases SELECT * FROM diagnostic_knowledge_cases_v26;
    DROP TABLE diagnostic_knowledge_cases_v26;
    CREATE INDEX diagnostic_knowledge_shared ON diagnostic_knowledge_cases(status, shared_across_projects, product, updated_at DESC);
    CREATE INDEX diagnostic_knowledge_source ON diagnostic_knowledge_cases(source_case_id, updated_at DESC);
    PRAGMA user_version = 27;
  `));
  if (version < 28) db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS diagnostic_stage_runs (
      id TEXT PRIMARY KEY, case_id TEXT NOT NULL REFERENCES diagnostic_cases(id) ON DELETE CASCADE,
      stage TEXT NOT NULL, revision INTEGER NOT NULL, status TEXT NOT NULL, started_at TEXT NOT NULL,
      finished_at TEXT, value TEXT NOT NULL, UNIQUE(case_id, stage, revision)
    );
    CREATE INDEX IF NOT EXISTS diagnostic_stage_case ON diagnostic_stage_runs(case_id, revision, stage);
    CREATE UNIQUE INDEX IF NOT EXISTS diagnostic_stage_running ON diagnostic_stage_runs(case_id) WHERE status='running';
    PRAGMA user_version = 28;
  `));
  if (version < 29) db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS usage_records (
      id TEXT PRIMARY KEY, session_id TEXT, project_id TEXT, run_id TEXT, runtime_kind TEXT NOT NULL,
      model TEXT NOT NULL, input_tokens INTEGER, output_tokens INTEGER, cached_tokens INTEGER, created_at TEXT NOT NULL, value TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS usage_by_day ON usage_records(created_at);
    CREATE INDEX IF NOT EXISTS usage_by_session ON usage_records(session_id, created_at DESC);
    PRAGMA user_version = 29;
  `));
  if (version < 30) db.transaction(() => db.exec(`
    DELETE FROM expert_profiles WHERE id = 'after-sales';
    UPDATE expert_bindings
      SET value = json_set(value, '$.profileId', 'auto')
      WHERE json_extract(value, '$.profileId') = 'after-sales';
    PRAGMA user_version = 30;
  `));
  if (version < 31) db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    UPDATE sessions
      SET value = json_remove(json_set(value, '$.runtimeKind', 'codex'), '$.grokBinding')
      WHERE json_extract(value, '$.runtimeKind') = 'grok_build_acp';
    UPDATE settings
      SET value = json_set(value, '$.kind', 'codex')
      WHERE key = 'runtime-kind' AND json_extract(value, '$.kind') = 'grok_build_acp';
    UPDATE settings
      SET value = (
        SELECT json_group_array(json(item))
        FROM (
          SELECT CASE
            WHEN json_extract(entry.value, '$.runtimeKind') = 'grok_build_acp'
              THEN json_set(entry.value, '$.runtimeKind', 'codex')
            ELSE entry.value
          END AS item
          FROM json_each(settings.value) AS entry
          ORDER BY CAST(entry.key AS INTEGER)
        )
      )
      WHERE key = 'delivery-schedules'
        AND EXISTS (SELECT 1 FROM json_each(settings.value) AS entry WHERE json_extract(entry.value, '$.runtimeKind') = 'grok_build_acp');
    UPDATE settings
      SET value = json_set(value, '$.rules', json((
        SELECT json_group_array(json(item))
        FROM (
          SELECT CASE
            WHEN json_extract(entry.value, '$.runtimeKind') = 'grok_build_acp'
              THEN json_set(entry.value, '$.runtimeKind', 'codex')
            ELSE entry.value
          END AS item
          FROM json_each(json_extract(settings.value, '$.rules')) AS entry
          ORDER BY CAST(entry.key AS INTEGER)
        )
      )))
      WHERE key = 'model-routing'
        AND EXISTS (SELECT 1 FROM json_each(json_extract(settings.value, '$.rules')) AS entry WHERE json_extract(entry.value, '$.runtimeKind') = 'grok_build_acp');
    DELETE FROM settings WHERE key = 'grok-runtime';
    DROP TABLE IF EXISTS grok_model_profiles;
    DROP TABLE IF EXISTS grok_provider_profiles;
    PRAGMA user_version = 31;
  `));
  if (version < 32) db.transaction(() => {
    ensureContextFtsTable(db);
    backfillContextFts(db);
    db.exec('PRAGMA user_version = 32');
  });
  if (version < 33) db.transaction(() => {
    const columns = new Set(db.records<{ name: string }>('PRAGMA table_info(usage_records)').map(row => row.name));
    if (!columns.has('source_kind')) db.exec("ALTER TABLE usage_records ADD COLUMN source_kind TEXT NOT NULL DEFAULT 'turn'");
    if (!columns.has('status')) db.exec("ALTER TABLE usage_records ADD COLUMN status TEXT NOT NULL DEFAULT 'completed'");
    if (!columns.has('retry_count')) db.exec('ALTER TABLE usage_records ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0');
    if (!columns.has('duration_ms')) db.exec('ALTER TABLE usage_records ADD COLUMN duration_ms INTEGER');
    if (!columns.has('ttft_ms')) db.exec('ALTER TABLE usage_records ADD COLUMN ttft_ms INTEGER');
    if (!columns.has('error_code')) db.exec('ALTER TABLE usage_records ADD COLUMN error_code TEXT');
    if (!columns.has('error_summary')) db.exec('ALTER TABLE usage_records ADD COLUMN error_summary TEXT');
    if (!columns.has('has_usage')) db.exec('ALTER TABLE usage_records ADD COLUMN has_usage INTEGER NOT NULL DEFAULT 1');
    db.exec(`
      CREATE INDEX IF NOT EXISTS usage_by_created_status ON usage_records(created_at DESC, status);
      CREATE INDEX IF NOT EXISTS usage_by_model_created ON usage_records(model, created_at DESC);
      CREATE INDEX IF NOT EXISTS usage_by_error_created ON usage_records(status, retry_count, created_at DESC);
      PRAGMA user_version = 33;
    `);
  });
  if (version < 35) db.transaction(() => {
    db.exec(`
      DROP TABLE IF EXISTS loop_runs;
      DROP TABLE IF EXISTS loop_templates;
      PRAGMA user_version = 35;
    `);
  });
  // 每次启动补齐新增的内置专家，保留用户对已有档案的修改。
  db.transaction(() => {
    for (const item of builtinProfiles) db.run('INSERT OR IGNORE INTO expert_profiles VALUES (?,?)', [item.id, JSON.stringify(item)]);
  });
  // 一次性迁移活跃多 Agent Runtime 历史遗留的 off 会话与已停用的默认 runtime-kind，保留后续手动切换。
  const delegationMigrated = db.rows<boolean>('SELECT value FROM settings WHERE key = ?', ['active-runtime-delegation-native-migrated-v1'])[0] === true;
  if (!delegationMigrated) {
    db.transaction(() => {
      db.run(`
        UPDATE sessions
        SET value = json_set(
          value,
          '$.delegationMode', 'native',
          '$.runtimeKind', COALESCE(json_extract(value, '$.runtimeKind'), 'codex')
        )
        WHERE json_extract(value, '$.delegationMode') = 'off'
          AND COALESCE(json_extract(value, '$.runtimeKind'), 'codex') IN ('codex', 'claude_agent_sdk', 'antigravity_sdk');
      `);
      db.run(`
        UPDATE settings
        SET value = json_set(value, '$.kind', 'codex')
        WHERE key = 'runtime-kind' AND json_extract(value, '$.kind') = 'jinggong';
      `);
      db.run(
        'INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        ['active-runtime-delegation-native-migrated-v1', JSON.stringify(true)],
      );
    });
  }
  if (version <= 35) {
    db.transaction(() => {
      db.run(`
        CREATE TABLE IF NOT EXISTS fde_evidence_records (
          session_id TEXT PRIMARY KEY,
          project_id TEXT,
          updated_at TEXT NOT NULL,
          value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS project_environment_vaults (
          project_id TEXT PRIMARY KEY,
          updated_at TEXT NOT NULL,
          value TEXT NOT NULL
        );
        PRAGMA user_version = 36;
      `);
    });
  }
  if (version <= 36) {
    db.transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS session_history_turns (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          work_mode TEXT NOT NULL DEFAULT 'development',
          project_id TEXT NOT NULL DEFAULT '',
          delivery_project_id TEXT NOT NULL DEFAULT '',
          workspace_id TEXT NOT NULL DEFAULT '',
          title TEXT NOT NULL,
          question TEXT NOT NULL,
          answer TEXT NOT NULL,
          topic TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS session_history_turns_scope
          ON session_history_turns(project_id, delivery_project_id, workspace_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS session_history_turns_session
          ON session_history_turns(session_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS events_session_type_seq
          ON events(session_id, json_extract(value, '$.type'), seq DESC);
        PRAGMA user_version = 37;
      `);
    });
  }
}

/** 启动时规范化历史会话，并按需将未完成的运行、任务和专家评估标记为中断。 */
export function recoverOnStartup(db: StorageDb, engineering: EngineeringRepository, recoverUnfinished: boolean): void {
  if (recoverUnfinished) {
    const activeExperts = db.rows<ExpertRun>("SELECT value FROM expert_runs WHERE json_extract(value,'$.status') = 'running'");
    const activeEvals = db.rows<ExpertComparison>("SELECT value FROM expert_eval_runs WHERE json_extract(value,'$.baseline.status') IN ('running','pending') OR json_extract(value,'$.expert.status') IN ('running','pending')");
    if (activeExperts.length || activeEvals.length) {
      db.transaction(() => {
        for (const item of activeExperts) db.run('UPDATE expert_runs SET value=? WHERE id=?', [JSON.stringify({ ...item, status: 'interrupted' }), item.id]);
        for (const item of activeEvals) {
          for (const arm of [item.baseline, item.expert]) if (['running', 'pending'].includes(arm.status)) arm.status = 'interrupted';
          db.run('UPDATE expert_eval_runs SET value=? WHERE id=?', [JSON.stringify(item), item.id]);
        }
      });
    }
    const allAgentTasks = engineering.listAgentTasks();
    const pendingTools = new Map(allAgentTasks.filter(task => task.contractVersion).map(task => [task.id, engineering.getTaskAuditSnapshot(task.sessionId, task.id).pendingToolCalls]));
    const unfinishedTasks = allAgentTasks.filter(task => task.status === 'RUNNING' || task.verificationStatus === 'RUNNING' || pendingTools.get(task.id)?.length);
    if (unfinishedTasks.length) {
      db.transaction(() => {
        const sessions = new Set<string>();
        for (const task of unfinishedTasks) {
          let version = task.stateVersion ?? 0;
          for (const started of pendingTools.get(task.id) ?? []) {
            version += 1;
            engineering.appendTaskLifecycleEvent({ ...task, stateVersion: version }, 'tool.unknown_outcome', 'platform', { callId: started.payload.callId ?? started.payload.toolCallId ?? started.correlationId, toolName: started.payload.toolName ?? started.payload.tool, startedEventId: started.id, startedContractVersion: started.payload.contractVersion, outcome: 'unknown_outcome', reason: '应用退出时工具尚无确定结果，未自动重放。' }, started.correlationId);
          }
          const recovered: AgentTask = { ...task, stateVersion: version + 1, updatedAt: new Date().toISOString() };
          if (task.status === 'RUNNING' || pendingTools.get(task.id)?.length) {
            recovered.status = 'BLOCKED';
            recovered.executionStatus = 'INTERRUPTED';
            recovered.error = '应用上次退出时任务仍在运行，未自动重放。';
            recovered.completedAt = undefined;
          }
          if (task.verificationStatus === 'RUNNING' || pendingTools.get(task.id)?.length && task.verificationStatus === 'PASSED') {
            recovered.verificationStatus = 'INCONCLUSIVE';
            recovered.verificationReason = '应用退出，验证或工具结果未确定。';
          }
          if (pendingTools.get(task.id)?.length && task.acceptanceStatus === 'ACCEPTED') {
            recovered.acceptanceStatus = 'PENDING_REVIEW';
            recovered.acceptance = undefined;
          }
          engineering.writeAgentTask(recovered);
          engineering.appendTaskLifecycleEvent(recovered, 'task.interrupted', 'platform', { executionStatus: recovered.executionStatus, verificationStatus: recovered.verificationStatus, reason: recovered.error ?? recovered.verificationReason });
          sessions.add(task.sessionId);
        }
        for (const sessionId of sessions) {
          for (const task of reconcileTaskStates(engineering.listAgentTasks(sessionId))) {
            const current = engineering.listAgentTasks(sessionId).find(item => item.id === task.id)!;
            if (current.status !== task.status) {
              const next = { ...task, stateVersion: (current.stateVersion ?? 0) + 1 };
              engineering.writeAgentTask(next);
              engineering.appendTaskLifecycleEvent(next, 'execution.reconciled', 'platform', { from: executionStatusOf(current), to: executionStatusOf(next) });
            }
          }
        }
      });
    }
  }
  const legacySessions = db.rows<Session>(`
    SELECT value FROM sessions
    WHERE json_extract(value, '$.mode') IS NOT NULL
       OR json_extract(value, '$.title') LIKE '% · 只读分析'
       OR json_extract(value, '$.title') LIKE '% · 代码开发'
       OR json_extract(value, '$.title') LIKE '% · 隔离开发'
  `).filter(session => Object.hasOwn(session, 'mode') || / · (?:只读分析|代码开发|隔离开发)$/.test(session.title));
  if (legacySessions.length) {
    db.transaction(() => {
      for (const session of legacySessions) db.run('UPDATE sessions SET value = ? WHERE id = ?', [JSON.stringify(normalizeSession(session)), session.id]);
    });
  }
  const unfinished = !recoverUnfinished ? [] : db.rows<Session>(
    "SELECT value FROM sessions WHERE json_extract(value, '$.status') IN ('running', 'waiting-approval') ORDER BY created_at DESC, rowid DESC",
  ).map(normalizeSession);
  if (unfinished.length) {
    db.transaction(() => {
      for (const session of unfinished) {
        const recovered: Session = { ...session, status: 'interrupted' };
        db.run('UPDATE sessions SET value = ? WHERE id = ?', [JSON.stringify(recovered), session.id]);
        const event: AgentEvent = { id: randomUUID(), sessionId: session.id, type: 'status', text: '上次运行因应用退出或中断而停止，尚未完成。', createdAt: new Date().toISOString() };
        db.run('INSERT INTO events(id, session_id, value) VALUES (?, ?, ?)', [event.id, session.id, JSON.stringify(event)]);
      }
    });
  }
  if (recoverUnfinished) engineering.recoverUnfinishedAgentRuns();
}

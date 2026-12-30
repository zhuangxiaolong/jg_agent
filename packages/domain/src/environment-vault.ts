export type DatabaseDialect = 'oracle' | 'sqlserver' | 'postgresql' | 'mysql';
export type ProjectDatabaseEnv = 'test' | 'production';
export type ProjectApiEnv = 'dev' | 'test' | 'production';

/** 项目级数据库环境配置（不落盘明文密码）。 */
export interface ProjectDatabaseConfig {
  id: string;
  name: string;
  dialect: DatabaseDialect;
  env: ProjectDatabaseEnv;
  host: string;
  port?: number;
  database?: string;
  username?: string;
  hasPassword: boolean;
  /** 测试库默认可写（false），正式库强制只读（true）。 */
  readonly: boolean;
  maxRows: number;
  timeoutMs: number;
  notes?: string;
}

/** 项目级 WebApi 测试/开发/生产环境配置（不落盘明文密码或 Token）。 */
export interface ProjectApiEnvConfig {
  id: string;
  name: string;
  env: ProjectApiEnv;
  baseUrl: string;
  loginPath?: string;
  username?: string;
  hasPassword: boolean;
  hasToken: boolean;
  tokenHeader?: string;
  notes?: string;
}

/** 项目级环境保险箱元数据。 */
export interface ProjectEnvironmentVault {
  projectId: string;
  databases: ProjectDatabaseConfig[];
  apis: ProjectApiEnvConfig[];
  updatedAt: string;
}

export function createEmptyEnvironmentVault(projectId: string): ProjectEnvironmentVault {
  return {
    projectId,
    databases: [],
    apis: [],
    updatedAt: new Date().toISOString(),
  };
}

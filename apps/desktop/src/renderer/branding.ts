import type { AgentEvent, ReasoningEffort, RuntimeKind, Session } from '../../../../packages/domain/src';
import { sessionDisplayTitle } from '../../../../packages/domain/src/session-title';

export const reasoningLabels: Record<ReasoningEffort, string> = { none: '无', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '超高' };

export function sessionDisplayName(session: Pick<Session, 'title' | 'alias' | 'jiraIssue' | 'titleSource'>): string {
  return sessionDisplayTitle(session);
}

/** 对话名称跟随当前会话选择，不推断历史消息使用的 Runtime。 */
export function runtimeAssistantName(kind: RuntimeKind = 'codex'): string {
  const names: Record<RuntimeKind, string> = { codex: 'codex', claude_agent_sdk: 'claude', jinggong: 'jinggong', antigravity_sdk: 'Antigravity SDK', antigravity_cli: 'Antigravity CLI' };
  return names[kind];
}

/** 仅用于平台提示的显示名称；保留路径、URL、代码片段及底层原始数据。 */
export function engineText(value = '') {
  return value.replace(/仅允许读取应用管理的隔离工作区。?/g, '当前会话工作区不可用，请新建会话后重试。').split(/((?:[A-Za-z]:[\\/]|\\\\|https?:\/\/)[^\r\n"<>，。；：]*|```[\s\S]*?```|`[^`]*`)/g)
    .map((part, index) => index % 2 ? part : part.replace(/(?<![\\/A-Za-z0-9_.-])Codex(?: Runtime)?(?![\\/A-Za-z0-9_.-])/gi, '精工Agent引擎').replace(/(?<![\\/A-Za-z0-9_.-])Runtime(?![\\/A-Za-z0-9_.-])/g, '引擎'))
    .join('');
}
export function engineVersion(value = '') { return value.replace(/^codex(?:[- ]cli)?\s*/i, ''); }
export function toolPlatformText(value: string) {
  // Git 事件包含用户提交说明和真实分支信息，原样展示这些业务内容。
  return /^(?:已提交|已推送)\s/.test(value) ? value : engineText(value);
}

function shortText(value: string, maximum = 180): string {
  const firstLine = value.replace(/\s+/g, ' ').trim();
  return firstLine.length > maximum ? `${firstLine.slice(0, maximum - 1)}…` : firstLine;
}

const antigravityToolLabels: Record<string, string> = {
  list_project_files: '列出项目文件',
  search_project_files: '检索项目代码',
  read_project_file: '读取项目文件',
  write_project_file: '修改项目文件',
  delete_project_file: '删除项目文件',
  search_dictionary: '检索数据字典',
  read_dictionary: '读取数据字典',
  list_authorized_directories: '查看授权目录',
  read_authorized_file: '读取授权文档',
  execute_command: '执行项目命令',
  browser_action: '操作内置浏览器',
  list_available_skills: '检索可用技能',
  load_skill: '加载技能',
  read_skill_resource: '读取技能资源',
};

/** 把 Runtime 内部工具日志转换成会话中可读的一行进度。返回 null 表示内部噪声。 */
export function compactToolEvent(value: string): string | null {
  const text = value.trim();
  if (!text || text === '已按完整开发配置允许当前任务执行。' || /^未处理运行时请求：/.test(text)) return null;
  if (/^执行命令：/.test(text) && !text.includes('退出码：')) return null;
  const antigravityTool = /^Antigravity 工具\s*·\s*(.+)$/.exec(text);
  if (antigravityTool) {
    const name = antigravityTool[1].trim();
    return `调用工具：${antigravityToolLabels[name] ?? shortText(name, 80)}`;
  }
  const antigravitySubagent = /^Antigravity 子 Agent（([^）]+)）(已分派|已完成)(?:\s*·\s*(.+))?$/.exec(text);
  if (antigravitySubagent) {
    const detail = antigravitySubagent[3] ? `：${shortText(antigravitySubagent[3], 120)}` : '';
    return `子 Agent（${shortText(antigravitySubagent[1], 60)}）${antigravitySubagent[2]}${detail}`;
  }
  const command = /^命令执行完成：([\s\S]*?)(?:\n退出码：([^\n]*))?(?:\n[\s\S]*)?$/.exec(text);
  if (command) {
    const code = command[2]?.trim();
    return code && code !== '0' && code !== '未知' ? `命令执行失败（退出码 ${shortText(code, 30)}）：${shortText(command[1])}` : `命令已完成：${shortText(command[1])}`;
  }
  const project = /^已执行项目文件工具 ([^：]+)：(.*?)(?:\s+SHA256=[a-f0-9]+)?$/i.exec(text);
  if (project) {
    const labels: Record<string, string> = { list_project_files: '读取项目文件列表', read_project_file: '读取项目文件', write_project_file: '修改项目文件', delete_project_file: '删除项目文件' };
    return `${labels[project[1]] ?? '执行项目工具'}：${shortText(project[2])}`;
  }
  const dictionary = /^已执行字典工具 ([^：]+)：(.+?)(?:\s+SHA256=[a-f0-9]+)?$/i.exec(text);
  if (dictionary) return `${dictionary[1] === 'search_dictionary' ? '检索数据字典' : '读取数据字典'}：${shortText(dictionary[2])}`;
  const rejected = /^已拒绝项目或字典访问：/.test(text);
  if (rejected) return `工具访问未完成：${shortText(text.replace(/^已拒绝项目或字典访问：/, ''))}`;
  if (/^已操作内置浏览器：/.test(text)) return shortText(text);
  if (/^已发布(?:初步)?代码修改方案：/.test(text)) return shortText(text);
  // 未知工具保留一行摘要，避免渲染协议详情和多行命令输出。
  return shortText(text);
}

export function hidesRuntimeToolEvents(runtimeKind?: RuntimeKind): boolean {
  return runtimeKind === 'codex' || runtimeKind === 'claude_agent_sdk' || runtimeKind === 'jinggong' || runtimeKind === 'antigravity_sdk' || runtimeKind === 'antigravity_cli';
}

export function isTransientProgressStatus(text: string): boolean {
  const normalized = text.trim();
  return /^(?:正在等待中转站响应(?:（[^）]*）)?…|已连接中转站，等待模型输出(?:（[^）]*）)?…|Antigravity 正在(?:持续)?思考(?:（[^）]*）)?…|正在预检项目结构与核心配置文件…|项目预检完成，正在等待模型响应…)$/.test(normalized);
}

export function compactAgentEvent(event: Pick<AgentEvent, 'type' | 'text'>, runtimeKind?: RuntimeKind): string | null {
  if (event.type === 'tool' || event.type === 'approval') {
    if (event.type === 'tool' && hidesRuntimeToolEvents(runtimeKind)) return null;
    const compact = compactToolEvent(event.text);
    // 成功的搜索、读文件和环境探测不占主对话；原始事件仍保存在本机。
    if (event.type === 'tool' && compact?.startsWith('命令已完成：') && !importantCommand(event.text)) return null;
    if (compact && event.type === 'tool' && /^(?:读取项目文件列表|读取项目文件|检索数据字典|读取数据字典)：/.test(compact)) return null;
    if (compact && event.type === 'tool' && /^调用工具：(?:列出项目文件|检索项目代码|读取项目文件|检索数据字典|读取数据字典|查看授权目录|读取授权文档|检索可用技能|加载技能|读取技能资源)$/.test(compact)) return null;
    // 未知协议事件通常是 Runtime 的内部生命周期日志，不放进主会话时间线。
    if (compact && event.type === 'tool' && !/^(?:命令已完成|命令执行失败(?:（[^）]*）)?|修改项目文件|删除项目文件|工具访问未完成|已操作内置浏览器|已发布(?:初步)?代码修改方案|调用工具|子 Agent（[^）]+）(?:已分派|已完成))(?:：|$)/.test(compact)) return null;
    return compact;
  }
  if (event.type === 'status' && (/^(?:工具链已更新|仅允许读取应用管理的隔离工作区)/.test(event.text) || isTransientProgressStatus(event.text))) return null;
  return event.text;
}

export function importantCommand(text: string): boolean {
  const command = text.replace(/^命令执行完成：/, '').split(/\r?\n退出码：/)[0];
  return /(?:\bdotnet\s+(?:build|test|publish)\b|\b(?:npm|pnpm|yarn)\s+(?:(?:run\s+)?(?:build|test|typecheck|lint|pack|dist|check)(?:\b|:))|\b(?:pytest|jest|vitest|tsc|msbuild)\b|\b(?:cargo|go|mvn|gradle)\s+(?:test|build|check)\b|\bgit\s+(?:commit|push|pull|merge|rebase|cherry-pick)\b|\b(?:node|tsx|python)\b[^\r\n]*[\\/](?:[^\\/\s'\"]*(?:smoke|test|verify|build|release)[^\\/\s'\"]*)\b)/i.test(command);
}

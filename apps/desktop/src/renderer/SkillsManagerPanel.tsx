import { useEffect, useMemo, useRef, useState } from 'react';
import type { PluginManagerApi, PluginRecord, PluginSkillRecord, Project, SkillScopeRecord, SkillUsageEvent } from '../../../../packages/domain/src';
import { Icon } from './ui';
import { useTransientError } from './use-transient-error';
import './skills-manager.css';

const skillEventNames: Record<SkillUsageEvent['eventType'], string> = {
  'skill.recommended': '已推荐',
  'skill.selected': '已选择',
  'skill.load_requested': '请求加载',
  'skill.loaded': '已加载',
  'skill.load_failed': '加载失败',
  'skill.resource_read': '读取资源',
  'skill.skipped': '未推荐而请求',
};

function safeError(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

export function SkillsManagerPanel({
  api,
  projects,
  onOpenPlugins,
  onOpenGeneral,
}: {
  api: PluginManagerApi;
  projects: Project[];
  onOpenPlugins?: () => void;
  onOpenGeneral?: () => void;
}) {
  const [skills, setSkills] = useState<PluginSkillRecord[]>([]);
  const [plugins, setPlugins] = useState<PluginRecord[]>([]);
  const [skillScopes, setSkillScopes] = useState<SkillScopeRecord[]>([]);
  const [skillEvents, setSkillEvents] = useState<SkillUsageEvent[]>([]);
  const [query, setQuery] = useState('');
  const [originFilter, setOriginFilter] = useState<'all' | 'learned' | 'plugin'>('all');
  const [scopeFilter, setScopeFilter] = useState<'all' | 'global' | 'project' | 'disabled'>('all');
  const [selectedSkillId, setSelectedSkillId] = useState('');
  const [preview, setPreview] = useState<{ skill: PluginSkillRecord; content: string } | null>(null);
  const [deletingSkill, setDeletingSkill] = useState<PluginSkillRecord | null>(null);
  const deleteCancelRef = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useTransientError();
  const [notice, setNotice] = useState('');

  async function refresh(nextSkillId = selectedSkillId) {
    const [skillRows, pluginRows, scopes, events] = await Promise.all([
      api.listSkills(),
      api.listPlugins(),
      api.listSkillScopes(),
      api.listSkillUsageEvents(60),
    ]);
    setSkills(skillRows);
    setPlugins(pluginRows);
    setSkillScopes(scopes);
    setSkillEvents(events);
    const targetId = skillRows.some(item => item.id === nextSkillId) ? nextSkillId : skillRows[0]?.id ?? '';
    setSelectedSkillId(targetId);
  }

  useEffect(() => {
    void refresh('').catch(reason => setError(safeError(reason)));
  }, [api]);

  useEffect(() => {
    if (deletingSkill) deleteCancelRef.current?.focus();
  }, [deletingSkill?.id]);

  const pluginMap = useMemo(() => new Map(plugins.map(plugin => [plugin.id, plugin])), [plugins]);

  function scopeValue(skillId: string): string {
    const saved = skillScopes.find(item => item.skillId === skillId);
    return saved?.scope === 'global'
      ? 'global'
      : saved?.scope === 'project' && saved.projectId
        ? `project:${saved.projectId}`
        : 'disabled';
  }

  function scopeCategory(skillId: string): 'global' | 'project' | 'disabled' {
    const saved = skillScopes.find(item => item.skillId === skillId);
    if (saved?.scope === 'global') return 'global';
    if (saved?.scope === 'project' && saved.projectId) return 'project';
    return 'disabled';
  }

  const filteredSkills = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return skills.filter(skill => {
      const plugin = pluginMap.get(skill.pluginId);
      const isLearned = plugin?.origin === 'learned';
      if (originFilter === 'learned' && !isLearned) return false;
      if (originFilter === 'plugin' && isLearned) return false;
      if (scopeFilter !== 'all' && scopeCategory(skill.id) !== scopeFilter) return false;
      if (!needle) return true;
      const text = `${skill.name} ${skill.description} ${plugin?.name ?? ''}`.toLowerCase();
      return text.includes(needle);
    });
  }, [skills, pluginMap, skillScopes, query, originFilter, scopeFilter]);

  const selectedSkill = useMemo(
    () => filteredSkills.find(item => item.id === selectedSkillId) ?? filteredSkills[0] ?? null,
    [filteredSkills, selectedSkillId],
  );
  const selectedPlugin = selectedSkill ? pluginMap.get(selectedSkill.pluginId) : undefined;

  const selectedSkillEvents = useMemo(() => {
    if (!selectedSkill) return skillEvents.slice(0, 15);
    const matched = skillEvents.filter(event => event.skillId === selectedSkill.id);
    return (matched.length ? matched : skillEvents).slice(0, 15);
  }, [skillEvents, selectedSkill]);

  async function run(label: string, work: () => Promise<unknown>, success: string) {
    setBusy(label);
    setError('');
    setNotice('');
    try {
      await work();
      await refresh(selectedSkill?.id ?? '');
      setNotice(success);
    } catch (reason) {
      setError(safeError(reason));
    } finally {
      setBusy('');
    }
  }

  async function showSkill(skill: PluginSkillRecord) {
    setSelectedSkillId(skill.id);
    setBusy(`preview:${skill.id}`);
    setError('');
    try {
      const result = await api.previewSkill(skill.id);
      setPreview({ skill: result.skill, content: result.content });
    } catch (reason) {
      setError(safeError(reason));
    } finally {
      setBusy('');
    }
  }

  function setScope(skillId: string, value: string) {
    const input = value === 'global'
      ? { skillId, scope: 'global' as const }
      : value.startsWith('project:')
        ? { skillId, scope: 'project' as const, projectId: value.slice('project:'.length) }
        : { skillId, scope: 'disabled' as const };
    void run(`scope:${skillId}`, () => api.setSkillScope(input), '技能推荐范围已更新。');
  }

  async function confirmDeleteSkill() {
    if (!deletingSkill) return;
    const target = deletingSkill;
    setBusy(`delete:${target.id}`);
    setError('');
    setNotice('');
    try {
      await api.deleteSkill(target.id);
      setDeletingSkill(null);
      if (preview?.skill.id === target.id) setPreview(null);
      await refresh(selectedSkillId === target.id ? '' : selectedSkillId);
      setNotice(`技能「${target.name}」已删除。`);
    } catch (reason) {
      setError(safeError(reason));
    } finally {
      setBusy('');
    }
  }

  const learnedCount = useMemo(
    () => skills.filter(skill => pluginMap.get(skill.pluginId)?.origin === 'learned').length,
    [skills, pluginMap],
  );
  const activeCount = useMemo(
    () => skills.filter(skill => scopeCategory(skill.id) !== 'disabled').length,
    [skills, skillScopes],
  );

  return (
    <section className="skills-manager" aria-label="技能管理">
      <header className="skills-manager-heading">
        <div>
          <h3>技能管理</h3>
          <p>集中管理插件自带技能与会话自动沉淀技能，配置全局/项目推荐范围并预览 SKILL.md。</p>
        </div>
        <div className="skills-manager-actions">
          {onOpenGeneral && (
            <button type="button" className="secondary-button" onClick={onOpenGeneral}>
              自动沉淀设置
            </button>
          )}
          {onOpenPlugins && (
            <button type="button" className="secondary-button" onClick={onOpenPlugins}>
              前往插件管理
            </button>
          )}
          <button
            type="button"
            className="icon-button"
            aria-label="刷新技能列表"
            title="刷新技能列表"
            disabled={!!busy}
            onClick={() => void run('refresh', () => Promise.resolve(), '技能列表已刷新。')}
          >
            <Icon name="refresh" />
          </button>
        </div>
      </header>

      <div className="skills-summary-bar">
        <span>全部技能：<strong>{skills.length}</strong></span>
        <span>已启用推荐：<strong>{activeCount}</strong></span>
        <span>自动沉淀：<strong>{learnedCount}</strong></span>
      </div>

      <div className="skills-filter-bar">
        <input
          aria-label="搜索技能"
          value={query}
          onChange={event => setQuery(event.target.value)}
          placeholder="按技能名称、描述或所属插件搜索"
        />
        <select aria-label="按技能来源筛选" value={originFilter} onChange={event => setOriginFilter(event.target.value as typeof originFilter)}>
          <option value="all">全部来源</option>
          <option value="learned">仅自动沉淀</option>
          <option value="plugin">仅插件导入</option>
        </select>
        <select aria-label="按生效范围筛选" value={scopeFilter} onChange={event => setScopeFilter(event.target.value as typeof scopeFilter)}>
          <option value="all">全部范围</option>
          <option value="global">全局生效</option>
          <option value="project">按项目生效</option>
          <option value="disabled">已停用</option>
        </select>
      </div>

      {error && <div className="form-error" role="alert"><Icon name="alert" />{error}</div>}
      {notice && <div className="settings-notice" role="status"><Icon name="check" />{notice}</div>}

      <div className="skills-manager-grid">
        <div className="skills-list" role="list" aria-label="技能列表">
          {!filteredSkills.length && (
            <div className="settings-empty">当前筛选条件下暂无技能。可在「插件管理」导入插件，或在「通用设置」开启会话自动沉淀。</div>
          )}
          {filteredSkills.map(skill => {
            const plugin = pluginMap.get(skill.pluginId);
            const isLearned = plugin?.origin === 'learned';
            const isSelected = selectedSkill?.id === skill.id;
            const currentScope = scopeValue(skill.id);
            return (
              <div key={skill.id} className={`skills-row${isSelected ? ' selected' : ''}`} role="listitem">
                <button
                  type="button"
                  className="skills-row-main"
                  onClick={() => {
                    setSelectedSkillId(skill.id);
                    if (preview?.skill.id !== skill.id) setPreview(null);
                  }}
                >
                  <div className="skills-row-title">
                    <strong>{skill.name}</strong>
                    <span className={`skills-origin-badge ${isLearned ? 'learned' : 'plugin'}`}>
                      {isLearned ? '自动沉淀' : '插件'}
                    </span>
                  </div>
                  <p>{skill.description || '暂无技能描述'}</p>
                  <small>所属插件：{plugin?.name ?? skill.pluginId}</small>
                </button>
                <div className="skills-row-controls">
                  <select
                    aria-label={`技能 ${skill.name} 生效范围`}
                    value={currentScope}
                    disabled={!!busy}
                    onChange={event => setScope(skill.id, event.target.value)}
                  >
                    <option value="disabled">停用推荐</option>
                    <option value="global">全局生效</option>
                    {projects.map(project => (
                      <option key={project.id} value={`project:${project.id}`}>仅项目：{project.name}</option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="secondary-button"
                    disabled={!!busy}
                    onClick={() => void showSkill(skill)}
                  >
                    {busy === `preview:${skill.id}` ? '读取中…' : '预览'}
                  </button>
                  <button
                    type="button"
                    className="danger-button"
                    aria-label={`删除技能 ${skill.name}`}
                    disabled={!!busy}
                    onClick={() => setDeletingSkill(skill)}
                  >
                    删除
                  </button>
                </div>
              </div>
            );
          })}
        </div>

        <aside className="skills-detail" aria-label="技能详情与调用记录">
          {selectedSkill ? (
            <>
              <div className="skills-detail-header">
                <div>
                  <h4>{selectedSkill.name}</h4>
                  <p>{selectedSkill.description || '暂无描述'}</p>
                </div>
                <div className="skills-detail-actions">
                  {selectedPlugin && selectedPlugin.trustStatus === 'trusted' && (
                    <button
                      type="button"
                      className="secondary-button"
                      disabled={!!busy}
                      onClick={() => void run(
                        `plugin-toggle:${selectedPlugin.id}`,
                        () => api.enablePlugin(selectedPlugin.id, selectedPlugin.status === 'disabled'),
                        selectedPlugin.status === 'disabled' ? '所属插件已启用。' : '所属插件已停用。',
                      )}
                    >
                      {selectedPlugin.status === 'disabled' ? '启用所属插件' : '停用所属插件'}
                    </button>
                  )}
                  <button
                    type="button"
                    className="danger-button"
                    disabled={!!busy}
                    onClick={() => setDeletingSkill(selectedSkill)}
                  >
                    删除技能
                  </button>
                </div>
              </div>
              <div className="skills-detail-meta">
                <span>所属插件：{selectedPlugin?.name ?? selectedSkill.pluginId}</span>
                <span>插件状态：{selectedPlugin?.status === 'disabled' ? '已停用' : '可用'}</span>
              </div>
              <div className="skills-preview-box">
                <div className="skills-preview-title">
                  <strong>SKILL.md 预览</strong>
                  <button type="button" className="secondary-button" disabled={!!busy} onClick={() => void showSkill(selectedSkill)}>
                    {preview?.skill.id === selectedSkill.id ? '重新读取' : '加载内容'}
                  </button>
                </div>
                {preview?.skill.id === selectedSkill.id ? (
                  <pre>{preview.content}</pre>
                ) : (
                  <p className="field-hint">点击“预览”或“加载内容”查看该技能的完整指令正文。</p>
                )}
              </div>
              <div className="skills-events-box">
                <strong>近期调用记录</strong>
                {!selectedSkillEvents.length ? (
                  <p className="field-hint">暂无技能调用记录。</p>
                ) : (
                  <ul>
                    {selectedSkillEvents.map((event, index) => (
                      <li key={event.id ?? `${event.skillId}-${event.createdAt}-${index}`}>
                        <span>{skillEventNames[event.eventType] ?? event.eventType}</span>
                        <small>{new Date(event.createdAt).toLocaleString('zh-CN')}</small>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </>
          ) : (
            <p className="field-hint">选择左侧技能查看详情、预览正文与调用记录。</p>
          )}
        </aside>
      </div>
      {deletingSkill && (
        <div
          className="modal-backdrop provider-delete-backdrop"
          onMouseDown={event => { if (event.target === event.currentTarget && !busy) setDeletingSkill(null); }}
          onKeyDown={event => { if (event.key === 'Escape' && !busy) { event.preventDefault(); event.stopPropagation(); setDeletingSkill(null); } }}
        >
          <div className="settings-modal provider-delete-modal" role="alertdialog" aria-modal="true" aria-labelledby="skill-delete-title" aria-describedby="skill-delete-desc">
            <div className="modal-heading">
              <span className="modal-icon provider-delete-icon"><Icon name="alert" /></span>
              <div><h2 id="skill-delete-title">确认删除技能</h2><p>删除后无法撤销</p></div>
              <button type="button" className="icon-button" aria-label="关闭删除确认" disabled={!!busy} onClick={() => setDeletingSkill(null)}><Icon name="close" /></button>
            </div>
            <p id="skill-delete-desc" className="provider-delete-message">
              确认删除技能“{deletingSkill.name}”吗？
              {pluginMap.get(deletingSkill.pluginId)?.origin === 'learned'
                ? ' 删除后将同时清理对应的自动沉淀插件目录，且系统不会再次从同一来源重复生成。'
                : ' 删除后该技能将从本地推荐与技能列表中移除。'}
            </p>
            <div className="modal-actions">
              <button ref={deleteCancelRef} type="button" className="secondary-button" onClick={() => setDeletingSkill(null)} disabled={!!busy}>取消</button>
              <button type="button" className="danger-button provider-delete-confirm-button" disabled={!!busy} onClick={() => void confirmDeleteSkill()}>
                {busy === `delete:${deletingSkill.id}` ? '正在删除…' : '确认删除'}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

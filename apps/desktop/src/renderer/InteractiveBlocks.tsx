import { useState, type FormEvent } from 'react';
import { Icon } from './ui';

export interface InteractiveFormOption {
  label: string;
  value: string;
  description?: string;
}

export interface InteractiveFormQuestion {
  id: string;
  label: string;
  type: 'text' | 'single' | 'multi';
  placeholder?: string;
  defaultValue?: string;
  defaultValues?: string[];
  options?: InteractiveFormOption[];
  allowCustom?: boolean;
  customPlaceholder?: string;
  required?: boolean;
}

export interface InteractiveFormSpec {
  title?: string;
  description?: string;
  submitLabel?: string;
  questions: InteractiveFormQuestion[];
}

export interface InteractiveFollowupItem {
  label: string;
  prompt: string;
  description?: string;
}

export interface InteractiveFollowupsSpec {
  title?: string;
  items: InteractiveFollowupItem[];
}

export type InteractiveBlockSubmit = (prompt: string) => void | boolean | Promise<void | boolean>;

const MAX_FORM_QUESTIONS = 10;
const MAX_FORM_OPTIONS = 12;
const MAX_FOLLOWUP_ITEMS = 6;
const OTHER_OPTION_VALUE = '__jg_other__';

function hasExplicitOtherOption(options?: InteractiveFormOption[]): boolean {
  return Boolean(options?.some(item => /^(其他|其它)/.test(item.label.trim())));
}

function cleanText(value: unknown, maxLength = 240): string {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}

function normalizeOptions(raw: unknown): InteractiveFormOption[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const result: InteractiveFormOption[] = [];
  for (const item of raw) {
    let label = '';
    let value = '';
    let description = '';
    if (typeof item === 'string') {
      label = cleanText(item, 120);
      value = label;
    } else if (item && typeof item === 'object') {
      const record = item as Record<string, unknown>;
      label = cleanText(record.label ?? record.title ?? record.text ?? record.value, 120);
      value = cleanText(record.value ?? record.label ?? record.title ?? record.text, 120);
      description = cleanText(record.description ?? record.hint, 160);
    }
    if (!label || !value || seen.has(value)) continue;
    seen.add(value);
    result.push({ label, value, ...(description ? { description } : {}) });
    if (result.length >= MAX_FORM_OPTIONS) break;
  }
  return result;
}

function normalizeQuestionType(raw: unknown, hasOptions: boolean): 'text' | 'single' | 'multi' {
  const normalized = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (['text', 'input', 'textarea', 'string'].includes(normalized)) return 'text';
  if (['multi', 'multiple', 'checkbox', 'checkboxes'].includes(normalized)) return 'multi';
  if (['single', 'radio', 'select', 'choice'].includes(normalized)) return 'single';
  return hasOptions ? 'single' : 'text';
}

function resolveOptionValue(options: InteractiveFormOption[], raw: unknown): string | undefined {
  const text = cleanText(raw, 120);
  if (!text) return undefined;
  const matched = options.find(item => item.value === text || item.label === text);
  return matched?.value;
}

export function parseInteractiveForm(rawJson: string): InteractiveFormSpec | null {
  let parsed: unknown;
  try { parsed = JSON.parse(rawJson.trim()); } catch { return null; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const rawQuestions = Array.isArray(record.questions) ? record.questions : Array.isArray(record.fields) ? record.fields : [];
  const questions: InteractiveFormQuestion[] = [];
  const usedIds = new Set<string>();
  for (let i = 0; i < rawQuestions.length && questions.length < MAX_FORM_QUESTIONS; i++) {
    const entry = rawQuestions[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;
    const label = cleanText(item.label ?? item.question ?? item.title, 200);
    if (!label) continue;
    const options = normalizeOptions(item.options ?? item.choices);
    const type = normalizeQuestionType(item.type, options.length > 0);
    const allowCustom = item.allowCustom === false || item.allowOther === false
      ? false
      : (Boolean(item.allowCustom ?? item.allowOther) || ((type === 'single' || type === 'multi') && !hasExplicitOtherOption(options)));
    if (type !== 'text' && options.length === 0 && !allowCustom) continue;
    let id = cleanText(item.id ?? item.key ?? item.name, 64) || `q${questions.length + 1}`;
    if (usedIds.has(id)) id = `${id}_${questions.length + 1}`;
    usedIds.add(id);
    const placeholder = cleanText(item.placeholder ?? item.hint, 120);
    const customPlaceholder = cleanText(item.customPlaceholder, 120);
    const rawDefault = item.defaultValue ?? item.default;
    const rawDefaults = item.defaultValues ?? (Array.isArray(rawDefault) ? rawDefault : undefined);
    const defaultValue = type === 'text'
      ? cleanText(rawDefault, 200)
      : type === 'single'
        ? resolveOptionValue(options, rawDefault)
        : undefined;
    const defaultValues = type === 'multi' && Array.isArray(rawDefaults)
      ? [...new Set(rawDefaults.map(val => resolveOptionValue(options, val)).filter((val): val is string => Boolean(val)))]
      : undefined;
    questions.push({
      id,
      label,
      type,
      ...(placeholder ? { placeholder } : {}),
      ...(defaultValue ? { defaultValue } : {}),
      ...(defaultValues?.length ? { defaultValues } : {}),
      ...(options.length ? { options } : {}),
      ...(allowCustom ? { allowCustom: true } : {}),
      ...(customPlaceholder ? { customPlaceholder } : {}),
      ...(item.required ? { required: true } : {}),
    });
  }
  if (!questions.length) return null;
  const title = cleanText(record.title, 120);
  const description = cleanText(record.description ?? record.subtitle, 240);
  const submitLabel = cleanText(record.submitLabel ?? record.buttonLabel, 48);
  return {
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    ...(submitLabel ? { submitLabel } : {}),
    questions,
  };
}

export function parseInteractiveFollowups(rawJson: string): InteractiveFollowupsSpec | null {
  let parsed: unknown;
  try { parsed = JSON.parse(rawJson.trim()); } catch { return null; }
  let title = '';
  let rawItems: unknown[] = [];
  if (Array.isArray(parsed)) {
    rawItems = parsed;
  } else if (parsed && typeof parsed === 'object') {
    const record = parsed as Record<string, unknown>;
    title = cleanText(record.title ?? record.heading ?? record.label, 120);
    if (Array.isArray(record.items)) rawItems = record.items;
    else if (Array.isArray(record.suggestions)) rawItems = record.suggestions;
    else if (Array.isArray(record.options)) rawItems = record.options;
  } else {
    return null;
  }
  const items: InteractiveFollowupItem[] = [];
  const seen = new Set<string>();
  for (const entry of rawItems) {
    let label = '';
    let prompt = '';
    let description = '';
    if (typeof entry === 'string') {
      label = cleanText(entry, 120);
      prompt = cleanText(entry, 500);
    } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const record = entry as Record<string, unknown>;
      label = cleanText(record.label ?? record.title ?? record.text, 120);
      prompt = cleanText(record.prompt ?? record.query ?? record.message ?? record.label ?? record.title ?? record.text, 500);
      description = cleanText(record.description ?? record.hint, 160);
    }
    if (!label || !prompt || seen.has(label)) continue;
    seen.add(label);
    items.push({ label, prompt, ...(description ? { description } : {}) });
    if (items.length >= MAX_FOLLOWUP_ITEMS) break;
  }
  if (!items.length) return null;
  return { ...(title ? { title } : {}), items };
}

export interface InteractiveFormAnswers {
  textValues: Record<string, string>;
  singleValues: Record<string, string>;
  multiValues: Record<string, string[]>;
  customValues: Record<string, string>;
}

export function createInitialFormAnswers(spec: InteractiveFormSpec): InteractiveFormAnswers {
  const textValues: Record<string, string> = {};
  const singleValues: Record<string, string> = {};
  const multiValues: Record<string, string[]> = {};
  const customValues: Record<string, string> = {};
  for (const question of spec.questions) {
    if (question.type === 'text') {
      textValues[question.id] = question.defaultValue ?? '';
    } else if (question.type === 'single') {
      singleValues[question.id] = question.defaultValue ?? '';
    } else {
      multiValues[question.id] = question.defaultValues ? [...question.defaultValues] : [];
    }
    if (question.allowCustom) customValues[question.id] = '';
  }
  return { textValues, singleValues, multiValues, customValues };
}

export function formatInteractiveFormSubmission(spec: InteractiveFormSpec, answers: InteractiveFormAnswers): string {
  const lines: string[] = [];
  if (spec.title) lines.push(`【${spec.title}】`);
  for (let i = 0; i < spec.questions.length; i++) {
    const question = spec.questions[i];
    const cleanLabel = question.label.replace(/^\d+[.、)\s]+/, '').trim() || question.label;
    const prefix = `${i + 1}. ${cleanLabel}`;
    if (question.type === 'text') {
      const value = (answers.textValues[question.id] ?? '').trim();
      lines.push(`${prefix}：${value || '未填写'}`);
    } else if (question.type === 'single') {
      const selected = answers.singleValues[question.id] ?? '';
      const custom = (answers.customValues[question.id] ?? '').trim();
      if (selected === OTHER_OPTION_VALUE) {
        lines.push(`${prefix}：其他：${custom || '未填写'}`);
      } else {
        const optionLabel = question.options?.find(item => item.value === selected)?.label ?? selected;
        const parts = [optionLabel, custom].filter(Boolean);
        lines.push(`${prefix}：${parts.length ? parts.join('（补充：') + (optionLabel && custom ? '）' : '') : '未选择'}`);
      }
    } else {
      const selected = (answers.multiValues[question.id] ?? []).filter(val => val !== OTHER_OPTION_VALUE);
      const optionLabels = selected.map(val => question.options?.find(item => item.value === val)?.label ?? val);
      const custom = (answers.customValues[question.id] ?? '').trim();
      if (custom) optionLabels.push(custom);
      lines.push(`${prefix}：${optionLabels.length ? optionLabels.join('、') : '未选择'}`);
    }
  }
  return lines.join('\n');
}

export function hasAnyFormAnswer(spec: InteractiveFormSpec, answers: InteractiveFormAnswers): boolean {
  return spec.questions.some(question => {
    if (question.type === 'text') return Boolean((answers.textValues[question.id] ?? '').trim());
    if (question.type === 'single') {
      const selected = answers.singleValues[question.id] ?? '';
      if (selected === OTHER_OPTION_VALUE) return Boolean((answers.customValues[question.id] ?? '').trim());
      return Boolean(selected || (answers.customValues[question.id] ?? '').trim());
    }
    const multiSelected = (answers.multiValues[question.id] ?? []).filter(val => val !== OTHER_OPTION_VALUE);
    return multiSelected.length > 0 || Boolean((answers.customValues[question.id] ?? '').trim());
  });
}

export function InteractiveBlockLoading({ kind }: { kind: 'form' | 'followups' | 'cards' }) {
  return <div className="interactive-block-loading" role="status" aria-live="polite">
    <span className="interactive-loading-dots" aria-hidden="true"><span /><span /><span /></span>
    <span>{kind === 'form' ? '正在生成交互选项表单…' : kind === 'cards' ? '正在生成图文卡片…' : '正在生成后续深入引导…'}</span>
  </div>;
}

export function InteractiveFormCard({
  spec,
  interactive = false,
  onSubmit,
}: {
  spec: InteractiveFormSpec;
  interactive?: boolean;
  onSubmit?: InteractiveBlockSubmit;
}) {
  const [answers, setAnswers] = useState<InteractiveFormAnswers>(() => createInitialFormAnswers(spec));
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const canInteract = interactive && Boolean(onSubmit) && !submitted && !submitting;
  const hasAnswer = hasAnyFormAnswer(spec, answers);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (!canInteract || !onSubmit || !hasAnswer) return;
    const payload = formatInteractiveFormSubmission(spec, answers);
    setSubmitting(true);
    try {
      const result = await onSubmit(payload);
      if (result !== false) setSubmitted(true);
    } finally {
      setSubmitting(false);
    }
  }

  function toggleMulti(questionId: string, optionValue: string) {
    if (!canInteract) return;
    setAnswers(current => {
      const existing = current.multiValues[questionId] ?? [];
      const next = existing.includes(optionValue)
        ? existing.filter(item => item !== optionValue)
        : [...existing, optionValue];
      return { ...current, multiValues: { ...current.multiValues, [questionId]: next } };
    });
  }

  return <form className={`interactive-form-card ${submitted ? 'submitted' : ''} ${!interactive ? 'readonly' : ''}`} onSubmit={event => void handleSubmit(event)} aria-label={spec.title || '交互确认表单'}>
    {(spec.title || spec.description) && <div className="interactive-form-header">
      {spec.title && <strong className="interactive-form-title">{spec.title}</strong>}
      {spec.description && <p className="interactive-form-desc">{spec.description}</p>}
    </div>}
    <div className="interactive-form-questions">
      {spec.questions.map((question, index) => {
        const displayLabel = /^\d+[.、)\s]/.test(question.label) ? question.label : `${index + 1}. ${question.label}`;
        return <fieldset className="interactive-question" key={question.id} disabled={!canInteract}>
          <legend className="interactive-question-label">{displayLabel}</legend>
          {question.type === 'text' ? (
            <input
              type="text"
              className="interactive-text-input"
              placeholder={question.placeholder || '请输入…'}
              value={answers.textValues[question.id] ?? ''}
              onChange={event => {
                const value = event.target.value;
                setAnswers(current => ({ ...current, textValues: { ...current.textValues, [question.id]: value } }));
              }}
            />
          ) : question.type === 'single' ? (
            <div className="interactive-options" role="radiogroup" aria-label={displayLabel}>
              {(question.options ?? []).map(option => {
                const checked = answers.singleValues[question.id] === option.value;
                return <label className={`interactive-option ${checked ? 'selected' : ''}`} key={option.value}>
                  <input
                    type="radio"
                    name={`jg-form-${question.id}`}
                    value={option.value}
                    checked={checked}
                    onChange={() => setAnswers(current => ({ ...current, singleValues: { ...current.singleValues, [question.id]: option.value } }))}
                  />
                  <span className="interactive-option-indicator radio" aria-hidden="true" />
                  <span className="interactive-option-body">
                    <span className="interactive-option-label">{option.label}</span>
                    {option.description && <span className="interactive-option-desc">{option.description}</span>}
                  </span>
                </label>;
              })}
              {question.allowCustom && !hasExplicitOtherOption(question.options) && <>
                <label className={`interactive-option ${answers.singleValues[question.id] === OTHER_OPTION_VALUE ? 'selected' : ''}`}>
                  <input
                    type="radio"
                    name={`jg-form-${question.id}`}
                    value={OTHER_OPTION_VALUE}
                    checked={answers.singleValues[question.id] === OTHER_OPTION_VALUE}
                    onChange={() => setAnswers(current => ({ ...current, singleValues: { ...current.singleValues, [question.id]: OTHER_OPTION_VALUE } }))}
                  />
                  <span className="interactive-option-indicator radio" aria-hidden="true" />
                  <span className="interactive-option-body">
                    <span className="interactive-option-label">其他</span>
                  </span>
                </label>
                {answers.singleValues[question.id] === OTHER_OPTION_VALUE && <input
                  type="text"
                  className="interactive-text-input interactive-custom-input"
                  placeholder={question.customPlaceholder || '请输入其他内容…'}
                  value={answers.customValues[question.id] ?? ''}
                  onChange={event => {
                    const value = event.target.value;
                    setAnswers(current => ({ ...current, customValues: { ...current.customValues, [question.id]: value } }));
                  }}
                />}
              </>}
            </div>
          ) : (
            <div className="interactive-options">
              {(question.options ?? []).map(option => {
                const checked = (answers.multiValues[question.id] ?? []).includes(option.value);
                return <label className={`interactive-option ${checked ? 'selected' : ''}`} key={option.value}>
                  <input
                    type="checkbox"
                    value={option.value}
                    checked={checked}
                    onChange={() => toggleMulti(question.id, option.value)}
                  />
                  <span className="interactive-option-indicator checkbox" aria-hidden="true" />
                  <span className="interactive-option-body">
                    <span className="interactive-option-label">{option.label}</span>
                    {option.description && <span className="interactive-option-desc">{option.description}</span>}
                  </span>
                </label>;
              })}
              {question.allowCustom && !hasExplicitOtherOption(question.options) && <>
                <label className={`interactive-option ${(answers.multiValues[question.id] ?? []).includes(OTHER_OPTION_VALUE) ? 'selected' : ''}`}>
                  <input
                    type="checkbox"
                    value={OTHER_OPTION_VALUE}
                    checked={(answers.multiValues[question.id] ?? []).includes(OTHER_OPTION_VALUE)}
                    onChange={() => toggleMulti(question.id, OTHER_OPTION_VALUE)}
                  />
                  <span className="interactive-option-indicator checkbox" aria-hidden="true" />
                  <span className="interactive-option-body">
                    <span className="interactive-option-label">其他</span>
                  </span>
                </label>
                {(answers.multiValues[question.id] ?? []).includes(OTHER_OPTION_VALUE) && <input
                  type="text"
                  className="interactive-text-input interactive-custom-input"
                  placeholder={question.customPlaceholder || '请输入其他内容…'}
                  value={answers.customValues[question.id] ?? ''}
                  onChange={event => {
                    const value = event.target.value;
                    setAnswers(current => ({ ...current, customValues: { ...current.customValues, [question.id]: value } }));
                  }}
                />}
              </>}
            </div>
          )}
        </fieldset>;
      })}
    </div>
    <div className="interactive-form-footer">
      <button type="submit" className="interactive-form-submit" disabled={!canInteract || !hasAnswer}>
        {submitted ? <><Icon name="check" />已提交</> : submitting ? '正在提交…' : !interactive ? '历史表单（只读）' : (spec.submitLabel || '提交')}
      </button>
    </div>
  </form>;
}

export function InteractiveFollowupsCard({
  spec,
  interactive = false,
  onSelect,
}: {
  spec: InteractiveFollowupsSpec;
  interactive?: boolean;
  onSelect?: InteractiveBlockSubmit;
}) {
  const [selectedLabel, setSelectedLabel] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const canInteract = interactive && Boolean(onSelect) && !selectedLabel && !submitting;

  async function handleSelect(item: InteractiveFollowupItem) {
    if (!canInteract || !onSelect) return;
    setSubmitting(true);
    try {
      const result = await onSelect(item.prompt);
      if (result !== false) setSelectedLabel(item.label);
    } finally {
      setSubmitting(false);
    }
  }

  return <section className={`interactive-followups ${selectedLabel ? 'submitted' : ''} ${!interactive ? 'readonly' : ''}`} aria-label={spec.title || '继续深入引导'}>
    <div className="interactive-followups-title">{spec.title || '接下来可以继续深入'}</div>
    <div className="interactive-followups-list">
      {spec.items.map(item => {
        const chosen = selectedLabel === item.label;
        return <button
          type="button"
          key={item.label}
          className={`interactive-followup-button ${chosen ? 'chosen' : ''}`}
          disabled={!canInteract}
          title={item.prompt}
          onClick={() => void handleSelect(item)}
        >
          <span className="interactive-followup-content">
            <span className="interactive-followup-label">{item.label}</span>
            {item.description && <span className="interactive-followup-desc">{item.description}</span>}
          </span>
          <Icon name={chosen ? 'check' : 'arrow'} />
        </button>;
      })}
    </div>
  </section>;
}

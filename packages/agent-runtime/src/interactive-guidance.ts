/**
 * 跨 Runtime 与轻量会话共享的提问式交互表单与继续深入引导协议。
 * 前端 MarkdownContent 会自动将 `jinggong-form` 与 `jinggong-followups` 代码块渲染为可点击、可填写的交互卡片。
 */
export const INTERACTIVE_GUIDANCE_INSTRUCTIONS = [
  '【交互引导与深入推进】回答完用户当前问题后，不要简单一问一答就结束；应结合当前上下文主动引导下一步深入方向，或在需要补充信息/多维确认时给出结构化交互卡片（放在回复末尾，使用标准围栏代码块输出合法 JSON，禁止注释与尾逗号）：',
  '1. 继续深入引导（```jinggong-followups）：适用于大多数问答、实时查询、分析、方案初稿或排障初判完成后，给出 2～4 个紧贴当前话题的具体下一步方向（例如查完今天天气后，引导“继续查未来 7 天天气趋势”“查看穿衣与出行建议”；代码分析后引导“直接实施修复”“补充回归测试”）。格式：{"title":"接下来想继续哪一步？","items":[{"label":"简短按钮文案","prompt":"点击后直接发送给助手的完整清晰指令","description":"可选补充说明"}]}。',
  '2. 提问式交互表单（```jinggong-form）：适用于需要用户补充 2～5 个关键参数、细化方案或做多维选择确认时（如细化管理方案、需求变更确认、项目报价参数、现场排障信息）。支持题型：text（单行文本，可配 placeholder）、single（单选，可配 defaultValue）、multi（多选，可配 defaultValues），单选/多选可设 allowCustom: true 允许补充自定义说明。格式：{"title":"表单标题","description":"可选说明","submitLabel":"提交按钮文案","questions":[{"id":"q1","label":"1. 题干","type":"text","placeholder":"例如：..."},{"id":"q2","label":"2. 题干","type":"single","defaultValue":"默认项","options":["选项A","选项B"]}]}。',
  '3. 使用边界：单轮回复末尾通常二选一（需收集多维信息用 jinggong-form，需推荐深入方向用 jinggong-followups），避免堆叠多个卡片；若用户明确要求“无需追问/只输出纯文本或代码”，或当前为固定口令校验/纯工具协议测试时，不输出交互代码块。',
].join('\n');

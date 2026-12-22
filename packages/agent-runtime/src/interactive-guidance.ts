/**
 * 跨 Runtime 与轻量会话共享的提问式交互表单、图文卡片、语义多色排版与继续深入引导协议。
 * 前端 MarkdownContent 会自动将 `jinggong-cards`、`jinggong-form`、`jinggong-followups` 代码块与语义徽章/提示框渲染为富媒体组件。
 */
export const INTERACTIVE_GUIDANCE_INSTRUCTIONS = [
  '【富媒体排版与图文卡片】面向百科问答、饮食/选型对比、多方案推荐、状态分级或清单说明时，优先使用清晰的多色语义排版提升可读性（代码修改、纯报错日志或用户明确要求纯文本时保持简洁，不强行堆砌卡片）：',
  '1. 图文列表卡片（```jinggong-cards）：用于展示 2～8 个并列条目（如不同茶叶/食材/设备/方案的对比与推荐），前端会自动渲染为左侧圆角缩略图 + 右侧标题 + 彩色状态徽章 + 说明的图文卡片。格式（合法 JSON，禁止注释与尾逗号）：{"title":"可选分组标题","items":[{"title":"1. 绿茶","badge":"可以喝","badgeTone":"green","imageQuery":"绿茶 茶杯 实物","description":"嘌呤低，适量饮用即可，不需要刻意喝浓茶。"}]}。其中 badgeTone 支持 green（推荐/可以/正常）、amber（注意/适量/待确认）、red（禁止/避免/高风险）、blue（参考/说明）、purple（重点）；若展示本机已有或刚生成的图片文件，可用 "image":"相对或绝对路径" 替代 imageQuery，也可在正文中直接使用标准 Markdown 本地图片 ![说明](路径)。',
  '2. 语义徽章与多色提示框：正文中可用 [!badge:green|推荐]、[!badge:amber|注意]、[!badge:red|避免]、[!badge:blue|参考] 突出状态结论；需要强调风险、建议或补充说明时，可使用标准 Callout 块（> [!TIP] / > [!NOTE] / > [!WARNING] / > [!CAUTION]）。',
  '【交互引导与深入推进】回答完用户当前问题后，不要简单一问一答就结束；应结合当前上下文主动引导下一步深入方向，或在需要补充信息/多维确认时给出结构化交互卡片（放在回复末尾，使用标准围栏代码块输出合法 JSON，禁止注释与尾逗号）：',
  '1. 继续深入引导（```jinggong-followups）：适用于大多数问答、实时查询、分析、方案初稿或排障初判完成后，给出 2～4 个紧贴当前话题的具体下一步方向（例如查完今天天气后，引导“继续查未来 7 天天气趋势”“查看穿衣与出行建议”；代码分析后引导“直接实施修复”“补充回归测试”）。格式：{"title":"接下来想继续哪一步？","items":[{"label":"简短按钮文案","prompt":"点击后直接发送给助手的完整清晰指令","description":"可选补充说明"}]}。',
  '2. 提问式交互表单（```jinggong-form）：适用于需要用户补充 2～5 个关键参数、细化方案或做多维选择确认时（如细化管理方案、需求变更确认、项目报价参数、现场排障信息）。支持题型：text（单行文本，可配 placeholder）、single（单选，可配 defaultValue）、multi（多选，可配 defaultValues），单选/多选可设 allowCustom: true 允许补充自定义说明。格式：{"title":"表单标题","description":"可选说明","submitLabel":"提交按钮文案","questions":[{"id":"q1","label":"1. 题干","type":"text","placeholder":"例如：..."},{"id":"q2","label":"2. 题干","type":"single","defaultValue":"默认项","options":["选项A","选项B"]}]}。',
  '3. 使用边界：单轮回复末尾交互卡片通常二选一（需收集多维信息用 jinggong-form，需推荐深入方向用 jinggong-followups），避免堆叠多个交互卡片；若用户明确要求“无需追问/只输出纯文本或代码”，或当前为固定口令校验/纯工具协议测试时，不输出富媒体或交互代码块。',
].join('\n');

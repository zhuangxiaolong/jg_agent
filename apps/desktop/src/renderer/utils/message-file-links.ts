const DEFAULT_APP_FILE_EXTENSIONS = /\.(?:doc|docx|xls|xlsx|xlsm|csv|ppt|pptx|pdf|md|markdown|rtf|odt|ods|odp|png|jpe?g|gif|webp|bmp|svg|ico|tiff?)$/i;

/**
 * 常见办公文档、Markdown 和图片等文件在会话中点击时，直接交给系统默认软件打开。
 */
export function isDefaultAppFilePath(filePath: string): boolean {
  const cleaned = filePath.trim().replace(/[?#].*$/, '');
  return DEFAULT_APP_FILE_EXTENSIONS.test(cleaned);
}

/**
 * 判断行内代码片段是否表示可点击打开的文件路径（兼容含空格的 Windows/UNC/文档路径）。
 */
export function isInlineFilePath(code: string): boolean {
  const value = code.trim();
  if (!value || /[\r\n]/.test(value)) return false;
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(value)) return false;
  const drivePath = /^[A-Za-z]:[\\/]/.test(value);
  const uncPath = /^\\\\[^\\/]+[\\/][^\\/]/.test(value);
  const hasSlash = /^\.\.?[\\/]/.test(value) || /[\\/]/.test(value);
  const afterDrive = drivePath ? value.slice(2) : value;
  if (/[:*?"<>|]/.test(afterDrive)) return false;
  if (drivePath || uncPath) return true;
  if (hasSlash) return !/\s/.test(value) || isDefaultAppFilePath(value);
  return isDefaultAppFilePath(value);
}

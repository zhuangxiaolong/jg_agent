const DEFAULT_APP_FILE_EXTENSIONS = /\.(?:doc|docx|xls|xlsx|xlsm|xlsb|csv|tsv|ppt|pptx|ppsx|pdf|md|markdown|mdx|rtf|odt|ods|odp|txt|epub|png|jpe?g|gif|webp|bmp|svg|ico|tiff?|avif|mp4|mov|webm|mp3|wav|m4a|flac|zip|7z|rar|tar|gz|tgz|bz2|xz|zst|nupkg|whl|jar|war|apk|ipa|html?|mhtml?|xhtml|xml|json|jsonl|ya?ml|toml|ini|sql|sha256|sha1|md5|sum|drawio|mmd|vsdx|xmind)$/i;

/**
 * 常见办公文档、网页 HTML、压缩包、图片、音视频、文本/数据及校验文件等在会话中点击时，直接交给系统默认软件打开。
 */
export function isDefaultAppFilePath(filePath: string): boolean {
  const cleaned = filePath.trim().replace(/[?#].*$/, '');
  return DEFAULT_APP_FILE_EXTENSIONS.test(cleaned);
}

/**
 * 将会话中的文件路径转换为项目内安全的相对路径；
 * 若路径位于项目外（如绝对路径或包含 `..` 的上级路径），返回 undefined，交由本机文件打开通道处理。
 */
export function projectRelativeMessagePath(filePath: string, projectPath?: string): string | undefined {
  if (!projectPath) return undefined;
  const normalized = filePath.trim().replace(/\\/g, '/');
  if (!normalized) return undefined;
  const root = projectPath.replace(/\\/g, '/').replace(/\/+$/, '');
  let relative: string;
  if (root && normalized.toLowerCase().startsWith(root.toLowerCase() + '/')) {
    relative = normalized.slice(root.length + 1);
  } else if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    return undefined;
  } else {
    relative = normalized;
  }
  relative = relative.replace(/^(?:\.\/)+/, '');
  if (!relative || relative.includes(':')) return undefined;
  const parts = relative.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) return undefined;
  return relative;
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

import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { isFontFamily, type SystemFont } from '../../../../packages/domain/src/conversation-typography';
import { listSystemFontsWithRust, resolveFastToolsBinary } from '../../../../packages/rust-accel/src';

const enumerateFonts = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName PresentationCore
$zh = [Windows.Markup.XmlLanguage]::GetLanguage('zh-cn')
$fonts = @([Windows.Media.Fonts]::SystemFontFamilies | ForEach-Object {
  $family = $_.Source
  $label = $_.FamilyNames[$zh]
  if (-not $label) { $label = $family }
  @{ family = $family; label = $label }
})
ConvertTo-Json -InputObject $fonts -Compress
`;

const runFile = promisify(execFile);
const fontOrder = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });

export async function listSystemFonts(): Promise<SystemFont[]> {
  if (resolveFastToolsBinary()) {
    try {
      const { fonts } = await listSystemFontsWithRust();
      const uniqueFonts = new Map<string, SystemFont>();
      for (const font of fonts) {
        if (!isFontFamily(font.family)) continue;
        const label = isFontFamily(font.label) ? font.label : font.family;
        uniqueFonts.set(font.family.toLowerCase(), { family: font.family, label });
      }
      if (uniqueFonts.size > 0) {
        return [...uniqueFonts.values()].sort((left, right) => fontOrder.compare(left.label, right.label) || fontOrder.compare(left.family, right.family));
      }
    } catch { /* 回退到 PowerShell 枚举 */ }
  }
  const executable = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const encoded = Buffer.from(enumerateFonts, 'utf16le').toString('base64');
  try {
    const { stdout } = await runFile(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      windowsHide: true, timeout: 10000, maxBuffer: 1024 * 1024, encoding: 'utf8'
    });
    const uniqueFonts = new Map<string, SystemFont>();
    for (const font of JSON.parse(stdout) as Array<Partial<SystemFont>>) {
      if (!isFontFamily(font.family)) continue;
      const label = isFontFamily(font.label) ? font.label : font.family;
      uniqueFonts.set(font.family.toLowerCase(), { family: font.family, label });
    }
    return [...uniqueFonts.values()].sort((left, right) => fontOrder.compare(left.label, right.label) || fontOrder.compare(left.family, right.family));
  } catch {
    throw new Error('读取 Windows 系统字体失败，请重新打开外观设置后重试。');
  }
}

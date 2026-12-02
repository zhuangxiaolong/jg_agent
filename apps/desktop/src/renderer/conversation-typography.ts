import type { CSSProperties } from 'react';
import type { Preferences } from '../../../../packages/domain/src';

export function conversationTypographyStyle(preferences?: Preferences): CSSProperties | undefined {
  const { conversationFont, conversationFontSize } = preferences ?? {};
  if (!conversationFont && conversationFontSize === undefined) return undefined;
  return {
    '--conversation-font-family': conversationFont ? `${JSON.stringify(conversationFont)}, "Microsoft YaHei", sans-serif` : undefined,
    '--conversation-font-size': conversationFontSize === undefined ? undefined : `${conversationFontSize}px`
  } as CSSProperties;
}

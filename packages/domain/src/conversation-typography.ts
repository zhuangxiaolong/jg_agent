export const CONVERSATION_FONT_SIZE = { min: 10, max: 24 } as const;
export interface SystemFont {
  family: string;
  label: string;
}

export function isFontFamily(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 256 && !!value.trim() && !/[\x00-\x1f\x7f]/.test(value);
}

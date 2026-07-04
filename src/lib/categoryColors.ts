// src/lib/categoryColors.ts
// Fixed palette of badge color presets for document categories.
// Tailwind's JIT compiler only includes classes it finds written literally
// in source, so admins pick from this fixed set rather than typing
// arbitrary class names (which would silently fail to render).

export const CATEGORY_COLOR_PRESETS: Record<string, string> = {
  blue:   'bg-blue-100 text-blue-700',
  green:  'bg-green-100 text-green-700',
  purple: 'bg-purple-100 text-purple-700',
  gray:   'bg-gray-100 text-gray-600',
  red:    'bg-red-100 text-red-700',
  amber:  'bg-amber-100 text-amber-700',
  teal:   'bg-teal-100 text-teal-700',
  pink:   'bg-pink-100 text-pink-700',
};

export const CATEGORY_COLOR_KEYS = Object.keys(CATEGORY_COLOR_PRESETS);

export function getCategoryBadgeClass(color: string): string {
  return CATEGORY_COLOR_PRESETS[color] || CATEGORY_COLOR_PRESETS.gray;
}

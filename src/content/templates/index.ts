import { ContentTemplate } from './types';

const dishFeature: ContentTemplate = {
  id: 'dish_feature',
  name: 'Dish feature',
  description:
    'Spotlight one dish: a hero shot, a close-up detail (cheese pull, steam, sauce), and an optional closer (plating or first bite). Use when featuring a specific menu item.',
  clipSlots: [
    { id: 'hero', description: 'Hero shot of the dish, slow movement toward it', minSeconds: 4, maxSeconds: 6, required: true },
    { id: 'detail', description: 'Extreme close-up: texture, steam, pull, or drizzle', minSeconds: 4, maxSeconds: 6, required: true },
    { id: 'closer', description: 'Plating flourish or first bite', minSeconds: 2, maxSeconds: 5, required: false },
  ],
  textSlots: [
    { id: 'hook', description: 'Scroll-stopping opening line', maxChars: 42, startSeconds: 0.4, lengthSeconds: 2.6, fontSizePx: 44, yPercent: 22 },
    { id: 'dish_name', description: 'The dish name as written on the menu', maxChars: 32, startSeconds: 3.4, lengthSeconds: 2.4, fontSizePx: 36, yPercent: 78 },
  ],
};

const weeklySpecial: ContentTemplate = {
  id: 'weekly_special',
  name: 'Weekly special',
  description:
    'Announce a limited-time special or promo. One appetizing shot of the special, one ambience or prep shot. Use when there is an active promo or a special worth pushing.',
  clipSlots: [
    { id: 'special', description: 'The special itself, best angle, appetizing', minSeconds: 4, maxSeconds: 8, required: true },
    { id: 'ambience', description: 'Room, counter, or prep energy', minSeconds: 4, maxSeconds: 7, required: true },
  ],
  textSlots: [
    { id: 'hook', description: 'Scroll-stopping opening line', maxChars: 42, startSeconds: 0.4, lengthSeconds: 2.6, fontSizePx: 44, yPercent: 22 },
    { id: 'cta_line', description: 'Call to action, e.g. "This week only"', maxChars: 32, startSeconds: 4.4, lengthSeconds: 3.0, fontSizePx: 36, yPercent: 78 },
  ],
};

export const TEMPLATES: Record<string, ContentTemplate> = {
  [dishFeature.id]: dishFeature,
  [weeklySpecial.id]: weeklySpecial,
};

export function getTemplate(id: string): ContentTemplate | undefined {
  return TEMPLATES[id];
}

export type { ContentTemplate, ClipSlotDef, TextSlotDef } from './types';

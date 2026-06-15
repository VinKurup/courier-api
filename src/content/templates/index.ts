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

const ownerIntro: ContentTemplate = {
  id: 'owner_intro',
  name: 'Owner intro',
  description:
    'The owner (or chef) talks to camera for 8–20 seconds: who they are, what they make, why it matters. Their voice IS the audio. Use sparingly — once per restaurant, or for a big announcement.',
  clipSlots: [
    { id: 'talking', description: 'Owner or chef talking to camera, framed chest-up, quiet background', minSeconds: 8, maxSeconds: 20, required: true, preserveAudio: true },
    { id: 'closer', description: 'A dish or the room — something to cut to at the end', minSeconds: 2, maxSeconds: 4, required: false },
  ],
  textSlots: [
    { id: 'intro_card', description: 'Who is speaking, e.g. "Maria — owner, 12 years"', maxChars: 36, startSeconds: 0.5, lengthSeconds: 3.0, fontSizePx: 36, yPercent: 80 },
  ],
};

const behindTheScenes: ContentTemplate = {
  id: 'behind_the_scenes',
  name: 'Behind the scenes',
  description:
    'Kitchen energy: prep, fire, motion. Two required shots (prep + action) and an optional reveal. The evergreen workhorse — use when nothing topical scores.',
  clipSlots: [
    { id: 'prep', description: 'Hands prepping: chopping, kneading, marinating', minSeconds: 4, maxSeconds: 7, required: true },
    { id: 'action', description: 'Heat and motion: wok toss, flame, grill, pour', minSeconds: 4, maxSeconds: 7, required: true },
    { id: 'reveal', description: 'The finished dish, held to camera or plated', minSeconds: 3, maxSeconds: 6, required: false },
  ],
  textSlots: [
    { id: 'hook', description: 'Scroll-stopping opening line', maxChars: 42, startSeconds: 0.4, lengthSeconds: 2.6, fontSizePx: 44, yPercent: 22 },
    { id: 'bts_caption', description: 'One-line context, e.g. "every dumpling, folded by hand"', maxChars: 40, startSeconds: 4.4, lengthSeconds: 3.0, fontSizePx: 36, yPercent: 78 },
  ],
};

const gameNight: ContentTemplate = {
  id: 'game_night',
  name: 'Game night',
  description:
    'Tie the restaurant to a local game or event night: crowd/screen energy plus the food people order during it. Use when a LocalEvent (sports, festival) lands within the next few days.',
  clipSlots: [
    { id: 'energy', description: 'The room set up for the event: screen, crowd, patio', minSeconds: 4, maxSeconds: 8, required: true },
    { id: 'food', description: 'The shareable order: wings, pitchers, platters', minSeconds: 4, maxSeconds: 7, required: true },
  ],
  textSlots: [
    { id: 'hook', description: 'Event-anchored opening, e.g. "Puck drops at 7"', maxChars: 42, startSeconds: 0.4, lengthSeconds: 2.6, fontSizePx: 44, yPercent: 22 },
    { id: 'event_line', description: 'Event + offer, e.g. "Oilers game — wings all night"', maxChars: 40, startSeconds: 4.4, lengthSeconds: 3.0, fontSizePx: 36, yPercent: 78 },
  ],
};

const holidayHours: ContentTemplate = {
  id: 'holiday_hours',
  name: 'Holiday hours',
  description:
    'A single calm ambience shot announcing holiday hours or a closure. Purely informational; use near a holiday in the LocalEvent calendar.',
  clipSlots: [
    { id: 'ambience', description: 'One steady shot of the room or storefront', minSeconds: 8, maxSeconds: 12, required: true },
  ],
  textSlots: [
    { id: 'hook', description: 'The holiday, e.g. "Canada Day weekend"', maxChars: 42, startSeconds: 0.4, lengthSeconds: 2.6, fontSizePx: 44, yPercent: 22 },
    { id: 'hours_line', description: 'The hours, e.g. "Open till 3pm Sunday, closed Monday"', maxChars: 48, startSeconds: 3.4, lengthSeconds: 4.0, fontSizePx: 36, yPercent: 78 },
  ],
};

export const TEMPLATES: Record<string, ContentTemplate> = {
  [dishFeature.id]: dishFeature,
  [weeklySpecial.id]: weeklySpecial,
  [ownerIntro.id]: ownerIntro,
  [behindTheScenes.id]: behindTheScenes,
  [gameNight.id]: gameNight,
  [holidayHours.id]: holidayHours,
};

export function getTemplate(id: string): ContentTemplate | undefined {
  return TEMPLATES[id];
}

export type { ContentTemplate, ClipSlotDef, TextSlotDef } from './types';

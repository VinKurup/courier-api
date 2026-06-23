
/**
 * Minimal profanity screen for review text. Whole-word, case-insensitive match
 * against a small banned list — deliberately conservative to avoid the
 * "Scunthorpe problem" (substring matches inside innocent words). Flagged text
 * is held for restaurant moderation, not auto-rejected.
 *
 * Upgrade path: swap this for an LLM/3rd-party moderation call behind the same
 * `containsProfanity(text): boolean` signature — callers won't change.
 */
const BANNED = [
  'fuck',
  'shit',
  'bitch',
  'cunt',
  'asshole',
  'bastard',
  'dick',
  'piss',
];

const BANNED_RE = new RegExp(`\\b(${BANNED.join('|')})\\b`, 'i');

export function containsProfanity(text: string): boolean {
  if (!text) return false;
  return BANNED_RE.test(text);
}

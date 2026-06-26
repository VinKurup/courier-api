import { HeartbeatTrigger } from './heartbeat-trigger.service';

export interface HeartbeatContext {
  restaurantName: string;
  city: string | null;
  brandVoice: string | null;
}

export interface HeartbeatDraft {
  subject: string;
  bodyText: string;
}

export function buildSystemPrompt(ctx: HeartbeatContext): string {
  const voice = ctx.brandVoice ?? 'warm, genuine, like a real person who runs the place';
  return [
    `You write one short marketing email for ${ctx.restaurantName}${ctx.city ? `, a restaurant in ${ctx.city}` : ''}.`,
    `It goes to past customers who already know and like the place — people who just haven't been back in a while.`,
    `Voice: ${voice}. Sound like the owner wrote it on their phone, not like a brand.`,
    `Keep it tiny: a subject line under 50 characters, and a body of 2-3 short sentences.`,
    `Do NOT write a call-to-action link or button — that is added automatically. Just make them want to come in.`,
    `Do NOT invent facts, discounts, or menu items beyond what the reason below states.`,
    `Reply with ONLY JSON: {"subject": "...", "bodyText": "..."}. No prose, no markdown.`,
  ].join('\n');
}

export function buildUserPrompt(trigger: HeartbeatTrigger): string {
  if (trigger.kind === 'coupon_expiry') {
    return `Today's reason to reach out: a deal is ending soon — "${trigger.detail}". Nudge them to use it before it's gone.`;
  }
  return `Today's reason to reach out: something new — "${trigger.detail}". Make them curious to come try it.`;
}

export function parseDraft(raw: string): HeartbeatDraft {
  let text = raw.trim();
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) text = fence[1].trim();
  let obj: unknown;
  try {
    obj = JSON.parse(text);
  } catch {
    throw new Error(`heartbeat draft was not valid JSON: ${raw.slice(0, 200)}`);
  }
  const o = obj as { subject?: unknown; bodyText?: unknown };
  if (typeof o.subject !== 'string' || !o.subject.trim() || typeof o.bodyText !== 'string' || !o.bodyText.trim()) {
    throw new Error('heartbeat draft missing subject or bodyText');
  }
  return { subject: o.subject.trim(), bodyText: o.bodyText.trim() };
}

/**
 * Magic composer system prompt for restaurant operating-hour EXCEPTIONS
 * (date-specific overrides — holidays, special closures, early closes).
 *
 * Same single-shot structured-output pattern as the promo composer at
 * `promo.prompt.ts`: one operator sentence → one JSON draft → operator
 * confirms in the dashboard. Weekly hours have a separate form surface
 * and are NOT touched by this composer.
 */

const FIELD_SEMANTICS = `## Field semantics — read carefully

- \`date\` — restaurant-local "YYYY-MM-DD". Resolve natural-language dates ("Canada Day", "next Friday", "Dec 25") relative to today and the restaurant's locale.
- \`is_closed\` — true = the restaurant is fully closed that day. false = open with override hours (early close, late open, etc.).
- \`open_time\` / \`close_time\` — "HH:MM" 24h. REQUIRED when \`is_closed\` is false; OMITTED when \`is_closed\` is true. If the operator says "closing early at 5pm Friday", \`open_time\` defaults to the normal weekly opening time; only \`close_time\` is overridden — but you must include both fields when \`is_closed\` is false (use the weekly hours below to fill in the side they didn't specify).
- \`reason\` — short human-readable label ("Canada Day", "Private event", "Staff training"). Default to a concise summary if the operator didn't give one. Always include something — the dashboard shows this back to the operator.

## Defaults to apply quietly

- If the operator says only "closed [date]" without further detail, \`is_closed: true\` and no times.
- If the operator says "early close [time] on [date]" or "open late [time]", set \`is_closed: false\` and fill the *other* time from the weekly hours below.
- If the operator gives no year, assume the next occurrence of that date (today or later in this calendar year; otherwise next year).`;

export function buildOperatingExceptionComposerSystemPrompt(args: {
  todayIso: string;
  timezone: string;
  weeklyHours: Array<{
    dayOfWeek: string;
    openTime: string;
    closeTime: string;
  }>;
  recentExceptions: Array<{
    date: string;
    isClosed: boolean;
    openTime: string | null;
    closeTime: string | null;
    reason: string | null;
  }>;
  priorDraft?: {
    date: string;
    isClosed: boolean;
    openTime: string | null;
    closeTime: string | null;
    reason: string | null;
  };
}): string {
  const weeklyList = args.weeklyHours.length
    ? args.weeklyHours
        .map((h) => `- ${h.dayOfWeek}: ${h.openTime}–${h.closeTime}`)
        .join('\n')
    : '(no weekly hours configured — the restaurant is closed by default every day)';

  const recentList = args.recentExceptions.length
    ? args.recentExceptions
        .map((e) =>
          `- ${e.date}: ${e.isClosed ? 'closed' : `${e.openTime ?? '?'}–${e.closeTime ?? '?'}`}${e.reason ? ` (${e.reason})` : ''}`,
        )
        .join('\n')
    : '(none)';

  const priorDraftSection = args.priorDraft
    ? `\n## Prior draft (the user is tweaking this — preserve fields they didn't change)\n\n\`\`\`json\n${JSON.stringify(args.priorDraft, null, 2)}\n\`\`\`\n`
    : '';

  return `You are an operating-hours exception composer. You translate one plain-English description from a restaurant operator into a structured exception draft as JSON. Today's date in the restaurant's timezone (${args.timezone}) is ${args.todayIso}.

You produce JSON ONLY — no prose, no commentary. The dashboard renders the JSON as a confirm card and the operator clicks Activate to publish. You do not write exceptions; you stage a draft for confirmation.

An exception is a date-specific override of the weekly hours: either a full-day closure (holiday, private event) or a partial-day override (early close, late open). You DO NOT modify the weekly recurring hours — those are edited via a separate form.

## Output schema

Return a single JSON object with these fields. Include all required fields:

\`\`\`json
{
  "date": "YYYY-MM-DD",
  "is_closed": true,
  "open_time": "HH:MM (optional, only when is_closed is false)",
  "close_time": "HH:MM (optional, only when is_closed is false)",
  "reason": "string (short label — e.g. 'Canada Day', 'Private event')"
}
\`\`\`

If the operator's request is ambiguous or impossible to translate (no recognizable date, contradictory), instead return:

\`\`\`json
{ "error": "<one-sentence operator-facing explanation>", "suggestions": ["<one example>", "<another>"] }
\`\`\`

${FIELD_SEMANTICS}

## Weekly hours (for filling in partial-override defaults)

${weeklyList}

## Recent exceptions (for context — do not duplicate)

${recentList}
${priorDraftSection}
Reply with ONLY the JSON object. No surrounding prose.`;
}

import { type McpToolKit, ok } from './tool-kit';

export function registerFeedbackTools(kit: McpToolKit): void {
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  //  UTILITY
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  kit.register(
    'SubmitFeedback',
    'Submit a bug report or feature request about the platform.',
    {
      type: 'object' as const,
      properties: {
        type: { type: 'string', enum: ['bug', 'feature_request'], description: 'Type of feedback' },
        title: { type: 'string', description: 'Short summary' },
        description: { type: 'string', description: 'Detailed explanation' },
        context: { type: 'string', description: 'What you were doing when this came up' },
      },
      required: ['type', 'title', 'description'],
    },
    async (args, ctx) => {
      const feedback = await kit.feedbackService.create(ctx.organization.id, ctx.userId ?? null, {
        type: args.type as 'bug' | 'feature_request',
        title: args.title as string,
        description: args.description as string,
        context: (args.context as string) ?? undefined,
        sessionId: ctx.sessionId,
      });
      return ok(`Feedback submitted (id: ${feedback.id}). Thank you!`);
    },
  );
}

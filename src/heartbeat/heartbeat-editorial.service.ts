import { Injectable } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { HeartbeatTrigger } from './heartbeat-trigger.service';
import { buildSystemPrompt, buildUserPrompt, parseDraft, HeartbeatContext, HeartbeatDraft } from './heartbeat.prompts';

const HEARTBEAT_MODEL = 'anthropic/claude-haiku-4.5';
const HEARTBEAT_TIMEOUT_MS = 30_000;

@Injectable()
export class HeartbeatEditorialService {
  constructor(private readonly prisma: PrismaService) {}

  async propose(organizationId: string, trigger: HeartbeatTrigger): Promise<HeartbeatDraft> {
    const ctx = await this.buildContext(organizationId);
    const raw = await this.callLLM(buildSystemPrompt(ctx), buildUserPrompt(trigger));
    return parseDraft(raw);
  }

  private async buildContext(organizationId: string): Promise<HeartbeatContext> {
    const [restaurant, org] = await Promise.all([
      this.prisma.restaurant.findFirst({
        where: { organizationId },
        select: { name: true, city: true },
        orderBy: { createdAt: 'asc' },
      }),
      this.prisma.organization.findUnique({ where: { id: organizationId }, select: { brandProfile: true } }),
    ]);
    const voice = (org?.brandProfile as { voice?: unknown } | null)?.voice;
    return {
      restaurantName: restaurant?.name ?? 'our restaurant',
      city: restaurant?.city ?? null,
      brandVoice: typeof voice === 'string' && voice.trim() ? voice.trim() : null,
    };
  }

  private async callLLM(systemPrompt: string, userPrompt: string): Promise<string> {
    const apiKey = process.env.OPENROUTER_API_KEY;
    if (!apiKey) throw new Error('OPENROUTER_API_KEY not set');
    const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: HEARTBEAT_MODEL,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        temperature: 0.7,
        max_tokens: 512,
      }),
      signal: AbortSignal.timeout(HEARTBEAT_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`OpenRouter error: ${response.status}`);
    const body = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> };
    const content = body.choices?.[0]?.message?.content;
    if (!content) throw new Error('OpenRouter returned no content');
    return content;
  }
}

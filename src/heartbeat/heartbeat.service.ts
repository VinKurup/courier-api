import { Injectable } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { HeartbeatTriggerService } from './heartbeat-trigger.service';
import { HeartbeatEditorialService } from './heartbeat-editorial.service';

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const WEEKLY_CAP = 1; // hard cap: at most one heartbeat per org per week

export type ProposeResult = { ok: true; cycleId: string } | { ok: false; reason: string };

@Injectable()
export class HeartbeatService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly triggers: HeartbeatTriggerService,
    private readonly editorial: HeartbeatEditorialService,
  ) {}

  async propose(organizationId: string): Promise<ProposeResult> {
    const open = await this.prisma.heartbeatCycle.findFirst({
      where: { organizationId, status: 'PROPOSED' },
      select: { id: true },
    });
    if (open) return { ok: false, reason: 'open-cycle' };

    const weekAgo = new Date(Date.now() - WEEK_MS);
    const recent = await this.prisma.heartbeatCycle.count({
      where: { organizationId, createdAt: { gte: weekAgo }, status: { not: 'SKIPPED' } },
    });
    if (recent >= WEEKLY_CAP) return { ok: false, reason: 'weekly-cap' };

    const trigger = await this.triggers.detect(organizationId);
    if (!trigger) return { ok: false, reason: 'no-trigger' };

    const draft = await this.editorial.propose(organizationId, trigger);
    const cycle = await this.prisma.heartbeatCycle.create({
      data: {
        organizationId,
        triggerKind: trigger.kind,
        triggerDetail: trigger.detail,
        subject: draft.subject,
        bodyText: draft.bodyText,
      },
      select: { id: true },
    });
    return { ok: true, cycleId: cycle.id };
  }
}

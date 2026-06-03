import { Inject, Injectable } from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import type { Cache } from 'cache-manager';
import { randomBytes } from 'node:crypto';
import { PrismaService } from 'src/prisma/prisma.service';

/** Spec parks longer than coupons' 10 min: a half-built menu set shouldn't expire mid-review. */
const CHANGESET_TTL_MS = 30 * 60 * 1000;
const CHANGESET_KEY_PREFIX = 'menu-change-set:';

export type MenuChangeOpType = 'createItem' | 'updateItem';

export interface MenuChangeOp {
  opId: string;
  type: MenuChangeOpType;
  /** The originating tool args, applied verbatim on confirm. */
  args: Record<string, unknown>;
  /** Human-readable label for the pending row, e.g. 'Add "Margherita Pizza" ($14.00)'. */
  summary: string;
}

export interface MenuChangeSet {
  changeSetId: string;
  organizationId: string;
  ops: MenuChangeOp[];
  updatedAt: string;
}

export interface AppendOpInput {
  type: MenuChangeOpType;
  args: Record<string, unknown>;
  summary: string;
}

@Injectable()
export class MenuChangeSetService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(CACHE_MANAGER) private readonly cache: Cache,
  ) {}

  private key(organizationId: string): string {
    return CHANGESET_KEY_PREFIX + organizationId;
  }

  private generateId(): string {
    return randomBytes(12).toString('hex');
  }

  async getActive(organizationId: string): Promise<MenuChangeSet | null> {
    return (await this.cache.get<MenuChangeSet>(this.key(organizationId))) ?? null;
  }

  async appendOp(organizationId: string, input: AppendOpInput): Promise<MenuChangeSet> {
    const set: MenuChangeSet = (await this.getActive(organizationId)) ?? {
      changeSetId: this.generateId(),
      organizationId,
      ops: [],
      updatedAt: new Date().toISOString(),
    };
    set.ops.push({
      opId: this.generateId(),
      type: input.type,
      args: input.args,
      summary: input.summary,
    });
    set.updatedAt = new Date().toISOString();
    await this.cache.set(this.key(organizationId), set, CHANGESET_TTL_MS);
    return set;
  }

  async discard(organizationId: string): Promise<void> {
    await this.cache.del(this.key(organizationId));
  }
}

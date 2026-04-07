import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  OnApplicationBootstrap,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { PrismaService } from 'src/prisma/prisma.service';
import { Prisma, ConnectionType } from 'src/generated/prisma/client';
import {
  type ConfigSchema,
  type ValidationResult,
  type TestConnectionResult,
} from './entities/connection.entity';
import { type Integration, BaseIntegration } from './integrations/base.integration';
import { type SyncJobData } from './connections.processor';

@Injectable()
export class ConnectionsService implements OnApplicationBootstrap {
  private readonly logger = new Logger(ConnectionsService.name);
  private registry: Record<string, Integration> = {};

  constructor(
    private readonly prisma: PrismaService,
    @InjectQueue('sync-engine') private readonly queue: Queue<SyncJobData>,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    this.registry = this.discoverIntegrations();
    this.logger.log(
      `Discovered ${Object.keys(this.registry).length} integrations: ${Object.keys(this.registry).join(', ')}`,
    );
  }

  // ============ CRUD ============

  async create(
    restaurantId: string,
    input: { name: string; type: ConnectionType; config?: Record<string, unknown> },
  ) {
    return this.prisma.connection.create({
      data: {
        name: input.name,
        type: input.type,
        config: input.config as Prisma.InputJsonValue | undefined,
        restaurant: { connect: { id: restaurantId } },
      },
    });
  }

  async findAll(restaurantId: string) {
    return this.prisma.connection.findMany({
      where: { restaurantId },
      orderBy: { createdAt: 'desc' },
    });
  }

  async findAllByOrg(organizationId: string) {
    return this.prisma.connection.findMany({
      where: { restaurant: { organizationId } },
      orderBy: { createdAt: 'desc' },
    });
  }

  async findOneOrFail(where: { id: string; restaurantId: string }) {
    const connection = await this.prisma.connection.findFirst({ where });
    if (!connection) {
      throw new NotFoundException(`Connection ${where.id} not found`);
    }
    return connection;
  }

  /** Find a connection by ID, verifying it belongs to the given org via its restaurant. */
  async findOneByOrgOrFail(id: string, organizationId: string) {
    const connection = await this.prisma.connection.findFirst({
      where: { id, restaurant: { organizationId } },
    });
    if (!connection) {
      throw new NotFoundException(`Connection ${id} not found`);
    }
    return connection;
  }

  async update(id: string, data: Prisma.ConnectionUpdateInput) {
    return this.prisma.connection.update({ where: { id }, data });
  }

  async remove(id: string) {
    return this.prisma.connection.delete({ where: { id } });
  }

  // ============ Integration Schema ============

  getConnectionTypes(): ConfigSchema[] {
    return Object.values(this.registry).map((i) => i.configSchema);
  }

  getConnectionTypeSchema(type: string): ConfigSchema | undefined {
    return this.registry[type]?.configSchema;
  }

  validateConfig(type: string, config: Record<string, unknown>): ValidationResult {
    const integration = this.registry[type];
    if (!integration) {
      return { valid: false, errors: [`Unknown connection type: ${type}`] };
    }
    return integration.validateConfig(config);
  }

  // ============ Sync ============

  async syncConnection(connectionId: string): Promise<void> {
    const connection = await this.prisma.connection.findUnique({ where: { id: connectionId } });
    if (!connection) {
      throw new NotFoundException(`Connection ${connectionId} not found`);
    }

    const integration = this.getIntegrationOrFail(connection.type);
    this.logger.log(`Syncing connection ${connection.id} (${connection.type})`);

    try {
      await integration.syncMenu(connection, this.prisma);
      await this.prisma.connection.update({
        where: { id: connectionId },
        data: { lastSyncAt: new Date(), lastSyncError: null },
      });
      this.logger.log(`Sync completed for connection ${connection.id}`);
    } catch (error) {
      this.logger.error(`Sync failed for connection ${connectionId}: ${error}`);
      await this.prisma.connection.update({
        where: { id: connectionId },
        data: { lastSyncError: String(error) },
      });
      throw error;
    }
  }

  async testConnection(connectionId: string): Promise<TestConnectionResult> {
    const connection = await this.prisma.connection.findUnique({
      where: { id: connectionId },
    });
    if (!connection) {
      throw new NotFoundException(`Connection ${connectionId} not found`);
    }

    const integration = this.getIntegrationOrFail(connection.type);
    const config = (connection.config as Record<string, unknown>) ?? {};
    return integration.testConnection(config);
  }

  async enqueueSync(connectionId: string): Promise<boolean> {
    const jobs = await this.queue.getJobs(['waiting', 'active']);
    if (jobs.some((j) => j.data.connectionId === connectionId)) return false;
    await this.queue.add('sync', { connectionId });
    return true;
  }

  // ============ Private ============

  private getIntegrationOrFail(type: string): Integration {
    const integration = this.registry[type];
    if (!integration) {
      throw new BadRequestException(`No integration found for type: ${type}`);
    }
    return integration;
  }

  private discoverIntegrations(): Record<string, Integration> {
    const registry: Record<string, Integration> = {};
    const dir = path.resolve(__dirname, 'integrations');
    if (!fs.existsSync(dir)) return registry;

    const files = fs
      .readdirSync(dir)
      .filter((f) => (f.endsWith('.integration.ts') || f.endsWith('.integration.js')) && !f.startsWith('base.'));

    for (const file of files) {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const mod = require(path.join(dir, file));
      for (const exported of Object.values(mod)) {
        if (typeof exported === 'function' && exported.prototype instanceof BaseIntegration) {
          const instance = new (exported as new () => Integration)();
          if (instance.configSchema?.type) {
            registry[instance.configSchema.type] = instance;
          }
        }
      }
    }

    return registry;
  }
}

import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HealthIndicatorService, type HealthIndicatorResult } from '@nestjs/terminus';
import { createClient } from 'redis';

@Injectable()
export class RedisHealthIndicator {
  constructor(
    private readonly config: ConfigService,
    private readonly healthIndicatorService: HealthIndicatorService,
  ) {}

  async isHealthy(key: string, urlEnvVar: string): Promise<HealthIndicatorResult> {
    const indicator = this.healthIndicatorService.check(key);
    const url = this.config.get<string>(urlEnvVar) ?? 'redis://localhost:6379';
    const client = createClient({ url });
    try {
      await client.connect();
      await client.ping();
      return indicator.up();
    } catch (e) {
      return indicator.down({
        message: e instanceof Error ? e.message : String(e),
      });
    } finally {
      await client.disconnect().catch(() => {});
    }
  }
}

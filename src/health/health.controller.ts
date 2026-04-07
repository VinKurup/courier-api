import { Controller, Get } from '@nestjs/common';
import { HealthCheckService, HealthCheck, MemoryHealthIndicator, PrismaHealthIndicator } from '@nestjs/terminus';
import { Public } from 'src/auth/public.decorator';
import { PrismaService } from 'src/prisma/prisma.service';
import { RedisHealthIndicator } from './redis.health';

/** 80% of container memory limit. Override via MEMORY_LIMIT_MB env var (default 512). */
const MEMORY_LIMIT_MB = parseInt(process.env.MEMORY_LIMIT_MB ?? '512', 10);
const MEMORY_RSS_THRESHOLD = MEMORY_LIMIT_MB * 0.8 * 1024 * 1024;

@Controller()
export class HealthController {
  constructor(
    private healthCheckService: HealthCheckService,
    private prismaHealth: PrismaHealthIndicator,
    private memoryHealth: MemoryHealthIndicator,
    private redisHealth: RedisHealthIndicator,
    private prisma: PrismaService,
  ) {}

  /** Liveness probe for Render — only checks things a restart can fix. */
  @Get('health')
  @HealthCheck()
  @Public()
  health() {
    return this.healthCheckService.check([() => this.memoryHealth.checkRSS('memory', MEMORY_RSS_THRESHOLD)]);
  }

  /** Detailed dependency status for power users. */
  @Get('status')
  @HealthCheck()
  status() {
    return this.healthCheckService.check([
      () => this.prismaHealth.pingCheck('prisma', this.prisma),
      () => this.redisHealth.isHealthy('redis-cache', 'CACHE_URL'),
      () => this.redisHealth.isHealthy('redis-queue', 'QUEUE_URL'),
    ]);
  }
}

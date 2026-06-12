import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ShotstackEdit } from './compiler/shotstack-types';

export interface RenderStatus {
  status: 'queued' | 'fetching' | 'rendering' | 'saving' | 'done' | 'failed';
  url?: string;
}

@Injectable()
export class ShotstackClient implements OnModuleInit {
  private readonly logger = new Logger(ShotstackClient.name);
  private apiKey = '';
  private baseUrl = '';

  constructor(private readonly config: ConfigService) {}

  onModuleInit() {
    this.apiKey = this.config.get<string>('SHOTSTACK_API_KEY') ?? '';
    const env = this.config.get<string>('SHOTSTACK_ENV') ?? 'stage';
    this.baseUrl = `https://api.shotstack.io/edit/${env}`;
    if (!this.apiKey) {
      this.logger.warn('SHOTSTACK_API_KEY not set — renders will fail until configured.');
    }
  }

  async submitRender(edit: ShotstackEdit): Promise<string> {
    const res = await fetch(`${this.baseUrl}/render`, {
      method: 'POST',
      headers: { 'x-api-key': this.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify(edit),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Shotstack render submit failed: ${res.status} - ${text}`);
    }
    const body = (await res.json()) as { response?: { id?: string } };
    const id = body.response?.id;
    if (!id) throw new Error('Shotstack returned no render id');
    return id;
  }

  async getRenderStatus(renderId: string): Promise<RenderStatus> {
    const res = await fetch(`${this.baseUrl}/render/${renderId}`, {
      headers: { 'x-api-key': this.apiKey },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Shotstack status fetch failed: ${res.status} - ${text}`);
    }
    const body = (await res.json()) as { response?: { status?: RenderStatus['status']; url?: string } };
    if (!body.response?.status) throw new Error('Shotstack returned no status');
    return { status: body.response.status, url: body.response.url };
  }
}

import { APP_GUARD } from '@nestjs/core';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import request from 'supertest';
import { ApiKeysService } from '../api-keys/api-keys.service.js';
import { PosController } from './pos.controller.js';
import { PosService } from './pos.service.js';

describe('PosController rate limit', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [ThrottlerModule.forRoot({ throttlers: [{ ttl: 60_000, limit: 2 }] })],
      controllers: [PosController],
      providers: [
        { provide: APP_GUARD, useClass: ThrottlerGuard },
        { provide: PosService, useValue: { getOrders: vi.fn().mockResolvedValue({ orders: [] }) } },
        { provide: ApiKeysService, useValue: { validatePosKey: vi.fn().mockResolvedValue('r1') } },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
  });
  afterAll(() => app.close());

  it('counts each key separately, even from the same IP', async () => {
    const poll = (key: string) => request(app.getHttpServer()).get('/pos/orders').set('Authorization', `Bearer ${key}`);
    await poll('a').expect(200);
    await poll('a').expect(200);
    const blocked = await poll('a').expect(429);
    expect(blocked.body.code).toBe('too_many_requests');
    await poll('b').expect(200);
  });
});

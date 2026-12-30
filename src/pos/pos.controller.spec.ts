import { APP_GUARD } from '@nestjs/core';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import request from 'supertest';
import { ApiKeysService } from '../api-keys/api-keys.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { StorefrontCacheService } from '../storefronts/storefront-cache.service.js';
import { PosController } from './pos.controller.js';
import { PosMenuService } from './pos-menu.service.js';
import { PosService } from './pos.service.js';

describe('PosController', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [ThrottlerModule.forRoot({ throttlers: [{ ttl: 60_000, limit: 2 }] })],
      controllers: [PosController],
      providers: [
        { provide: APP_GUARD, useClass: ThrottlerGuard },
        { provide: PosService, useValue: { getOrders: vi.fn().mockResolvedValue({ orders: [] }) } },
        PosMenuService,
        { provide: PrismaService, useValue: {} },
        { provide: StorefrontCacheService, useValue: {} },
        { provide: ApiKeysService, useValue: { validatePosKey: vi.fn().mockResolvedValue('r1') } },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
  });
  afterAll(() => app.close());

  it('answers a wrong menu with everything there is to fix', async () => {
    const res = await request(app.getHttpServer())
      .put('/pos/menu')
      .set('Authorization', 'Bearer menu')
      .send({ taxRates: [], groups: [], optionGroups: [], dishes: [] })
      .expect(400);
    expect(res.body).toEqual({
      statusCode: 400,
      code: 'invalid_menu',
      message: 'The menu was not changed',
      errors: [{ path: 'dishes', message: 'The menu has no dishes' }],
    });
  });

  it('counts each key separately, even from the same IP', async () => {
    const poll = (key: string) => request(app.getHttpServer()).get('/pos/orders').set('Authorization', `Bearer ${key}`);
    await poll('a').expect(200);
    await poll('a').expect(200);
    const blocked = await poll('a').expect(429);
    expect(blocked.body.code).toBe('too_many_requests');
    await poll('b').expect(200);
  });
});

import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { NextFunction, Request, Response } from 'express';
import request from 'supertest';
import { FindOperatorsDto } from '../operators/dto/find-operators.dto';
import { FindOrganizationsDto } from '../organizations/dto/find-organizations.dto';
import { RestaurantAvailabilityService } from '../restaurants/restaurant-availability.service';
import { RestaurantsController } from '../restaurants/restaurants.controller';
import { RestaurantsService } from '../restaurants/restaurants.service';
import { validationPipe } from './validation-pipe';

describe('validationPipe', () => {
  let app: INestApplication;
  const create = vi.fn().mockResolvedValue({ id: 'r1', name: 'Pho' });
  const update = vi.fn().mockResolvedValue({ id: 'r1' });
  const restaurant = {
    name: 'Pho',
    slug: 'pho',
    address: '1 Main St',
    city: 'Edmonton',
    province: 'AB',
    postalCode: 'T5J 0A1',
    phone: '7805550100',
  };
  const undeclared = { id: 'r2', organizationId: 'org_2', menuCategories: { connect: [{ id: 'cat_2' }] } };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [RestaurantsController],
      providers: [
        { provide: RestaurantsService, useValue: { create, update, ensureStorefront: vi.fn() } },
        { provide: RestaurantAvailabilityService, useValue: {} },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    app.use((req: Request, _res: Response, next: NextFunction) => {
      req.organization = { id: 'org_1' } as Request['organization'];
      next();
    });
    app.useGlobalPipes(validationPipe);
    await app.init();
  });
  afterAll(() => app.close());

  it('drops undeclared fields when a restaurant is updated', async () => {
    await request(app.getHttpServer())
      .patch('/restaurants/r1')
      .send({ name: 'Pho 2', posEnabled: false, ...undeclared })
      .expect(200);
    const [id, organizationId, data] = update.mock.calls[0];
    expect([id, organizationId]).toEqual(['r1', 'org_1']);
    expect(JSON.parse(JSON.stringify(data))).toEqual({ name: 'Pho 2', posEnabled: false });
  });

  it('drops undeclared fields when a restaurant is created', async () => {
    await request(app.getHttpServer())
      .post('/restaurants')
      .send({ ...restaurant, ...undeclared })
      .expect(201);
    expect(JSON.parse(JSON.stringify(create.mock.calls[0][0]))).toEqual({
      ...restaurant,
      lat: 53.5461,
      lng: -113.4938,
      deliveryEnabled: true,
      organizationId: 'org_1',
    });
  });

  it('keeps every search field of the admin lists', async () => {
    const organizations = { skip: '10', take: '5', cursor: 'c1', search: 'pho', sort: '-createdAt' };
    const operators = { ...organizations, tags: 'DEFAULT,POWER' };
    const through = (value: object, metatype: new () => object) =>
      validationPipe.transform(value, { type: 'query', metatype });
    expect(await through(operators, FindOperatorsDto)).toEqual(operators);
    expect(await through(organizations, FindOrganizationsDto)).toEqual(organizations);
  });
});

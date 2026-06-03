import { Test } from '@nestjs/testing';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import type { Request } from 'express';
import { MenuChangeSetController } from './menu-change-set.controller';
import { MenuChangeSetService } from './menu-change-set.service';

const reqFor = (orgId: string) => ({ organization: { id: orgId } }) as unknown as Request;

describe('MenuChangeSetController', () => {
  let controller: MenuChangeSetController;
  let service: {
    getActive: ReturnType<typeof vi.fn>;
    confirm: ReturnType<typeof vi.fn>;
    discard: ReturnType<typeof vi.fn>;
  };

  beforeEach(async () => {
    service = { getActive: vi.fn(), confirm: vi.fn(), discard: vi.fn() };
    const moduleRef = await Test.createTestingModule({
      controllers: [MenuChangeSetController],
      providers: [{ provide: MenuChangeSetService, useValue: service }],
    }).compile();
    controller = moduleRef.get(MenuChangeSetController);
  });

  it('GET returns the active change-set for the org', async () => {
    service.getActive.mockResolvedValue({ changeSetId: 'cs_1', organizationId: 'org_1', ops: [], updatedAt: 'x' });
    const out = await controller.getActive(reqFor('org_1'));
    expect(service.getActive).toHaveBeenCalledWith('org_1');
    expect(out).toMatchObject({ changeSetId: 'cs_1' });
  });

  it('POST confirm applies the org change-set', async () => {
    service.confirm.mockResolvedValue({ applied: 2 });
    expect(await controller.confirm(reqFor('org_1'))).toEqual({ applied: 2 });
    expect(service.confirm).toHaveBeenCalledWith('org_1');
  });

  it('POST discard drops the org change-set and returns { discarded: true }', async () => {
    service.discard.mockResolvedValue(undefined);
    const result = await controller.discard(reqFor('org_1'));
    expect(service.discard).toHaveBeenCalledWith('org_1');
    expect(result).toEqual({ discarded: true });
  });
});

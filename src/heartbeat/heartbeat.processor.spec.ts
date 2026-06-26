import { HeartbeatProcessor } from './heartbeat.processor';

function makeDeps() {
  const prisma = { organization: { findMany: vi.fn().mockResolvedValue([{ id: 'org_1' }, { id: 'org_2' }]) } };
  const heartbeat = { propose: vi.fn().mockResolvedValue({ ok: false, reason: 'no-trigger' }) };
  const queue = { upsertJobScheduler: vi.fn(), add: vi.fn() };
  const proc = new HeartbeatProcessor(prisma as any, heartbeat as any, queue as any);
  return { proc, prisma, heartbeat, queue };
}

describe('HeartbeatProcessor.runTick', () => {
  it('calls propose for every heartbeat-enabled org', async () => {
    const { proc, prisma, heartbeat } = makeDeps();
    await proc.runTick();
    expect(prisma.organization.findMany).toHaveBeenCalledWith({ where: { heartbeatEnabled: true }, select: { id: true } });
    expect(heartbeat.propose).toHaveBeenCalledTimes(2);
    expect(heartbeat.propose).toHaveBeenCalledWith('org_1');
    expect(heartbeat.propose).toHaveBeenCalledWith('org_2');
  });

  it('keeps going if one org throws', async () => {
    const { proc, heartbeat } = makeDeps();
    heartbeat.propose.mockRejectedValueOnce(new Error('boom'));
    await proc.runTick();
    expect(heartbeat.propose).toHaveBeenCalledTimes(2);
  });
});

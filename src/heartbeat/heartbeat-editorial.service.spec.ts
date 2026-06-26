import { HeartbeatEditorialService } from './heartbeat-editorial.service';

process.env.OPENROUTER_API_KEY = 'test-key';

function makePrisma() {
  return {
    restaurant: { findFirst: vi.fn().mockResolvedValue({ name: 'Pho 99', city: 'Edmonton' }) },
    organization: { findUnique: vi.fn().mockResolvedValue({ brandProfile: { voice: 'warm and cheeky' } }) },
  };
}

function stubFetchReturning(content: string) {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ choices: [{ message: { content } }] }),
    }),
  );
}

describe('HeartbeatEditorialService', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('builds context, calls the LLM, returns a parsed draft', async () => {
    stubFetchReturning('{"subject":"Spicy today","bodyText":"The bun bo hue is extra spicy. Come warm up."}');
    const prisma = makePrisma();
    const svc = new HeartbeatEditorialService(prisma as any);
    const draft = await svc.propose('org_1', { kind: 'new_item', itemName: 'Bun Bo Hue', detail: 'New on the menu: Bun Bo Hue' });
    expect(draft).toEqual({ subject: 'Spicy today', bodyText: 'The bun bo hue is extra spicy. Come warm up.' });
    expect(fetch).toHaveBeenCalledOnce();
    const [, init] = (fetch as any).mock.calls[0];
    const body = JSON.parse(init.body);
    expect(body.messages[0].content).toContain('Pho 99');
    expect(body.messages[0].content).toContain('warm and cheeky');
  });

  it('throws if the LLM returns junk', async () => {
    stubFetchReturning('not json');
    const prisma = makePrisma();
    const svc = new HeartbeatEditorialService(prisma as any);
    await expect(svc.propose('org_1', { kind: 'new_item', itemName: 'x', detail: 'New on the menu: x' })).rejects.toThrow();
  });
});

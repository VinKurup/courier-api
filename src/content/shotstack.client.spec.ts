import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ShotstackClient } from './shotstack.client';

describe('ShotstackClient', () => {
  let client: ShotstackClient;
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    client = new ShotstackClient({
      get: (key: string) =>
        ({ SHOTSTACK_API_KEY: 'sk_test', SHOTSTACK_ENV: 'stage' })[key],
    } as never);
    client.onModuleInit();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    fetchMock.mockReset();
  });

  it('submits a render and returns the render id', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ response: { id: 'rend_1' } }), { status: 201 }),
    );
    const id = await client.submitRender({ timeline: { background: '#000', tracks: [] }, output: { format: 'mp4', size: { width: 1080, height: 1920 } } });
    expect(id).toBe('rend_1');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.shotstack.io/edit/stage/render');
    expect((init.headers as Record<string, string>)['x-api-key']).toBe('sk_test');
  });

  it('throws on non-2xx submit', async () => {
    fetchMock.mockResolvedValue(new Response('bad', { status: 400 }));
    await expect(
      client.submitRender({ timeline: { background: '#000', tracks: [] }, output: { format: 'mp4', size: { width: 1080, height: 1920 } } }),
    ).rejects.toThrow(/Shotstack render submit failed: 400/);
  });

  it('fetches render status with url when done', async () => {
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({ response: { id: 'rend_1', status: 'done', url: 'https://cdn.shotstack.io/x.mp4' } }),
        { status: 200 },
      ),
    );
    const status = await client.getRenderStatus('rend_1');
    expect(status).toEqual({ status: 'done', url: 'https://cdn.shotstack.io/x.mp4' });
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.shotstack.io/edit/stage/render/rend_1');
  });
});

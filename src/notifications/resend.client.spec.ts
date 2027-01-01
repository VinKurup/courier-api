import { ResendClient } from './resend.client';

describe('ResendClient EMAIL_ONLY_TO', () => {
  const send = vi.fn().mockResolvedValue({ data: { id: 'email_1' }, error: null });
  const sendTo = (to: string) => {
    const client = new ResendClient();
    (client as any).resend = { emails: { send } };
    return client.send({ from: 'a@example.com', to, subject: 'Hi', html: '' });
  };

  beforeEach(() => send.mockClear());
  afterEach(() => vi.unstubAllEnvs());

  it('skips every other address when set', async () => {
    vi.stubEnv('EMAIL_ONLY_TO', 'me@example.com, You@example.com');
    await expect(sendTo('stranger@example.com')).resolves.toEqual({ id: null });
    expect(send).not.toHaveBeenCalled();
    await expect(sendTo('ME@example.com')).resolves.toEqual({ id: 'email_1' });
    await expect(sendTo('you@example.com')).resolves.toEqual({ id: 'email_1' });
  });

  it.each([undefined, ''])('sends to anyone when it is %o', async (value) => {
    vi.stubEnv('EMAIL_ONLY_TO', value);
    await expect(sendTo('stranger@example.com')).resolves.toEqual({ id: 'email_1' });
  });
});

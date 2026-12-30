import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { TwilioClient } from './twilio.client.js';

describe('TwilioClient', () => {
  const saved = { ...process.env };
  beforeEach(() => {
    delete process.env.TWILIO_ACCOUNT_SID;
    delete process.env.TWILIO_AUTH_TOKEN;
    delete process.env.TWILIO_FROM_NUMBER;
  });
  afterEach(() => {
    process.env = { ...saved };
  });

  it('is a no-op (returns null sid) when env is not configured', async () => {
    const client = new TwilioClient();
    const result = await client.send({ to: '+15551234567', body: 'hi' });
    expect(result.sid).toBeNull();
  });
});

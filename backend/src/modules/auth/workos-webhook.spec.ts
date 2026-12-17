import { createHmac } from 'crypto';
import { verifyWorkosSignature, WorkosWebhookController } from './workos-webhook.controller';
import { AuthService } from './auth.service';
import { WorkosService } from '../../common/integrations/workos.service';

const secret = 'synthetic-webhook-test-secret';
const sign = (raw: Buffer, timestamp = Date.now()) => `t=${timestamp},v1=${createHmac('sha256', secret).update(`${timestamp}.`).update(raw).digest('hex')}`;

describe('WorkOS webhook verification boundary', () => {
  it('verifies exact bytes, including whitespace, and rejects tampering', () => {
    const raw = Buffer.from('{ "event": "session.revoked" }');
    const header = sign(raw);
    expect(() => verifyWorkosSignature(raw, header, secret)).not.toThrow();
    expect(() => verifyWorkosSignature(Buffer.from('{"event":"session.revoked"}'), header, secret)).toThrow('signature');
    expect(() => verifyWorkosSignature(raw, header, 'wrong')).toThrow('signature');
  });
  it.each([-180001, 180001])('rejects stale or future signature timestamp (%s)', offset => {
    const raw = Buffer.from('{}'); const now = Date.now();
    expect(() => verifyWorkosSignature(raw, sign(raw, now + offset), secret, now)).toThrow('signature');
  });
  it('rejects malformed signatures, oversized bodies and unconfigured receiver before writes', async () => {
    const transaction = vi.fn();
    const receiver = new WorkosWebhookController({ get: () => secret } as any, { manager: { transaction } } as any);
    await expect(receiver.receive({ rawBody: Buffer.from('{}') } as any, 'invalid')).rejects.toThrow('signature');
    await expect(receiver.receive({ rawBody: Buffer.alloc(65537) } as any, 'invalid')).rejects.toThrow('event');
    const disabled = new WorkosWebhookController({ get: () => undefined } as any, { manager: { transaction } } as any);
    await expect(disabled.receive({} as any)).rejects.toThrow('not configured');
    expect(transaction).not.toHaveBeenCalled();
  });
  it('never grants access from a role or user creation event', async () => {
    const transaction = vi.fn();
    const receiver = new WorkosWebhookController({ get: () => secret } as any, { manager: { transaction } } as any);
    const raw = Buffer.from(JSON.stringify({ id: 'evt_test', event: 'user.created', created_at: new Date().toISOString(), data: { id: 'user_test' } }));
    await expect(receiver.receive({ rawBody: raw } as any, sign(raw))).resolves.toEqual({ accepted: true });
    expect(transaction).not.toHaveBeenCalled();
  });
  it('accepts a signed staff-client session revocation but rejects an unknown client before writes', async () => {
    const transaction = vi.fn();
    const receiver = new WorkosWebhookController({ get: (key: string) => ({
      WORKOS_WEBHOOK_SECRET: secret,
      WORKOS_CLIENT_ID: 'client_customer',
      STAFF_WORKOS_CLIENT_ID: 'client_staff',
    } as Record<string, string>)[key] } as any, { manager: { transaction } } as any);
    const makeEvent = (clientId: string) => Buffer.from(JSON.stringify({
      id: `event_${clientId}`,
      event: 'session.revoked',
      created_at: new Date().toISOString(),
      data: { id: 'session_staff' },
      context: { client_id: clientId },
    }));

    const unknown = makeEvent('client_unknown');
    await expect(receiver.receive({ rawBody: unknown } as any, sign(unknown))).rejects.toThrow('Unexpected WorkOS client');
    expect(transaction).not.toHaveBeenCalled();

    const staff = makeEvent('client_staff');
    await expect(receiver.receive({ rawBody: staff } as any, sign(staff))).resolves.toEqual({ accepted: true });
    expect(transaction).toHaveBeenCalledOnce();
  });
  it('keeps local login disabled even if WorkOS configuration is missing', async () => {
    const service = Object.assign(Object.create(AuthService.prototype), { workosService: { getConfiguration: () => ({ preferredProvider: 'local-config', localLoginAllowed: false }) } });
    await expect(service.login('test@example.test', 'synthetic')).rejects.toThrow('disabled');
  });
  it('requires a revocation receiver secret for hosted WorkOS readiness', async () => {
    const listUsers = vi.fn().mockResolvedValue({ data: [] });
    const values: Record<string, string> = { NODE_ENV: 'production' };
    const service = Object.assign(Object.create(WorkosService.prototype), {
      configService: { get: (key: string, fallback?: string) => values[key] ?? fallback },
      workos: { userManagement: { listUsers } },
    }) as WorkosService;
    await expect(service.checkAvailability()).resolves.toBe(false);
    expect(listUsers).not.toHaveBeenCalled();
    values.WORKOS_WEBHOOK_SECRET = secret;
    await expect(service.checkAvailability()).resolves.toBe(true);
    expect(listUsers).toHaveBeenCalledTimes(1);
  });
});

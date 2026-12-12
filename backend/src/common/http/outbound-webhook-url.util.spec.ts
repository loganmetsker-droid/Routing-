import { describe, expect, it } from 'vitest';
import {
  checkOutboundWebhookResolvedUrl,
  checkOutboundWebhookUrl,
} from './outbound-webhook-url.util';

describe('checkOutboundWebhookUrl', () => {
  it('allows normal URLs in strict environments', () => {
    expect(
      checkOutboundWebhookUrl('https://webhooks.example.com/hook', {
        NODE_ENV: 'production',
      }),
    ).toEqual({
      allowed: true,
      normalizedUrl: 'https://webhooks.example.com/hook',
    });
  });

  it('blocks non-http protocols', () => {
    const result = checkOutboundWebhookUrl('file:///etc/passwd', {
      NODE_ENV: 'production',
    });
    expect(result.allowed).toBe(false);
  });

  it('blocks embedded credentials in strict environments', () => {
    const result = checkOutboundWebhookUrl('https://user:pass@webhooks.example.com/hook', {
      NODE_ENV: 'production',
    });
    expect(result.allowed).toBe(false);
  });

  it('blocks localhost in strict environments', () => {
    const result = checkOutboundWebhookUrl('https://localhost/hook', {
      NODE_ENV: 'production',
    });
    expect(result.allowed).toBe(false);
  });

  it('blocks private IPv4 addresses in strict environments', () => {
    const result = checkOutboundWebhookUrl('https://192.168.1.2/hook', {
      NODE_ENV: 'production',
    });
    expect(result.allowed).toBe(false);
  });

  it('blocks loopback IPv6 in strict environments', () => {
    const result = checkOutboundWebhookUrl('https://[::1]/hook', {
      NODE_ENV: 'production',
    });
    expect(result.allowed).toBe(false);
  });

  it('does not enforce private-network blocks in development', () => {
    expect(
      checkOutboundWebhookUrl('https://localhost/hook', {
        NODE_ENV: 'development',
      }),
    ).toEqual({
      allowed: true,
      normalizedUrl: 'https://localhost/hook',
    });
  });

  it('blocks hosts outside the strict allowlist when configured', () => {
    const result = checkOutboundWebhookUrl('https://webhooks.example.com/hook', {
      NODE_ENV: 'production',
      WEBHOOK_ALLOWED_HOSTS: 'hooks.customer.example',
    });
    expect(result.allowed).toBe(false);
  });

  it('allows wildcard allowlisted hosts in strict environments', () => {
    expect(
      checkOutboundWebhookUrl('https://tenant.customer-hooks.example/hook', {
        NODE_ENV: 'production',
        WEBHOOK_ALLOWED_HOSTS: '*.customer-hooks.example',
      }),
    ).toEqual({
      allowed: true,
      normalizedUrl: 'https://tenant.customer-hooks.example/hook',
    });
  });

  it('blocks DNS names that resolve to private addresses in strict environments', async () => {
    const result = await checkOutboundWebhookResolvedUrl(
      'https://hooks.example.com/hook',
      { NODE_ENV: 'production' },
      async () => [{ address: '10.0.0.25', family: 4 }],
    );
    expect(result.allowed).toBe(false);
  });

  it('allows DNS names that resolve to public addresses in strict environments', async () => {
    const result = await checkOutboundWebhookResolvedUrl(
      'https://hooks.example.com/hook',
      { NODE_ENV: 'production' },
      async () => [{ address: '8.8.8.8', family: 4 }],
    );
    expect(result.allowed).toBe(true);
  });

  it.each(['0.0.0.0', '127.1', '2130706433', '0x7f000001', '100.64.0.1', '169.254.169.254', '192.0.2.1', '198.18.0.1', '198.51.100.1', '203.0.113.1', '224.0.0.1', '240.0.0.1', '[::]', '[::1]', '[::ffff:127.0.0.1]', '[::ffff:7f00:1]', '[fe90::1]', '[fc00::1]', '[2001:db8::1]', '[2002:7f00:1::]'])('blocks nonpublic or transition address %s', address => {
    expect(checkOutboundWebhookUrl(`https://${address}/hook`, { NODE_ENV: 'production' }).allowed).toBe(false);
  });
  it('rejects mixed public/private DNS answers and HTTP even when allowlisted', async () => {
    expect(checkOutboundWebhookUrl('https://[4000::1]/hook', { NODE_ENV: 'production' }).allowed).toBe(false);
    expect((await checkOutboundWebhookResolvedUrl('https://hooks.example.test', { NODE_ENV: 'production' }, async () => [{ address: '8.8.8.8', family: 4 }, { address: '::ffff:127.0.0.1', family: 6 }])).allowed).toBe(false);
    expect(checkOutboundWebhookUrl('http://hooks.example.test', { NODE_ENV: 'production', WEBHOOK_ALLOWED_HOSTS: 'hooks.example.test' }).allowed).toBe(false);
  });
});

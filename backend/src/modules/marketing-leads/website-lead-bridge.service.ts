import { BadRequestException, ConflictException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

// Only this reviewed staging hostname is a candidate for eventual activation.
// Production configuration and the Worker/Access perimeter are not provisioned.
const bridgeOrigin = 'https://intake-bridge-stage.trytrovan.com';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const providerMessageId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const validTime = (value: unknown): value is string => typeof value === 'string'
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;

export class WebsiteReceiptNotFound extends NotFoundException {
  constructor(readonly receiptId: string) {
    super('Website receipt not found.');
  }
}

@Injectable()
export class WebsiteLeadBridgeService {
  constructor(private readonly config: ConfigService) {}

  get(id: string) { return this.call(id, 'GET'); }

  close(id: string, body: unknown, actor: string) {
    const input = body as { updatedAt?: unknown } | null | undefined;
    if (!input || typeof input !== 'object' || Object.keys(input).length !== 1
      || !validTime(input.updatedAt) || !uuid.test(actor)) {
      throw new BadRequestException('Invalid close request.');
    }
    return this.call(id, 'PATCH', { updatedAt: input.updatedAt, actorId: actor });
  }

  private async call(id: string, method: 'GET' | 'PATCH', data?: { updatedAt: string; actorId: string }) {
    if (!uuid.test(id)) throw new BadRequestException('Invalid receipt ID.');
    const unavailable = () => new ServiceUnavailableException('Website receipts are unavailable.');
    const env = this.config.get<string>('TROVAN_WEBSITE_LEAD_BRIDGE_ENV');
    const secret = this.config.get<string>('TROVAN_WEBSITE_LEAD_BRIDGE_SECRET');
    const clientId = this.config.get<string>('TROVAN_WEBSITE_LEAD_BRIDGE_ACCESS_ID');
    const clientSecret = this.config.get<string>('TROVAN_WEBSITE_LEAD_BRIDGE_ACCESS_SECRET');
    if (this.config.get<string>('TROVAN_WEBSITE_LEAD_BRIDGE_ENABLED') !== 'true' || env !== 'staging'
      || !secret || !/^[0-9a-f]{64}$/.test(secret) || !clientId || !clientSecret) throw unavailable();

    let response: Response;
    try {
      response = await fetch(bridgeOrigin + '/internal/website-leads/' + id.toLowerCase(), {
        method, redirect: 'error', signal: AbortSignal.timeout(5000),
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
          'X-Trovan-Bridge-Token': secret,
          'X-Trovan-Bridge-Env': env,
          'CF-Access-Client-Id': clientId,
          'CF-Access-Client-Secret': clientSecret,
        },
        ...(data ? { body: JSON.stringify(data) } : {}),
      });
    } catch { throw unavailable(); }
    // A non-JSON response may be an unrelated Access/custom-domain page.
    if (response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') throw unavailable();
    if (response.status === 404) {
      const miss = await response.json().catch(() => null) as { code?: unknown; receiptId?: unknown } | null;
      if (miss?.code !== 'WEBSITE_RECEIPT_NOT_FOUND_V1' || miss.receiptId !== id.toLowerCase()
        || Object.keys(miss).length !== 2) throw unavailable();
      throw new WebsiteReceiptNotFound(miss.receiptId);
    }
    if (response.status === 409) throw new ConflictException('The receipt changed. Look it up again before closing.');
    if (response.status !== 200) throw unavailable();

    try {
      const document = await response.json() as { receipt?: Record<string, unknown> } | null;
      const receipt = document?.receipt;
      if (!receipt || receipt.id !== id.toLowerCase() || receipt.source !== 'website'
        || typeof receipt.company !== 'string' || receipt.company.length < 2 || receipt.company.length > 160
        || typeof receipt.requestType !== 'string' || receipt.requestType.length < 1 || receipt.requestType.length > 80
        || !validTime(receipt.createdAt) || !validTime(receipt.updatedAt)
        || typeof receipt.status !== 'string' || !['new', 'contacted', 'qualified', 'closed'].includes(receipt.status)
        || typeof receipt.notificationStatus !== 'string' || !['pending', 'sent', 'failed', 'skipped'].includes(receipt.notificationStatus)
        || (receipt.notificationMessageId !== null && (typeof receipt.notificationMessageId !== 'string' || !providerMessageId.test(receipt.notificationMessageId)))
        || (method === 'PATCH' && receipt.status !== 'closed')) throw unavailable();

      const { company, requestType, notificationStatus, notificationMessageId, status, createdAt, updatedAt } = receipt;
      return { receipt: { id: receipt.id, source: 'website', company, requestType, status, notificationStatus,
        notificationMessageId, createdAt, updatedAt } };
    } catch { throw unavailable(); }
  }
}

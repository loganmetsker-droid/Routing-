import { BadRequestException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { describe, expect, it, vi } from 'vitest';
import { SubscriptionsController } from './subscriptions.controller';
import type { SubscriptionsService } from './subscriptions.service';
import Stripe from 'stripe';

describe('SubscriptionsController', () => {
  describe('handleWebhook', () => {
    function createController() {
      const subscriptionsService = {
        handleWebhookEvent: vi.fn(async () => undefined),
      } as unknown as SubscriptionsService;

      const configService = {
        get: (key: string) => {
          if (key === 'STRIPE_SECRET_KEY') return 'sk_test_configured';
          if (key === 'STRIPE_WEBHOOK_SECRET') return 'whsec_configured';
          return undefined;
        },
      } as unknown as ConfigService;

      const controller = new SubscriptionsController(
        subscriptionsService,
        configService,
      );

      (controller as any).stripe = {
        webhooks: {
          constructEvent: vi.fn(() => {
            throw new Error('signature invalid: details should not leak');
          }),
        },
      };
      (controller as any).webhookSecret = 'whsec_configured';

      return { controller, subscriptionsService };
    }

    it('returns a generic bad request on signature verification failure', async () => {
      const { controller } = createController();

      try {
        await controller.handleWebhook('sig', {
          rawBody: Buffer.from('payload'),
        } as any);
        throw new Error('expected handleWebhook to throw');
      } catch (error) {
        expect(error).toBeInstanceOf(BadRequestException);
        const response = (error as BadRequestException).getResponse() as any;
        expect(response?.message).toBe('Webhook signature verification failed');
        expect(String(response?.message)).not.toContain('details should not leak');
      }
    });

    it('verifies real signed raw bytes and rejects tampering before reconciliation', async () => {
      const { controller, subscriptionsService } = createController();
      const stripe = new Stripe('sk_test_synthetic');
      (controller as any).stripe = stripe;
      const payload = JSON.stringify({ id: 'evt_signed', type: 'invoice.payment_failed', livemode: false,
        data: { object: { subscription: 'sub_test' } } });
      const signature = stripe.webhooks.generateTestHeaderString({ payload, secret: 'whsec_configured' });
      await expect(controller.handleWebhook(signature, { rawBody: Buffer.from(payload) } as any))
        .resolves.toEqual({ received: true });
      expect(subscriptionsService.handleWebhookEvent).toHaveBeenCalledWith(JSON.parse(payload));
      await expect(controller.handleWebhook(signature, { rawBody: Buffer.from(payload + ' ') } as any)).rejects.toThrow('verification failed');
      expect(subscriptionsService.handleWebhookEvent).toHaveBeenCalledTimes(1);
    });

    it('returns retryable failure without leaking provider error contents', async () => {
      const { controller, subscriptionsService } = createController();
      (controller as any).stripe.webhooks.constructEvent = () => ({ id: 'evt_failure' });
      vi.mocked(subscriptionsService.handleWebhookEvent).mockRejectedValue(new Error('sensitive provider response'));
      const failure = await controller.handleWebhook('sig', { rawBody: Buffer.from('{}') } as any).catch(error => error);
      expect(failure.getStatus()).toBe(503);
      expect(failure.message).not.toContain('sensitive');
    });

    it('requires the signature and original raw body', async () => {
      const { controller, subscriptionsService } = createController();
      await expect(controller.handleWebhook('', {} as any)).rejects.toThrow('Missing stripe-signature');
      await expect(controller.handleWebhook('sig', {} as any)).rejects.toThrow('Missing raw body');
      expect(subscriptionsService.handleWebhookEvent).not.toHaveBeenCalled();
    });
  });
});

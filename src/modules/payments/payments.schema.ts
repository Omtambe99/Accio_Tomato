import { z } from 'zod';

const eventId = z.string().min(1).max(255);

/** Any event from the provider. */
export const webhookSchema = z.looseObject({ id: eventId, type: z.string().min(1).max(100) });

export const paymentEventSchema = z.object({
  id: eventId,
  type: z.string().min(1).max(100).describe('payment.succeeded or payment.failed. Other types are ignored'),
  data: z.looseObject({ order_id: z.guid(), amount: z.number().nonnegative() }),
});

export type WebhookEvent = z.output<typeof webhookSchema> | z.output<typeof paymentEventSchema>;

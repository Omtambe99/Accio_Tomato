import { z } from 'zod';

const text = z.string().trim().min(1).max(1000);

/** The documented body. `orderId`, `message` and `query` also work. */
export const askBodySchema = z.object({
  order_id: z.guid().optional().describe("Defaults to the customer's latest order"),
  question: text,
});

export const askSchema = z
  .object({
    order_id: z.guid().optional(),
    orderId: z.guid().optional(),
    question: text.optional(),
    message: text.optional(),
    query: text.optional(),
  })
  .transform((b, ctx) => {
    const question = b.question ?? b.message ?? b.query;
    if (question === undefined) {
      ctx.addIssue({ code: 'custom', path: ['question'], message: 'A question is required' });
      return z.NEVER;
    }
    return { orderId: b.order_id ?? b.orderId, question };
  });
export type Question = z.output<typeof askSchema>;

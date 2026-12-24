import { z } from 'zod';

// Razorpay returns many more fields than these. z.object strips the rest, so only what we read is typed.

export const OrderStatusSchema = z.enum(['created', 'attempted', 'paid']);
export type OrderStatus = z.infer<typeof OrderStatusSchema>;

/** Payment states we read. 'captured' is the only one where the money is settled. */
export const PaymentStatusSchema = z.enum(['created', 'authorized', 'captured', 'refunded', 'failed', 'queued']);
export type PaymentStatus = z.infer<typeof PaymentStatusSchema>;

const OrderIdSchema = z.string().regex(/^order_[A-Za-z0-9]{1,64}$/);
const PaymentIdSchema = z.string().regex(/^pay_[A-Za-z0-9]{1,64}$/);

export const OrderResponseSchema = z.object({
  id: OrderIdSchema,
  status: OrderStatusSchema,
  /** Integer paise. */
  amount: z.number().int(),
  currency: z.string(),
  receipt: z.string().optional(),
  notes: z.record(z.string(), z.unknown()).optional(),
});
export type OrderResponse = z.infer<typeof OrderResponseSchema>;

/** GET /orders?receipt=... returns the orders created with that receipt. */
export const OrderListResponseSchema = z.object({
  items: z.array(OrderResponseSchema).default([]),
  count: z.number().int().optional(),
});

export const PaymentResponseSchema = z.object({
  id: PaymentIdSchema,
  status: PaymentStatusSchema,
  /** Integer paise. */
  amount: z.number().int(),
  currency: z.string(),
  order_id: OrderIdSchema.optional(),
  notes: z.record(z.string(), z.unknown()).optional(),
});
export type PaymentResponse = z.infer<typeof PaymentResponseSchema>;

/** GET /payments?order_id=... returns the payment attempts against an order. */
export const PaymentListResponseSchema = z.object({
  items: z.array(PaymentResponseSchema).default([]),
  count: z.number().int().optional(),
});

export const ErrorBodySchema = z.object({
  error: z
    .object({
      code: z.string().optional(),
      description: z.string().optional(),
    })
    .optional(),
});

import { z } from 'zod';

export const ROLES = ['customer', 'restaurant', 'rider', 'admin'] as const;
export type Role = (typeof ROLES)[number];

export const emailSchema = z.string().trim().toLowerCase().max(254).pipe(z.email());

export const passwordSchema = z
  .string()
  .min(8)
  // bcrypt silently ignores everything after 72 bytes.
  .refine((p) => Buffer.byteLength(p) <= 72, 'Must be at most 72 bytes');

export const registerSchema = z
  .object({
    email: emailSchema,
    password: passwordSchema,
    name: z.string().trim().min(1).max(100),
    role: z.enum(ROLES).default('customer'),
    capacity: z.number().int().min(1).max(20).optional().describe('Riders only'),
    lat: z.number().min(-90).max(90).optional(),
    lng: z.number().min(-180).max(180).optional(),
  })
  .refine((b) => (b.lat === undefined) === (b.lng === undefined), {
    path: ['lat'],
    message: 'lat and lng must be sent together',
  });

export const loginSchema = z.object({ email: emailSchema, password: z.string().min(1) });

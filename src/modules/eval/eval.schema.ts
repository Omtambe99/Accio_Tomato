import { z } from 'zod';

const count = z.number().int().min(0).max(1000).default(0);

export const actorsSchema = z.object({
  riders: count,
  restaurants: count,
  customers: count,
  near: z
    .object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) })
    .default({ lat: 12.9716, lng: 77.5946 }),
  rider_capacity: z.number().int().min(1).max(20).default(2),
});

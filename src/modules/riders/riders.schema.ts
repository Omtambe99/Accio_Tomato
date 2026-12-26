import { z } from 'zod';
import { type Coords, extractCoords } from '../../utils/geo.js';

/** The documented body. `latitude` and `longitude` also work. */
export const locationBodySchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  timestamp: z.number().positive().optional().describe('Accepted but not used: the server clock decides'),
});

export const locationSchema = z.looseObject({}).transform((body, ctx): Coords => {
  const coords = extractCoords(body);
  if (coords) return coords;
  ctx.addIssue({ code: 'custom', message: 'Send numeric lat (-90 to 90) and lng (-180 to 180)' });
  return z.NEVER;
});

export const offerParams = z.object({ id: z.guid(), offerId: z.guid() });

import { z } from 'zod';

export const wsEventFrameSchema = z.object({
  type: z.literal('event'),
  topic: z.string(),
  revision: z.number().int().nonnegative(),
  data: z.unknown(),
});
export type WsEventFrame = z.infer<typeof wsEventFrameSchema>;

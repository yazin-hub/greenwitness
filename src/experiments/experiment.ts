import { z } from 'zod';

export const experimentSchema = z.object({
  id: z.string(),
  name: z.string(),
  createdAt: z.string(),
});

export type Experiment = z.infer<typeof experimentSchema>;

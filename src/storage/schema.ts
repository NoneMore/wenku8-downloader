import { z } from 'zod';
import type { Chapter } from '../domain/book.js';

export const taskStateSchema = z.enum(['pending', 'running', 'complete', 'failed']);

export const resourceSchema = z.object({
  key: z.string(),
  kind: z.enum(['detail', 'catalogue', 'chapter', 'image', 'cover', 'epub']),
  sourceUrl: z.string().optional(),
  relativePath: z.string().optional(),
  state: taskStateSchema,
  attempts: z.number().int().nonnegative().default(0),
  bytes: z.number().int().nonnegative().optional(),
  sha256: z.string().optional(),
  error: z.string().optional(),
  updatedAt: z.string(),
});

export const manifestSchema = z.object({
  version: z.literal(1),
  bookId: z.number().int().positive(),
  title: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  resources: z.record(z.string(), resourceSchema),
});

const textBlockSchema = z.object({
  type: z.enum(['paragraph', 'heading', 'note']),
  text: z.string(),
  level: z.number().int().optional(),
});

const contentBlockSchema = z.union([
  textBlockSchema,
  z.object({
    type: z.literal('image'),
    sourceUrl: z.string().nullable(),
    alt: z.string(),
    assetId: z.string().optional(),
  }),
  z.object({ type: z.literal('separator') }),
]);

/** Chapter JSON cached in the workspace; must stay readable as a domain Chapter. */
export const chapterSchema = z.object({
  id: z.string(),
  index: z.number().int().nonnegative(),
  title: z.string(),
  sourceUrl: z.string(),
  blocks: z.array(contentBlockSchema),
}) satisfies z.ZodType<Chapter>;

export type ResourceRecord = z.infer<typeof resourceSchema>;
export type Manifest = z.infer<typeof manifestSchema>;

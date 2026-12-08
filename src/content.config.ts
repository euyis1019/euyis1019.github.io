import { defineCollection, z } from 'astro:content';
import { glob } from 'astro/loaders';

const about = defineCollection({
  loader: glob({ pattern: '**/*.md', base: './src/content/about' }),
  schema: z.object({
    name: z.string(),
    nameAlt: z.string(),
    description: z.string(),
    lang: z.enum(['en', 'zh']),
  }),
});

export const collections = { about };

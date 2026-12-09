import { defineDocs, defineConfig, frontmatterSchema } from 'fumadocs-mdx/config';
import { z } from 'zod';

/** Page status markers (DOCS-1 W2; rules in test/frontmatter.test.mjs):
 *  `status` is what the page describes (alpha: shipped and supported in this release; beta-planned: decided, not
 *  available; deprecated; internal-draft: not yet reviewed for release), `verified` the release and commit its
 *  facts were last checked against. Not exported: fumadocs-mdx accepts only collections as exports here. */
const PAGE_STATUS = ['alpha', 'beta-planned', 'deprecated', 'internal-draft'] as const;

export const docs = defineDocs({
  dir: 'content/docs',
  docs: {
    schema: frontmatterSchema.extend({
      status: z.enum(PAGE_STATUS).optional(),
      verified: z.string().optional(),
    }),
  },
});

export default defineConfig();

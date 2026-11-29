import { DocsLayout } from 'fumadocs-ui/layouts/docs';
import type { ReactNode } from 'react';
import { source } from '@/lib/source';
import { baseOptions } from '../layout.config';

// No sidebar prefetch: fumadocs prefetches every link the sidebar shows, so
// opening a Docs window fetched the RSC payload of each visible page at once,
// on the main thread the desktop and every app share. A page now loads when
// it is opened (Next still prefetches a link on hover).
export default function Layout({ children }: { children: ReactNode }) {
  return (
    <DocsLayout tree={source.pageTree} {...baseOptions} sidebar={{ prefetch: false }}>
      {children}
    </DocsLayout>
  );
}

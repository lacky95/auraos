import { source } from '@/lib/source';
import {
  DocsPage,
  DocsBody,
  DocsDescription,
  DocsTitle,
} from 'fumadocs-ui/page';
import { notFound } from 'next/navigation';
import { getMDXComponents } from '@/mdx-components';

/** The status line under the description (frontmatter `status` / `verified`, source.config.ts). */
const STATUS_LABEL: Record<string, string> = {
  alpha: 'Alpha: supported',
  'beta-planned': 'Beta: planned (not available)',
  deprecated: 'Deprecated',
  'internal-draft': 'Draft: not yet reviewed for this release',
};

function PageStatus({ status, verified }: { status?: string; verified?: string }) {
  if (!status && !verified) return null;
  const parts = [status ? STATUS_LABEL[status] ?? status : null, verified ? `checked against ${verified}` : null].filter(Boolean);
  return <p className="text-sm text-fd-muted-foreground" data-doc-status={status ?? ''}>{parts.join(' · ')}</p>;
}

export default async function Page(props: {
  params: Promise<{ slug?: string[] }>;
}) {
  const params = await props.params;
  const page = source.getPage(params.slug);
  if (!page) notFound();

  const MDX = page.data.body;

  return (
    <DocsPage toc={page.data.toc} full={page.data.full}>
      <DocsTitle>{page.data.title}</DocsTitle>
      <DocsDescription>{page.data.description}</DocsDescription>
      <PageStatus status={page.data.status} verified={page.data.verified} />
      <DocsBody>
        <MDX components={getMDXComponents()} />
      </DocsBody>
    </DocsPage>
  );
}

export async function generateStaticParams() {
  return source.generateParams();
}

export async function generateMetadata(props: {
  params: Promise<{ slug?: string[] }>;
}) {
  const params = await props.params;
  const page = source.getPage(params.slug);
  if (!page) notFound();

  return {
    title: page.data.title,
    description: page.data.description,
  };
}

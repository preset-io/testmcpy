import type { Metadata } from 'next';
import { generateStaticParamsFor, importPage } from 'nextra/pages';
import { useMDXComponents as getMDXComponents } from '../../mdx-components';

export const generateStaticParams = generateStaticParamsFor('mdxPath');

type Props = { params: Promise<{ mdxPath?: string[] }> };
const Wrapper = getMDXComponents().wrapper;
const GITHUB_REPO_URL = 'https://github.com/preset-io/testmcpy';
const defaultSiteUrl = 'https://preset-io.github.io/testmcpy';
const defaultOgImage = `${defaultSiteUrl}/screenshots/mcp-explorer.png`;
const defaultDescription =
  'pytest for MCP servers — test, evaluate, and benchmark Model Context Protocol services with YAML test suites, 40+ evaluators, a CLI, and a web UI.';

function pageUrl(path: string[] = []) {
  return [defaultSiteUrl, ...path].join('/');
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { mdxPath } = await params;
  const { metadata } = await importPage(mdxPath);
  const url = pageUrl(mdxPath);
  const title = metadata.title === 'testmcpy'
    ? 'testmcpy – pytest for MCP servers'
    : `${metadata.title} – testmcpy`;
  const description = metadata.description || defaultDescription;
  const images = [defaultOgImage];

  return {
    title,
    description,
    authors: [{ name: 'Preset, Inc.' }],
    keywords: 'MCP, Model Context Protocol, MCP testing, MCP server, LLM evaluation, tool calling, pytest for MCP, MCP evaluators, AI testing',
    alternates: { canonical: url },
    openGraph: { type: 'website', siteName: 'testmcpy', url, title, description, images },
    twitter: { card: 'summary_large_image', title, description, images },
  };
}

export default async function Page({ params }: Props) {
  const { mdxPath } = await params;
  const { default: Content, ...page } = await importPage(mdxPath);
  const schema = {
    '@context': 'https://schema.org',
    '@type': 'SoftwareApplication',
    name: 'testmcpy',
    description: defaultDescription,
    applicationCategory: 'DeveloperApplication',
    operatingSystem: 'macOS, Linux, Windows',
    offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
    url: pageUrl(mdxPath),
    codeRepository: GITHUB_REPO_URL,
    author: { '@type': 'Organization', name: 'Preset, Inc.' },
  };

  return (
    <Wrapper {...page}>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(schema) }} />
      <Content />
    </Wrapper>
  );
}

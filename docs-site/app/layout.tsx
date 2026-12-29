import { Footer, Layout, Navbar } from 'nextra-theme-docs';
import { Head, Search } from 'nextra/components';
import { getPageMap } from 'nextra/page-map';
import 'nextra-theme-docs/style.css';
import './styles.css';

const navbar = (
  <Navbar
    projectLink="https://github.com/preset-io/testmcpy"
    logo={
      <span style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
        <strong
          style={{
            fontSize: '20px',
            fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
            background: 'linear-gradient(90deg, #7aa2f7 0%, #bb9af7 100%)',
            WebkitBackgroundClip: 'text',
            WebkitTextFillColor: 'transparent',
            backgroundClip: 'text',
          }}
        >
          testmcpy
        </strong>
      </span>
    }
  />
);

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <Head color={{ hue: 221, saturation: 85 }}>
        <meta name="theme-color" content="#1a1b26" />
        <link rel="icon" type="image/svg+xml" href={`${process.env.NEXT_PUBLIC_BASE_PATH || ''}/favicon.svg`} />
      </Head>
      <body>
        <Layout
          navbar={navbar}
          copyPageButton={false}
          pageMap={await getPageMap()}
          docsRepositoryBase="https://github.com/preset-io/testmcpy/tree/main/docs-site"
          editLink="Edit this page on GitHub →"
          feedback={{ content: 'Question? Give us feedback →', labels: 'documentation' }}
          sidebar={{ defaultMenuCollapseLevel: 1, toggleButton: true }}
          nextThemes={{ defaultTheme: 'dark' }}
          search={<Search placeholder="Search documentation..." />}
          footer={<Footer>Apache 2.0 © {new Date().getFullYear()} Preset, Inc.</Footer>}
        >
          {children}
        </Layout>
      </body>
    </html>
  );
}

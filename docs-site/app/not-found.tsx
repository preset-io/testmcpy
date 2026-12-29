import Link from 'next/link';
import { SkipNavContent } from 'nextra/components';

export default function NotFound() {
  return (
    <main style={{ padding: '5rem 1rem', textAlign: 'center' }}>
      <SkipNavContent />
      <h1>404: This page could not be found.</h1>
      <Link href="/" style={{ textDecoration: 'underline' }}>Return to testmcpy</Link>
    </main>
  );
}

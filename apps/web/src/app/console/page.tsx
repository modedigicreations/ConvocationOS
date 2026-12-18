import type { Metadata } from 'next';
import { ConvocationOsApp } from '../../components/ConvocationOsApp';

export const metadata: Metadata = {
  title: 'Console | ConvocationOS',
  description:
    'Sign in to the ConvocationOS operations console: command centre, delegates, volunteers, logistics, safeguarding and executive reporting.',
  robots: { index: false, follow: false }
};

export default function ConsolePage() {
  return <ConvocationOsApp />;
}

import type { Metadata } from 'next';
import { PublicRegistration } from './PublicRegistration';

export const metadata: Metadata = {
  title: 'Event Registration · ConvocationOS',
  description: 'Register for the convention and receive your offline-verifiable QR accreditation pass.',
  robots: { index: false, follow: false }
};

export default async function PublicRegistrationPage({
  params
}: {
  params: Promise<{ orgSlug: string; eventSlug: string }>;
}): Promise<React.JSX.Element> {
  const { orgSlug, eventSlug } = await params;
  return <PublicRegistration orgSlug={orgSlug} eventSlug={eventSlug} />;
}

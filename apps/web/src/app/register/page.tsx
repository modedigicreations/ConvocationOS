import type { Metadata } from 'next';
import { EventDirectory } from './EventDirectory';

export const metadata: Metadata = {
  title: 'Register for an event · ConvocationOS',
  description: 'Find a convention or gathering with open registration and get your QR pass.'
};

export default function RegisterDirectoryPage(): React.JSX.Element {
  return <EventDirectory />;
}

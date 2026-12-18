import type { MetadataRoute } from 'next';

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: 'ConvocationOS — Large Gathering Operations & Command Platform',
    short_name: 'ConvocationOS',
    description:
      'Offline-first operations management platform for large religious gatherings, multi-venue conventions, department workspaces, and executive accountability.',
    start_url: '/console',
    display: 'standalone',
    background_color: '#f8fafc',
    theme_color: '#0f766e',
    icons: [
      {
        src: '/icon.svg',
        sizes: 'any',
        type: 'image/svg+xml',
        purpose: 'any'
      }
    ]
  };
}

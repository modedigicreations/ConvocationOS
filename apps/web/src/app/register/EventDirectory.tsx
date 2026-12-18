'use client';

import { useEffect, useState } from 'react';
import { API_BASE } from '../../lib/apiBase';

type OpenEvent = {
  organisationName: string;
  organisationSlug: string;
  portalTagline: string;
  primaryColorHex: string;
  event: {
    name: string;
    slug: string;
    theme: string | null;
    startDate: string;
    endDate: string;
    expectedAttendance: number;
  };
};

type LoadState =
  | { status: 'loading' }
  | { status: 'ready'; events: OpenEvent[] }
  | { status: 'error'; message: string };

export function EventDirectory(): React.JSX.Element {
  const [load, setLoad] = useState<LoadState>({ status: 'loading' });

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const res = await fetch(`${API_BASE}/api/v1/public/portal/events`);
        if (!active) return;
        if (!res.ok) {
          setLoad({ status: 'error', message: `Could not load events (${res.status}).` });
          return;
        }
        const events = (await res.json()) as OpenEvent[];
        if (active) setLoad({ status: 'ready', events });
      } catch {
        if (active) {
          setLoad({
            status: 'error',
            message: 'Could not reach the registration service. Check your connection and try again.'
          });
        }
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  return (
    <main className="app-shell">
      <section className="card" style={{ maxInlineSize: '56rem', marginInline: 'auto' }}>
        <a href="/" className="back-link">
          <span aria-hidden="true">←</span> Home
        </a>
        <h1 tabIndex={-1}>Register for an event</h1>
        <p className="field-hint">
          Choose a convention or gathering below to register and receive your QR accreditation pass.
          No account needed.
        </p>

        {load.status === 'loading' && <p className="field-hint">Loading open events…</p>}

        {load.status === 'error' && (
          <div>
            <p className="banner-error">{load.message}</p>
            <button type="button" className="btn-primary" onClick={() => window.location.reload()}>
              Try again
            </button>
          </div>
        )}

        {load.status === 'ready' && load.events.length === 0 && (
          <p className="field-hint">
            There are no events open for public registration right now. Please check back later or
            use the direct link your organisers shared with you.
          </p>
        )}

        {load.status === 'ready' && load.events.length > 0 && (
          <ul style={{ listStyle: 'none', padding: 0, display: 'grid', gap: '1rem' }}>
            {load.events.map((item) => {
              const accent = item.primaryColorHex || '#0f766e';
              const href = `/r/${item.organisationSlug}/${item.event.slug}`;
              return (
                <li key={href}>
                  <a
                    href={href}
                    className="card"
                    style={{
                      display: 'block',
                      textDecoration: 'none',
                      color: 'inherit',
                      borderInlineStart: `6px solid ${accent}`
                    }}
                  >
                    <p className="field-hint" style={{ margin: 0 }}>
                      {item.organisationName}
                    </p>
                    <h2 style={{ marginBlock: '0.25rem', color: accent }}>{item.event.name}</h2>
                    {item.portalTagline && (
                      <p style={{ margin: '0 0 0.25rem' }}>
                        <strong>{item.portalTagline}</strong>
                      </p>
                    )}
                    <p className="field-hint" style={{ margin: 0 }}>
                      {item.event.startDate} to {item.event.endDate}
                      {item.event.theme ? ` · ${item.event.theme}` : ''}
                    </p>
                    <p style={{ marginBlock: '0.75rem 0', fontWeight: 600, color: accent }}>
                      Register →
                    </p>
                  </a>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </main>
  );
}

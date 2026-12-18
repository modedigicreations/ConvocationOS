'use client';

import { useCallback, useEffect, useId, useState } from 'react';
import { API_BASE } from '../../../../lib/apiBase';
import { QrImage } from '../../../../components/QrImage';

type PortalInfo = {
  organisationName: string;
  organisationSlug: string;
  portalTagline: string;
  primaryColorHex: string;
  event: {
    id: string;
    name: string;
    slug: string;
    theme: string | null;
    startDate: string;
    endDate: string;
    expectedAttendance: number;
  };
};

type IssuedBadge = {
  badgeCode: string;
  fullName: string;
  category: string;
  accreditationStatus: string;
  qrToken: string;
};

type LoadState =
  | { status: 'loading' }
  | { status: 'open'; info: PortalInfo }
  | { status: 'closed' }
  | { status: 'error'; message: string };

function statusPillClass(status: string): string {
  if (status === 'APPROVED' || status === 'VERIFIED' || status === 'OPERATIONAL') {
    return 'pill pill-operational';
  }
  if (status === 'PENDING' || status === 'ATTENTION_REQUIRED') {
    return 'pill pill-attention';
  }
  if (status === 'REVOKED' || status === 'CRITICAL') {
    return 'pill pill-critical';
  }
  return 'pill pill-pending';
}

async function postJson<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const data = (await res.json().catch(() => ({}))) as T & { message?: string | string[] };
  if (!res.ok) {
    const msg = Array.isArray(data.message)
      ? data.message.join('; ')
      : data.message ?? `Registration failed (${res.status})`;
    throw new Error(msg);
  }
  return data;
}

export function PublicRegistration({
  orgSlug,
  eventSlug
}: {
  orgSlug: string;
  eventSlug: string;
}): React.JSX.Element {
  const uid = useId();
  const [load, setLoad] = useState<LoadState>({ status: 'loading' });
  const [issued, setIssued] = useState<IssuedBadge[]>([]);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const res = await fetch(
          `${API_BASE}/api/v1/public/portal/${encodeURIComponent(orgSlug)}/${encodeURIComponent(eventSlug)}`
        );
        if (!active) return;
        if (res.status === 404) {
          setLoad({ status: 'closed' });
          return;
        }
        if (!res.ok) {
          setLoad({ status: 'error', message: `Could not load the portal (${res.status}).` });
          return;
        }
        const info = (await res.json()) as PortalInfo;
        if (active) setLoad({ status: 'open', info });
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
  }, [orgSlug, eventSlug]);

  const submitIndividual = useCallback(
    async (e: React.FormEvent<HTMLFormElement>) => {
      e.preventDefault();
      const form = e.currentTarget;
      const fd = new FormData(form);
      setError('');
      setStatus('');
      setBusy(true);
      try {
        const created = await postJson<IssuedBadge>(
          `/api/v1/public/portal/${encodeURIComponent(orgSlug)}/${encodeURIComponent(eventSlug)}/register`,
          {
            fullName: String(fd.get('fullName') ?? ''),
            phone: String(fd.get('phone') ?? ''),
            email: String(fd.get('email') ?? '') || undefined,
            gender: String(fd.get('gender') ?? 'FEMALE'),
            branchOrChurch: String(fd.get('branchOrChurch') ?? ''),
            category: String(fd.get('category') ?? 'DELEGATE'),
            requiresAccommodation: fd.get('requiresAccommodation') === 'on'
          }
        );
        setIssued((prev) => [created, ...prev]);
        setStatus(`Pass issued for ${created.fullName}. Save or screenshot your QR below.`);
        form.reset();
      } catch (err: unknown) {
        setError(err instanceof Error ? err.message : 'Registration failed');
      } finally {
        setBusy(false);
      }
    },
    [orgSlug, eventSlug]
  );

  const submitGroup = useCallback(
    async (e: React.FormEvent<HTMLFormElement>) => {
      e.preventDefault();
      const form = e.currentTarget;
      const fd = new FormData(form);
      const branch = String(fd.get('branchOrChurch') ?? '');
      const lines = String(fd.get('rosterLines') ?? '')
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      if (lines.length === 0) {
        setError('Add at least one person to the group roster.');
        return;
      }
      const delegates = lines.map((line) => {
        const [namePart, phonePart, genderPart] = line.split(',').map((s) => s.trim());
        return {
          fullName: namePart || 'Delegate',
          phone: phonePart || '',
          gender: genderPart?.toUpperCase() === 'MALE' ? 'MALE' : 'FEMALE',
          branchOrChurch: branch,
          category: 'DELEGATE',
          requiresAccommodation: false
        };
      });
      setError('');
      setStatus('');
      setBusy(true);
      try {
        const res = await postJson<{
          groupBatchRef: string;
          registeredCount: number;
          delegates: IssuedBadge[];
        }>(
          `/api/v1/public/portal/${encodeURIComponent(orgSlug)}/${encodeURIComponent(eventSlug)}/register-group`,
          {
            branchOrChurch: branch,
            coordinatorName: String(fd.get('coordinatorName') ?? ''),
            coordinatorPhone: String(fd.get('coordinatorPhone') ?? ''),
            delegates
          }
        );
        setIssued((prev) => [...res.delegates, ...prev]);
        setStatus(
          `Registered ${res.registeredCount} ${res.registeredCount === 1 ? 'person' : 'people'} under batch ${res.groupBatchRef}.`
        );
        form.reset();
      } catch (err: unknown) {
        setError(err instanceof Error ? err.message : 'Group registration failed');
      } finally {
        setBusy(false);
      }
    },
    [orgSlug, eventSlug]
  );

  if (load.status === 'loading') {
    return (
      <main className="app-shell">
        <section className="card" style={{ maxInlineSize: '42rem', marginInline: 'auto' }}>
          <p className="field-hint">Loading registration portal…</p>
        </section>
      </main>
    );
  }

  if (load.status === 'closed') {
    return (
      <main className="app-shell">
        <section className="card" style={{ maxInlineSize: '42rem', marginInline: 'auto' }}>
          <h1 tabIndex={-1}>Registration is not open</h1>
          <p className="field-hint">
            This convention is not accepting public registrations right now, or the link is
            incorrect. Please check the link with the organisers.
          </p>
          <a href="/" className="back-link">
            <span aria-hidden="true">←</span> Go to ConvocationOS
          </a>
        </section>
      </main>
    );
  }

  if (load.status === 'error') {
    return (
      <main className="app-shell">
        <section className="card" style={{ maxInlineSize: '42rem', marginInline: 'auto' }}>
          <h1 tabIndex={-1}>Something went wrong</h1>
          <p className="banner-error">{load.message}</p>
          <button type="button" className="btn-primary" onClick={() => window.location.reload()}>
            Try again
          </button>
        </section>
      </main>
    );
  }

  const info = load.info;
  const accent = info.primaryColorHex || '#0f766e';

  return (
    <main className="app-shell">
      <section
        className="card"
        style={{ maxInlineSize: '56rem', marginInline: 'auto', borderTop: `6px solid ${accent}` }}
      >
        <a href="/" className="back-link">
          <span aria-hidden="true">←</span> Home
        </a>
        <header style={{ marginBlockEnd: '1rem' }}>
          <p className="field-hint" style={{ margin: 0 }}>
            {info.organisationName}
          </p>
          <h1 tabIndex={-1} style={{ color: accent, marginBlock: '0.25rem' }}>
            {info.event.name}
          </h1>
          <p style={{ margin: 0 }}>
            <strong>{info.portalTagline}</strong>
          </p>
          <p className="field-hint" style={{ marginBlock: '0.25rem 0' }}>
            {info.event.startDate} to {info.event.endDate}
            {info.event.theme ? ` · ${info.event.theme}` : ''}
          </p>
        </header>

        <div role="status" aria-live="polite">
          {status && <div className="banner-status">{status}</div>}
        </div>
        <div role="alert" aria-live="assertive">
          {error && <div className="banner-error">{error}</div>}
        </div>

        <div className="grid-2">
          {/* Individual registration */}
          <form aria-labelledby={`${uid}-ind-h`} onSubmit={submitIndividual}>
            <h2 id={`${uid}-ind-h`}>Register yourself</h2>
            <div className="field">
              <label htmlFor={`${uid}-name`}>Full Name *</label>
              <input id={`${uid}-name`} name="fullName" type="text" autoComplete="name" required />
            </div>
            <div className="field">
              <label htmlFor={`${uid}-phone`}>Mobile Phone *</label>
              <input id={`${uid}-phone`} name="phone" type="tel" autoComplete="tel" required />
            </div>
            <div className="field">
              <label htmlFor={`${uid}-email`}>Email (optional)</label>
              <input id={`${uid}-email`} name="email" type="email" autoComplete="email" />
            </div>
            <div className="field">
              <label htmlFor={`${uid}-branch`}>Branch / Local Church *</label>
              <input id={`${uid}-branch`} name="branchOrChurch" type="text" required />
            </div>
            <div className="grid-2">
              <div className="field">
                <label htmlFor={`${uid}-gender`}>Gender *</label>
                <select id={`${uid}-gender`} name="gender" defaultValue="FEMALE">
                  <option value="FEMALE">Female</option>
                  <option value="MALE">Male</option>
                </select>
              </div>
              <div className="field">
                <label htmlFor={`${uid}-cat`}>Pass Category *</label>
                <select id={`${uid}-cat`} name="category" defaultValue="DELEGATE">
                  <option value="DELEGATE">Delegate</option>
                  <option value="CLERGY">Officiating Clergy</option>
                  <option value="VIP">VIP (Requires Protocol Approval)</option>
                </select>
              </div>
            </div>
            <div className="checkbox-row">
              <input id={`${uid}-acc`} name="requiresAccommodation" type="checkbox" />
              <label htmlFor={`${uid}-acc`}>Request camp hostel accommodation</label>
            </div>
            <button type="submit" className="btn-primary" disabled={busy}>
              {busy ? 'Submitting…' : 'Register & get my QR pass'}
            </button>
          </form>

          {/* Group / branch registration */}
          <form aria-labelledby={`${uid}-grp-h`} onSubmit={submitGroup}>
            <h2 id={`${uid}-grp-h`}>Register a branch group</h2>
            <div className="field">
              <label htmlFor={`${uid}-g-branch`}>Branch or Province Name *</label>
              <input id={`${uid}-g-branch`} name="branchOrChurch" type="text" required />
            </div>
            <div className="grid-2">
              <div className="field">
                <label htmlFor={`${uid}-g-coord`}>Coordinator Name *</label>
                <input id={`${uid}-g-coord`} name="coordinatorName" type="text" required />
              </div>
              <div className="field">
                <label htmlFor={`${uid}-g-cphone`}>Coordinator Phone *</label>
                <input id={`${uid}-g-cphone`} name="coordinatorPhone" type="tel" required />
              </div>
            </div>
            <div className="field">
              <label htmlFor={`${uid}-g-roster`}>
                Group roster — one per line: <em>Full Name, Phone, MALE/FEMALE</em> *
              </label>
              <textarea
                id={`${uid}-g-roster`}
                name="rosterLines"
                rows={5}
                required
                placeholder={'Esther Okafor, +2348031112222, FEMALE\nDaniel Mensah, +2348033334444, MALE'}
              />
            </div>
            <button type="submit" className="btn-primary" disabled={busy}>
              {busy ? 'Submitting…' : 'Register group'}
            </button>
          </form>
        </div>

        {issued.length > 0 && (
          <div style={{ marginBlockStart: '1.5rem' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '1rem', flexWrap: 'wrap' }}>
              <h2 style={{ margin: 0 }}>Your QR accreditation passes</h2>
              <button type="button" onClick={() => window.print()}>
                Print / save passes
              </button>
            </div>
            <p className="field-hint">
              Each pass is an Ed25519-signed, offline-verifiable QR. Screenshot or print it and bring
              it to the gate.
            </p>
            <ul style={{ listStyle: 'none', padding: 0, display: 'grid', gap: '1rem' }}>
              {issued.map((b) => (
                <li
                  key={b.badgeCode}
                  className="card"
                  style={{ display: 'flex', gap: '1rem', alignItems: 'center', flexWrap: 'wrap' }}
                >
                  <QrImage value={b.qrToken} size={140} alt={`QR accreditation pass for ${b.fullName}`} />
                  <div>
                    <strong style={{ fontSize: '1.1rem' }}>{b.fullName}</strong>
                    <div style={{ marginBlock: '0.25rem' }}>
                      Badge: <code>{b.badgeCode}</code>
                    </div>
                    <div>
                      {b.category} ·{' '}
                      <span className={statusPillClass(b.accreditationStatus)}>
                        {b.accreditationStatus}
                      </span>
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        )}

        <footer style={{ marginBlockStart: '1.5rem' }}>
          <p className="field-hint" style={{ margin: 0 }}>
            Secured by ConvocationOS · {info.organisationName}
          </p>
        </footer>
      </section>
    </main>
  );
}

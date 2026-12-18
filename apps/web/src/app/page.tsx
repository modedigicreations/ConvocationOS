import type { Metadata } from 'next';
import Link from 'next/link';
import { MarketingShell } from '../components/marketing/MarketingShell';
import { siteConfig } from '../lib/siteConfig';
import styles from './marketing.module.css';

export const metadata: Metadata = {
  title: 'ConvocationOS | Operations & Command Platform for Large Gatherings',
  description:
    'ConvocationOS is an offline-first operations and command platform for large religious conventions: crowd-safety, delegates, volunteers, logistics, safeguarding, WhatsApp self-service and executive reporting.',
  alternates: { canonical: '/' },
  openGraph: {
    title: 'ConvocationOS | Operations & Command Platform for Large Gatherings',
    description:
      'Run multi-venue conventions with command-centre calm: live crowd-safety, offline check-in, volunteer safeguarding, live bus ETAs and WhatsApp self-service.',
    type: 'website'
  }
};

const FEATURES: Array<{ icon: string; title: string; body: string }> = [
  {
    icon: '🛡️',
    title: 'Live crowd-density & safety board',
    body: 'Real-time occupancy per venue from active-session check-ins, ranked most-at-risk first, so Command can redirect flow before a crush develops.'
  },
  {
    icon: '🪪',
    title: 'Delegates & offline QR badges',
    body: 'Register delegates and groups and issue signed QR badges that verify at the gate even when the network drops.'
  },
  {
    icon: '👥',
    title: 'Volunteers, vetting & safeguarding',
    body: 'Deploy volunteers to departments and shifts, with safeguarding clearance gating sensitive roles and guarded minor check-in and check-out.'
  },
  {
    icon: '🚌',
    title: 'Accommodation, transport & live ETA',
    body: 'Allocate hostel beds, plan fleets, and share live bus GPS ETAs with delegates — no native driver app required.'
  },
  {
    icon: '💬',
    title: 'WhatsApp self-service, multi-language',
    body: 'Delegates get rooms, schedules, bus ETAs and lost-item help over WhatsApp in English or Nigerian Pidgin, matched by a privacy-preserving phone index.'
  },
  {
    icon: '🏪',
    title: 'Vendor accreditation & stalls',
    body: 'Accredit marketplace vendors, allocate stalls to venues, and track commission on gross sales.'
  },
  {
    icon: '📊',
    title: 'Executive dashboards & year-over-year',
    body: 'Budgets, expenditure and attendance roll up to executive reporting with year-over-year comparison across event editions.'
  },
  {
    icon: '📶',
    title: 'Offline-first field operations',
    body: 'An installable app with an encrypted offline vault keeps registration and check-in working in low-connectivity camps, syncing when back online.'
  }
];

const SECURITY: Array<{ title: string; body: string }> = [
  {
    title: 'Per-tenant data isolation',
    body: 'PostgreSQL row-level security isolates every organisation’s data; the application role can never bypass it.'
  },
  {
    title: 'Envelope encryption at rest',
    body: 'Per-tenant data keys wrapped by a master key encrypt sensitive fields such as delegate phone numbers.'
  },
  {
    title: 'Tamper-evident audit ledger',
    body: 'A hash-chained, write-once audit trail records privileged actions for accountability.'
  },
  {
    title: 'Step-up MFA for high-risk actions',
    body: 'VIP accreditation, broadcasts and budget approvals require a fresh time-based one-time code.'
  },
  {
    title: 'Offline-verifiable signed badges',
    body: 'Cryptographically signed QR badges verify without trusting the scanning device or a live connection.'
  },
  {
    title: 'Least-privilege department roles',
    body: 'Granular permissions keep confidential medical and welfare records visible only to the right staff.'
  }
];

export default function LandingPage() {
  return (
    <MarketingShell>
      {/* Hero */}
      <section className={styles.hero}>
        <div className={styles.heroInner}>
          <p className={styles.eyebrow}>Operations &amp; command platform</p>
          <h1 className={styles.heroTitle}>{siteConfig.tagline}</h1>
          <p className={styles.heroSub}>
            {siteConfig.productName} helps teams run large, multi-venue religious conventions —
            crowd-safety, delegates, volunteers, accommodation, transport, welfare and executive
            accountability — in one offline-first workspace built for the field.
          </p>
          <div className={styles.heroCtas}>
            <Link href="/console" className={styles.btnPrimary}>
              Open the console
            </Link>
            <Link href="/#features" className={styles.btnGhost}>
              Explore features
            </Link>
          </div>
          <div className={styles.trustBar}>
            <span>📶 Offline-first PWA</span>
            <span>🔒 Per-tenant data isolation</span>
            <span>💬 WhatsApp in English &amp; Pidgin</span>
            <span>🛡️ Safeguarding built in</span>
          </div>
        </div>
      </section>

      {/* Features */}
      <section className={styles.section} id="features">
        <p className={styles.eyebrow}>What it does</p>
        <h2 className={styles.sectionTitle}>One workspace, every department</h2>
        <p className={styles.sectionLead}>
          From the command centre to the camp gate, {siteConfig.productName} keeps registration,
          logistics, welfare and leadership working from the same live picture.
        </p>
        <div className={styles.featureGrid}>
          {FEATURES.map((f) => (
            <article key={f.title} className={styles.featureCard}>
              <div className={styles.featureIcon} aria-hidden="true">
                {f.icon}
              </div>
              <h3>{f.title}</h3>
              <p>{f.body}</p>
            </article>
          ))}
        </div>
      </section>

      {/* Security */}
      <section className={styles.section} id="security">
        <div className={styles.securityPanel}>
          <p className={styles.eyebrow}>Security &amp; trust</p>
          <h2 className={styles.sectionTitle}>Built to protect people’s data</h2>
          <p className={styles.sectionLead}>
            Conventions handle sensitive personal data — including minors and medical and welfare
            cases. {siteConfig.productName} is engineered so that data stays isolated, encrypted and
            accountable.
          </p>
          <ul className={styles.securityGrid}>
            {SECURITY.map((s) => (
              <li key={s.title}>
                <strong>{s.title}</strong>
                <span>{s.body}</span>
              </li>
            ))}
          </ul>
        </div>
      </section>

      {/* CTA band */}
      <section className={styles.section}>
        <div className={styles.ctaBand}>
          <h2>Ready to run your next convention?</h2>
          <p>
            Create an organisation workspace, register your first venue and event, and bring your
            departments onto one platform.
          </p>
          <Link href="/console" className={styles.btnPrimary}>
            Open the console
          </Link>
        </div>
      </section>
    </MarketingShell>
  );
}

import type { Metadata } from 'next';
import Link from 'next/link';
import { MarketingShell } from '../../components/marketing/MarketingShell';
import { siteConfig, formatPolicyDate } from '../../lib/siteConfig';
import styles from '../marketing.module.css';

export const metadata: Metadata = {
  title: 'Privacy Policy | ConvocationOS',
  description:
    'How ConvocationOS, operated by Mode Digital Creations, collects, uses, protects and shares personal data, including data processed on behalf of organisations.',
  alternates: { canonical: '/privacy' }
};

export default function PrivacyPage() {
  const email = siteConfig.contact.privacy;
  return (
    <MarketingShell>
      <article className={styles.legal}>
        <h1>Privacy Policy</h1>
        <p className={styles.legalMeta}>Last updated: {formatPolicyDate()}</p>

        <p className={styles.legalNote}>
          This policy describes how the platform is designed to handle data. It is provided for
          transparency and is not legal advice; {siteConfig.operatorShortName} should confirm the
          legal entity details, jurisdiction and contact addresses with qualified counsel before
          relying on it in production.
        </p>

        <nav className={styles.tocNav} aria-label="Contents">
          <p>On this page</p>
          <ol>
            <li>
              <a href="#who-we-are">Who we are &amp; our roles</a>
            </li>
            <li>
              <a href="#data-we-process">Data we process</a>
            </li>
            <li>
              <a href="#purposes">Purposes &amp; legal bases</a>
            </li>
            <li>
              <a href="#children">Children &amp; safeguarding data</a>
            </li>
            <li>
              <a href="#whatsapp">WhatsApp &amp; messaging</a>
            </li>
            <li>
              <a href="#security">How we protect data</a>
            </li>
            <li>
              <a href="#sharing">Sharing &amp; sub-processors</a>
            </li>
            <li>
              <a href="#retention">Retention</a>
            </li>
            <li>
              <a href="#rights">Your rights</a>
            </li>
            <li>
              <a href="#storage">Cookies &amp; local storage</a>
            </li>
            <li>
              <a href="#changes">Changes &amp; contact</a>
            </li>
          </ol>
        </nav>

        <h2 id="who-we-are">1. Who we are &amp; our roles</h2>
        <p>
          {siteConfig.productName} (“the Platform”, “we”, “us”) is operated by{' '}
          {siteConfig.operatorLegalName}. The Platform is a business-to-business service that
          organisations — such as churches, ministries and convention organisers (“Organisations”)
          — use to run large gatherings.
        </p>
        <p>
          For the account holders and staff who administer an Organisation’s workspace, we act as a{' '}
          <strong>data controller</strong>. For the personal data an Organisation enters about its
          delegates, volunteers, guests and vendors, the Organisation is the{' '}
          <strong>data controller</strong> and we act as a <strong>data processor</strong>, handling
          that data only on the Organisation’s documented instructions.
        </p>

        <h2 id="data-we-process">2. Data we process</h2>
        <h3>Account &amp; administrator data (we are controller)</h3>
        <ul>
          <li>Name, email address and organisational role of staff who sign in.</li>
          <li>
            Authentication data, including password hashes and, where enabled, multi-factor
            authentication secrets.
          </li>
          <li>Security and audit logs of privileged actions taken in the workspace.</li>
        </ul>
        <h3>Operational data (we are processor for the Organisation)</h3>
        <ul>
          <li>
            Delegate and guest records: name, branch or church, category, and contact details.
            Phone numbers are encrypted at rest and matched for messaging through a
            privacy-preserving index rather than stored in the clear for lookup.
          </li>
          <li>Volunteer records, including skills, deployment, shifts and safeguarding status.</li>
          <li>
            Accommodation, transport and attendance records, including check-in events and bus
            location data used to estimate arrival times.
          </li>
          <li>
            Where an Organisation chooses to use those modules, confidential welfare and medical
            case notes, and child-safeguarding and guardianship records.
          </li>
        </ul>

        <h2 id="purposes">3. Purposes &amp; legal bases</h2>
        <p>
          We process account data to provide, secure and support the Platform, to authenticate
          users, and to maintain audit trails. We process operational data solely to deliver the
          service to the Organisation. Under the Nigeria Data Protection Act 2023 and comparable
          laws, processing relies on bases such as performance of a contract, the legitimate
          interests of the Organisation in running its event safely, consent where required, and
          compliance with legal obligations. Organisations are responsible for establishing the
          lawful basis for the personal data they load into the Platform.
        </p>

        <h2 id="children">4. Children &amp; safeguarding data</h2>
        <p>
          The Platform includes safeguarding features that may involve data about minors — for
          example guardianship records and guarded check-in and check-out. This data is
          particularly sensitive. Where an Organisation uses these features, it must ensure it has
          the appropriate legal basis and consent from a parent or guardian, and must restrict
          access to authorised safeguarding personnel. We process children’s data only on the
          Organisation’s instructions and apply the same encryption, access-control and audit
          protections described below.
        </p>

        <h2 id="whatsapp">5. WhatsApp &amp; messaging</h2>
        <p>
          Delegates may interact with an Organisation’s event over WhatsApp for self-service such as
          room, schedule, transport and lost-item requests. Inbound messages are matched to a
          delegate using a keyed, tenant-scoped index derived from the phone number, so the plain
          number is not stored for lookup. Message content is processed to generate a reply and is
          logged to the Organisation’s workspace for support and accountability. Delivery depends on
          third-party messaging providers, who process the message in transit under their own terms.
        </p>

        <h2 id="security">6. How we protect data</h2>
        <ul>
          <li>Row-level security isolates each Organisation’s data at the database level.</li>
          <li>
            Sensitive fields are encrypted at rest using per-tenant keys wrapped by a master key.
          </li>
          <li>A hash-chained, write-once audit ledger records privileged actions.</li>
          <li>High-risk actions require step-up multi-factor authentication.</li>
          <li>
            Access follows least privilege; confidential medical and welfare records are restricted
            to the relevant department.
          </li>
          <li>Data in transit is protected with industry-standard encryption.</li>
        </ul>
        <p>
          No system is perfectly secure, but we design, review and operate the Platform to reduce
          risk and to make misuse detectable.
        </p>

        <h2 id="sharing">7. Sharing &amp; sub-processors</h2>
        <p>
          We do not sell personal data. We share data only with service providers that help us run
          the Platform — such as cloud hosting and messaging providers — under contracts that limit
          them to processing on our instructions. We may disclose data where required by law or to
          protect the safety of people at an event. An Organisation’s data is not shared with other
          Organisations.
        </p>

        <h2 id="retention">8. Retention</h2>
        <p>
          Operational data is retained for as long as the Organisation maintains it in the Platform
          or as required to provide the service, after which it is deleted or returned in line with
          the Organisation’s instructions and our agreement. Audit and security logs may be kept
          longer where needed for accountability or legal compliance. Account data is retained for
          the life of the account and a reasonable period afterwards.
        </p>

        <h2 id="rights">9. Your rights</h2>
        <p>
          Subject to applicable law, individuals may have rights to access, correct, delete or
          restrict the processing of their personal data, to object to certain processing, and to
          data portability. Because much of the data is held on behalf of an Organisation, requests
          about operational data are usually directed to the relevant Organisation as controller; we
          will assist the Organisation in responding. For account data, or to reach us about any
          request, contact us at <a href={`mailto:${email}`}>{email}</a>. You may also have the
          right to complain to the Nigeria Data Protection Commission or your local regulator.
        </p>

        <h2 id="storage">10. Cookies &amp; local storage</h2>
        <p>
          The Platform uses strictly necessary browser storage to operate: session and
          authentication tokens to keep you signed in, a service worker to enable offline use, and
          an encrypted offline vault that temporarily holds field data (such as pending check-ins)
          on your device until it syncs. We do not use third-party advertising or cross-site
          tracking cookies on the Platform.
        </p>

        <h2 id="changes">11. Changes &amp; contact</h2>
        <p>
          We may update this policy as the Platform evolves. Material changes will be reflected by
          updating the “last updated” date above. Questions about privacy can be sent to{' '}
          <a href={`mailto:${email}`}>{email}</a>.
        </p>
        <p>
          See also our <Link href="/terms">Terms of Use</Link>.
        </p>
      </article>
    </MarketingShell>
  );
}

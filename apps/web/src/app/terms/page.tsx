import type { Metadata } from 'next';
import Link from 'next/link';
import { MarketingShell } from '../../components/marketing/MarketingShell';
import { siteConfig, formatPolicyDate } from '../../lib/siteConfig';
import styles from '../marketing.module.css';

export const metadata: Metadata = {
  title: 'Terms of Use | ConvocationOS',
  description:
    'The terms governing use of ConvocationOS, the operations and command platform operated by Mode Digital Creations.',
  alternates: { canonical: '/terms' }
};

export default function TermsPage() {
  const legalEmail = siteConfig.contact.legal;
  return (
    <MarketingShell>
      <article className={styles.legal}>
        <h1>Terms of Use</h1>
        <p className={styles.legalMeta}>Last updated: {formatPolicyDate()}</p>

        <p className={styles.legalNote}>
          These terms are provided for transparency and are not legal advice.{' '}
          {siteConfig.operatorShortName} should confirm the legal entity details, jurisdiction and
          commercial terms with qualified counsel before relying on them in production.
        </p>

        <nav className={styles.tocNav} aria-label="Contents">
          <p>On this page</p>
          <ol>
            <li>
              <a href="#acceptance">Acceptance of these terms</a>
            </li>
            <li>
              <a href="#service">The service</a>
            </li>
            <li>
              <a href="#accounts">Accounts &amp; organisations</a>
            </li>
            <li>
              <a href="#customer-data">Your data &amp; responsibilities</a>
            </li>
            <li>
              <a href="#acceptable-use">Acceptable use</a>
            </li>
            <li>
              <a href="#ip">Intellectual property</a>
            </li>
            <li>
              <a href="#availability">Availability &amp; warranties</a>
            </li>
            <li>
              <a href="#liability">Limitation of liability</a>
            </li>
            <li>
              <a href="#indemnity">Indemnity</a>
            </li>
            <li>
              <a href="#termination">Suspension &amp; termination</a>
            </li>
            <li>
              <a href="#governing-law">Governing law</a>
            </li>
            <li>
              <a href="#changes">Changes &amp; contact</a>
            </li>
          </ol>
        </nav>

        <h2 id="acceptance">1. Acceptance of these terms</h2>
        <p>
          These Terms of Use (“Terms”) govern access to and use of {siteConfig.productName} (“the
          Platform”), operated by {siteConfig.operatorLegalName} (“we”, “us”). By creating a
          workspace or using the Platform, you agree to these Terms on behalf of yourself and any
          organisation you represent. If you do not agree, do not use the Platform.
        </p>

        <h2 id="service">2. The service</h2>
        <p>
          The Platform provides operations and command tooling for large gatherings, including
          delegate registration, attendance, volunteer management, accommodation and transport
          logistics, safeguarding, welfare, vendor accreditation, messaging and reporting. We may
          add, change or remove features over time. Some features depend on third-party services
          (for example messaging and mapping) that are outside our control.
        </p>

        <h2 id="accounts">3. Accounts &amp; organisations</h2>
        <p>
          A workspace belongs to the organisation that creates it (“Organisation”). The Organisation
          is responsible for its users, for assigning roles and permissions appropriately, and for
          keeping credentials and multi-factor devices secure. You must provide accurate information
          and are responsible for activity under your account. Notify us promptly of any
          unauthorised access.
        </p>

        <h2 id="customer-data">4. Your data &amp; responsibilities</h2>
        <p>
          You retain ownership of the data you enter (“Customer Data”). You grant us a limited
          licence to host and process Customer Data solely to provide and support the Platform, as
          described in our <Link href="/privacy">Privacy Policy</Link>. You are responsible for
          Customer Data and must ensure that:
        </p>
        <ul>
          <li>
            you have a lawful basis and any required consents to collect and process the personal
            data you load, including delegate and volunteer data;
          </li>
          <li>
            where you use safeguarding features involving minors, you have appropriate consent from
            a parent or guardian and restrict access to authorised personnel;
          </li>
          <li>
            you handle confidential welfare and medical records in line with applicable law and your
            own policies.
          </li>
        </ul>

        <h2 id="acceptable-use">5. Acceptable use</h2>
        <p>You agree not to:</p>
        <ul>
          <li>use the Platform unlawfully or to infringe the rights of others;</li>
          <li>
            upload malicious code, attempt to breach security or access data belonging to another
            organisation;
          </li>
          <li>
            probe, scan or load-test the Platform without our written permission, or circumvent
            access controls, rate limits or audit mechanisms;
          </li>
          <li>
            misuse messaging features to send unsolicited, deceptive or harassing communications;
          </li>
          <li>resell or provide the Platform to third parties except as expressly permitted.</li>
        </ul>

        <h2 id="ip">6. Intellectual property</h2>
        <p>
          The Platform, including its software, design and documentation, is owned by{' '}
          {siteConfig.operatorLegalName} and its licensors and is protected by intellectual-property
          laws. These Terms grant you a non-exclusive, non-transferable right to use the Platform
          during your subscription; no other rights are granted. Feedback you provide may be used to
          improve the Platform without obligation to you.
        </p>

        <h2 id="availability">7. Availability &amp; warranties</h2>
        <p>
          We aim to keep the Platform available and reliable, and it is built to work offline in the
          field, but we do not guarantee uninterrupted or error-free operation. Except where
          prohibited by law, the Platform is provided “as is” and “as available”, without warranties
          of any kind, whether express or implied, including fitness for a particular purpose. The
          Platform supports event operations but does not replace your own safety, security,
          medical and safeguarding procedures and professional judgement.
        </p>

        <h2 id="liability">8. Limitation of liability</h2>
        <p>
          To the fullest extent permitted by law, neither party is liable for indirect, incidental,
          special or consequential damages, or for loss of profits, revenue, data or goodwill. Our
          total aggregate liability arising out of or relating to the Platform will not exceed the
          amounts paid by the Organisation for the Platform in the twelve months before the event
          giving rise to the claim. Nothing in these Terms excludes liability that cannot be
          excluded by law.
        </p>

        <h2 id="indemnity">9. Indemnity</h2>
        <p>
          You will indemnify and hold us harmless from claims arising out of your Customer Data, your
          use of the Platform in breach of these Terms, or your violation of applicable law or the
          rights of a third party.
        </p>

        <h2 id="termination">10. Suspension &amp; termination</h2>
        <p>
          You may stop using the Platform at any time. We may suspend or terminate access if you
          materially breach these Terms, if required by law, or to protect the Platform or the
          safety of people at an event. On termination, your right to use the Platform ends; we will
          make Customer Data available for export or deletion in line with the Privacy Policy and any
          agreement between us.
        </p>

        <h2 id="governing-law">11. Governing law</h2>
        <p>
          These Terms are governed by the laws of {siteConfig.governingLaw}, and the parties submit
          to the exclusive jurisdiction of {siteConfig.jurisdiction}, without prejudice to any
          mandatory consumer protections that apply where you are based.
        </p>

        <h2 id="changes">12. Changes &amp; contact</h2>
        <p>
          We may update these Terms as the Platform evolves; material changes will be reflected by
          updating the “last updated” date above, and continued use after changes take effect
          constitutes acceptance. Questions about these Terms can be sent to{' '}
          <a href={`mailto:${legalEmail}`}>{legalEmail}</a>.
        </p>
        <p>
          See also our <Link href="/privacy">Privacy Policy</Link>.
        </p>
      </article>
    </MarketingShell>
  );
}

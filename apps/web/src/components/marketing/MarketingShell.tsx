import Link from 'next/link';
import type { ReactNode } from 'react';
import { siteConfig } from '../../lib/siteConfig';
import styles from '../../app/marketing.module.css';

export function MarketingShell({ children }: { children: ReactNode }) {
  const year = new Date().getFullYear();
  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <div className={styles.headerInner}>
          <Link href="/" className={styles.brand}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/icon.svg" alt="" width={32} height={32} className={styles.brandMark} />
            <span>{siteConfig.productName}</span>
          </Link>
          <nav className={styles.nav} aria-label="Primary">
            <div className={styles.navLinks}>
              <Link href="/#features" className={styles.navLink}>
                Features
              </Link>
              <Link href="/#security" className={styles.navLink}>
                Security
              </Link>
              <Link href="/register" className={styles.navLink}>
                Register
              </Link>
              <Link href="/privacy" className={styles.navLink}>
                Privacy
              </Link>
              <Link href="/terms" className={styles.navLink}>
                Terms
              </Link>
            </div>
            <Link href="/console" className={styles.btnPrimary}>
              Open console
            </Link>
          </nav>
        </div>
      </header>

      <main className={styles.main}>{children}</main>

      <footer className={styles.footer}>
        <div className={styles.footerInner}>
          <span>
            © {year} {siteConfig.operatorLegalName}. {siteConfig.productName} is an operations and
            command platform for large gatherings.
          </span>
          <div className={styles.footerLinks}>
            <Link href="/">Home</Link>
            <Link href="/privacy">Privacy Policy</Link>
            <Link href="/terms">Terms of Use</Link>
            <Link href="/console">Console</Link>
            <a href={`mailto:${siteConfig.contact.general}`}>Contact</a>
          </div>
        </div>
      </footer>
    </div>
  );
}

'use client';

import { useCallback, useEffect, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { Status, useAction } from '@/components/ui';
import { useAuth } from '@/lib/auth';
import { AUTH_URL, call, NOTIFICATIONS_URL } from '@/lib/platform';
import { portal } from '@/portal';

const links = [
  ['/', 'Dashboard'],
  ['/media', 'Media'],
  ['/notifications', 'Notifications'],
  ['/settings/profile', 'Settings'],
];

function UnverifiedBanner() {
  const { busy, error, done, run } = useAction();
  const resend = () => run(async () => (await call<{ message: string }>(`${AUTH_URL}/auth/email/resend`, { method: 'POST' })).message);

  return (
    <div className="banner">
      Your email address is not confirmed.{' '}
      <button type="button" className="link" onClick={resend} disabled={busy}>Send the link again</button>
      <Status error={error} done={done} />
    </div>
  );
}

export default function AppLayout({ children }: { children: ReactNode }) {
  const { user, signOut } = useAuth();
  const router = useRouter();
  const path = usePathname();
  const [unread, setUnread] = useState(0);

  useEffect(() => {
    if (user === null) router.replace('/login');
  }, [user, router]);

  const count = useCallback(() => {
    call<{ meta: { unread: number } }>(`${NOTIFICATIONS_URL}/me/notifications`)
      .then((r) => setUnread(r.meta.unread))
      .catch(() => setUnread(0));
  }, []);

  const signedIn = Boolean(user);
  useEffect(() => {
    if (!signedIn) return;
    count();
    // The inbox page announces what the user has read.
    window.addEventListener('notifications-changed', count);
    return () => window.removeEventListener('notifications-changed', count);
  }, [signedIn, path, count]);

  if (!user) return <main className="centred"><p className="muted">Loading…</p></main>;

  // The screen is only a convenience: your API must check roles itself.
  if (portal.role && !user.roles.includes(portal.role)) {
    return (
      <main className="centred">
        <div className="card narrow">
          <h1>No access</h1>
          <p className="muted">{user.email} does not have the “{portal.role}” role.</p>
          <button type="button" onClick={signOut}>Sign out</button>
        </div>
      </main>
    );
  }

  return (
    <div className="shell">
      <aside>
        <p className="eyebrow">{portal.name}</p>
        <nav>
          {links.map(([href, label]) => (
            <Link key={href} href={href} className={(href === '/' ? path === '/' : path.startsWith(href.split('/').slice(0, 2).join('/'))) ? 'active' : undefined}>
              {label}
              {href === '/notifications' && unread > 0 ? <span className="badge">{unread}</span> : null}
            </Link>
          ))}
        </nav>
        <div className="account">
          <strong>{user.name}</strong>
          <span className="muted">{user.email}</span>
          <button type="button" className="secondary" onClick={signOut}>Sign out</button>
        </div>
      </aside>
      <main>
        {user.email_verified ? null : <UnverifiedBanner />}
        {children}
      </main>
    </div>
  );
}

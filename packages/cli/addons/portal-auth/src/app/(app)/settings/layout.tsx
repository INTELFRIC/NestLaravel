'use client';

import type { ReactNode } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';

const tabs = [
  ['/settings/profile', 'Profile'],
  ['/settings/password', 'Password'],
  ['/settings/two-factor', 'Two-factor'],
  ['/settings/sessions', 'Sessions'],
  ['/settings/notifications', 'Notifications'],
  ['/settings/appearance', 'Appearance'],
];

export default function SettingsLayout({ children }: { children: ReactNode }) {
  const path = usePathname();

  return (
    <>
      <h1>Settings</h1>
      <nav className="tabs">
        {tabs.map(([href, label]) => (
          <Link key={href} href={href} className={path === href ? 'active' : undefined}>{label}</Link>
        ))}
      </nav>
      {children}
    </>
  );
}

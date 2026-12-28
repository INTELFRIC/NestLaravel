'use client';

import { useEffect, type ReactNode } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { useAuth } from '@/lib/auth';

export default function GuestLayout({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  const router = useRouter();
  const path = usePathname();
  // Links from emails stay usable while signed in.
  const leave = Boolean(user) && path !== '/verify-email' && path !== '/reset-password';

  useEffect(() => {
    if (leave) router.replace('/');
  }, [leave, router]);

  return leave ? null : children;
}

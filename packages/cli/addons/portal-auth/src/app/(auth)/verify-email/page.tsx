'use client';

import { Suspense } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { AuthLayout } from '@/components/auth-layout';
import { Status, useAction } from '@/components/ui';
import { useAuth } from '@/lib/auth';
import { guest } from '@/lib/platform';

// A button, not an automatic call: mail scanners open links, and the link works only once.
function Confirm() {
  const token = useSearchParams().get('token') ?? '';
  const { reload } = useAuth();
  const { busy, error, done, run } = useAction();

  const confirm = () =>
    run(async () => {
      const { message } = await guest<{ message: string }>('/auth/verify-email', { token });
      await reload();
      return message;
    });

  return (
    <>
      <Status error={error} done={done} />
      {done ? null : <button type="button" onClick={confirm} disabled={busy || !token}>{busy ? 'Checking…' : 'Confirm my email'}</button>}
      <p className="links">
        <Link href="/">Continue</Link>
      </p>
    </>
  );
}

export default function VerifyEmailPage() {
  return (
    <AuthLayout title="Confirm your email" description="One click finishes setting up your account.">
      <Suspense>
        <Confirm />
      </Suspense>
    </AuthLayout>
  );
}

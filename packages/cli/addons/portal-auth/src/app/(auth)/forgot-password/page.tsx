'use client';

import Link from 'next/link';
import { AuthLayout } from '@/components/auth-layout';
import { Field, Status, text, useAction } from '@/components/ui';
import { guest } from '@/lib/platform';

export default function ForgotPasswordPage() {
  const { busy, error, done, submit } = useAction();
  const request = submit(async (form) => (await guest<{ message: string }>('/auth/forgot-password', { email: text(form, 'email') })).message);

  return (
    <AuthLayout title="Forgot your password?" description="Enter your email and we will send you a reset link.">
      <form onSubmit={request}>
        <Field label="Email" name="email" type="email" autoComplete="email" required errors={error?.errors.email} />
        <Status error={error} done={done} />
        <button disabled={busy}>{busy ? 'Sending…' : 'Email the link'}</button>
      </form>
      <p className="links">
        <Link href="/login">Back to sign in</Link>
      </p>
    </AuthLayout>
  );
}

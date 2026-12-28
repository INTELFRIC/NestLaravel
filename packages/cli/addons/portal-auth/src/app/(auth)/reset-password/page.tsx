'use client';

import { Suspense } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { AuthLayout } from '@/components/auth-layout';
import { Field, Status, text, useAction } from '@/components/ui';
import { ApiError, forget, guest } from '@/lib/platform';

function ResetForm() {
  const token = useSearchParams().get('token') ?? '';
  const { busy, error, done, submit } = useAction();

  const reset = submit(async (form) => {
    if (text(form, 'password') !== text(form, 'confirm')) {
      throw new ApiError('The passwords do not match.', 422, { confirm: ['The passwords do not match.'] });
    }
    const { message } = await guest<{ message: string }>('/auth/reset-password', { token, password: text(form, 'password') });
    // The service signed every session out.
    forget();
    return message;
  });

  if (done) return <p className="success">{done} <Link href="/login">Sign in</Link></p>;

  return (
    <form onSubmit={reset}>
      <Field label="New password" name="password" type="password" autoComplete="new-password" required minLength={10} errors={error?.errors.password} />
      <Field label="Confirm password" name="confirm" type="password" autoComplete="new-password" required errors={error?.errors.confirm} />
      <Status error={error} />
      <button disabled={busy || !token}>{busy ? 'Saving…' : 'Set the new password'}</button>
    </form>
  );
}

export default function ResetPasswordPage() {
  return (
    <AuthLayout title="Reset your password" description="Choose a password of at least 10 characters.">
      <Suspense>
        <ResetForm />
      </Suspense>
    </AuthLayout>
  );
}

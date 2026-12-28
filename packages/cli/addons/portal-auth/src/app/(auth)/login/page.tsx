'use client';

import { useState } from 'react';
import Link from 'next/link';
import { AuthLayout } from '@/components/auth-layout';
import { Field, Status, text, useAction } from '@/components/ui';
import { useAuth } from '@/lib/auth';
import { ApiError, guest, type Tokens, type User } from '@/lib/platform';
import { portal } from '@/portal';

export default function LoginPage() {
  const { accept } = useAuth();
  const { busy, error, submit } = useAction();
  const [secondFactor, setSecondFactor] = useState(false);
  const [recovery, setRecovery] = useState(false);

  const signIn = submit(async (form) => {
    try {
      const { data } = await guest<{ data: Tokens & { user: User } }>('/auth/login', {
        email: text(form, 'email'),
        password: text(form, 'password'),
        otp: text(form, 'otp') || undefined,
        recovery_code: text(form, 'recovery_code') || undefined,
      });
      accept(data);
    } catch (e) {
      if (e instanceof ApiError && e.twoFactorRequired) {
        setSecondFactor(true);
        // The first time is a question, not a failure.
        if (!text(form, 'otp') && !text(form, 'recovery_code')) return;
        throw new ApiError('That code is not valid.', 401);
      }
      throw e;
    }
  });

  return (
    <AuthLayout title="Sign in" description={secondFactor ? 'Enter the code from your authenticator app.' : 'Welcome back.'}>
      <form onSubmit={signIn}>
        <Field label="Email" name="email" type="email" autoComplete="email" required readOnly={secondFactor} errors={error?.errors.email} />
        <Field label="Password" name="password" type="password" autoComplete="current-password" required readOnly={secondFactor} />
        {secondFactor && !recovery ? <Field label="Two-factor code" name="otp" inputMode="numeric" autoComplete="one-time-code" maxLength={6} required autoFocus /> : null}
        {secondFactor && recovery ? <Field label="Recovery code" name="recovery_code" autoComplete="off" required autoFocus /> : null}
        {secondFactor ? (
          <button type="button" className="link" onClick={() => setRecovery(!recovery)}>
            {recovery ? 'Use an authenticator code' : 'Use a recovery code'}
          </button>
        ) : null}
        <Status error={error} />
        <button disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
      </form>
      <p className="links">
        <Link href="/forgot-password">Forgot your password?</Link>
        {portal.registration ? <Link href="/register">Create an account</Link> : null}
      </p>
    </AuthLayout>
  );
}

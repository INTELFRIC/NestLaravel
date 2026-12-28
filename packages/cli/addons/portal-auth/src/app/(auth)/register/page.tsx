'use client';

import Link from 'next/link';
import { notFound } from 'next/navigation';
import { AuthLayout } from '@/components/auth-layout';
import { Field, Status, text, useAction } from '@/components/ui';
import { useAuth } from '@/lib/auth';
import { ApiError, guest, type Tokens, type User } from '@/lib/platform';
import { portal } from '@/portal';

export default function RegisterPage() {
  const { accept } = useAuth();
  const { busy, error, submit } = useAction();
  if (!portal.registration) notFound();

  const create = submit(async (form) => {
    if (text(form, 'password') !== text(form, 'confirm')) {
      throw new ApiError('The passwords do not match.', 422, { confirm: ['The passwords do not match.'] });
    }
    const { data } = await guest<{ data: Tokens & { user: User } }>('/auth/register', {
      name: text(form, 'name'),
      email: text(form, 'email'),
      password: text(form, 'password'),
    });
    accept(data);
  });

  return (
    <AuthLayout title="Create an account" description="We will email you a link to confirm your address.">
      <form onSubmit={create}>
        <Field label="Name" name="name" autoComplete="name" required maxLength={100} errors={error?.errors.name} />
        <Field label="Email" name="email" type="email" autoComplete="email" required errors={error?.errors.email} />
        <Field label="Password" name="password" type="password" autoComplete="new-password" required minLength={10} errors={error?.errors.password} />
        <Field label="Confirm password" name="confirm" type="password" autoComplete="new-password" required errors={error?.errors.confirm} />
        <Status error={error} />
        <button disabled={busy}>{busy ? 'Creating…' : 'Create account'}</button>
      </form>
      <p className="links">
        <Link href="/login">Already have an account? Sign in</Link>
      </p>
    </AuthLayout>
  );
}

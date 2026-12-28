'use client';

import { Card, Field, Status, text, useAction } from '@/components/ui';
import { ApiError, AUTH_URL, call } from '@/lib/platform';

export default function PasswordPage() {
  const { busy, error, done, submit } = useAction();

  const change = submit(async (form) => {
    if (text(form, 'password') !== text(form, 'confirm')) {
      throw new ApiError('The passwords do not match.', 422, { confirm: ['The passwords do not match.'] });
    }
    await call(`${AUTH_URL}/auth/change-password`, {
      method: 'POST',
      body: { current_password: text(form, 'current_password'), password: text(form, 'password') },
    });
    document.querySelector('form')?.reset();
    return 'Password changed. Your other sessions were signed out.';
  });

  return (
    <Card title="Password" description="At least 10 characters.">
      <form onSubmit={change}>
        <Field label="Current password" name="current_password" type="password" autoComplete="current-password" required />
        <Field label="New password" name="password" type="password" autoComplete="new-password" required minLength={10} errors={error?.errors.password} />
        <Field label="Confirm new password" name="confirm" type="password" autoComplete="new-password" required errors={error?.errors.confirm} />
        <Status error={error} done={done} />
        <button disabled={busy}>Change password</button>
      </form>
    </Card>
  );
}

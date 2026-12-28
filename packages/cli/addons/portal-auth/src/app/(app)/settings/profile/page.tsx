'use client';

import { useState } from 'react';
import { Card, Field, Status, text, useAction } from '@/components/ui';
import { useAuth } from '@/lib/auth';
import { AUTH_URL, call, forget } from '@/lib/platform';

export default function ProfilePage() {
  const { user, reload } = useAuth();
  const [email, setEmail] = useState(user?.email ?? '');
  const profile = useAction();
  const deletion = useAction();
  if (!user) return null;

  const moved = email.trim().toLowerCase() !== user.email;

  const save = profile.submit(async (form) => {
    await call(`${AUTH_URL}/auth/me`, { method: 'PUT', body: { name: text(form, 'name'), email, password: text(form, 'password') || undefined } });
    await reload();
    return moved ? 'Saved. Confirm your new address with the link we sent.' : 'Saved.';
  });

  const remove = deletion.submit(async (form) => {
    if (!window.confirm('Delete your account? This cannot be undone.')) return;
    await call(`${AUTH_URL}/auth/me`, { method: 'DELETE', body: { password: text(form, 'password') } });
    forget();
    await reload();
  });

  return (
    <>
      <Card title="Profile" description="Your name and email address.">
        <form onSubmit={save}>
          <Field label="Name" name="name" defaultValue={user.name} required maxLength={100} errors={profile.error?.errors.name} />
          <Field label="Email" name="email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} required errors={profile.error?.errors.email} />
          {moved ? <Field label="Password (needed to change the email)" name="password" type="password" autoComplete="current-password" required /> : null}
          <Status error={profile.error} done={profile.done} />
          <button disabled={profile.busy}>Save</button>
        </form>
      </Card>
      <Card title="Delete account" description="Removes your sign-in. Files and notifications held by other services are not removed.">
        <form onSubmit={remove}>
          <Field label="Password" name="password" type="password" autoComplete="current-password" required />
          <Status error={deletion.error} />
          <button className="danger-button" disabled={deletion.busy}>Delete account</button>
        </form>
      </Card>
    </>
  );
}

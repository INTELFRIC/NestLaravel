'use client';

import { useState } from 'react';
import { Card, Field, Status, text, useAction } from '@/components/ui';
import { useAuth } from '@/lib/auth';
import { AUTH_URL, call } from '@/lib/platform';

type Setup = { secret: string; otpauth_url: string };

export default function TwoFactorPage() {
  const { user, reload } = useAuth();
  const [setup, setSetup] = useState<Setup | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  const { busy, error, submit } = useAction();
  if (!user) return null;

  const start = submit(async (form) => {
    setSetup((await call<{ data: Setup }>(`${AUTH_URL}/auth/2fa/setup`, { method: 'POST', body: { password: text(form, 'password') } })).data);
  });
  const confirm = submit(async (form) => {
    const { data } = await call<{ data: { recovery_codes: string[] } }>(`${AUTH_URL}/auth/2fa/confirm`, { method: 'POST', body: { otp: text(form, 'otp') } });
    setCodes(data.recovery_codes);
    setSetup(null);
    await reload();
  });
  const disable = submit(async (form) => {
    await call(`${AUTH_URL}/auth/2fa/disable`, { method: 'POST', body: { password: text(form, 'password') } });
    setCodes(null);
    await reload();
  });

  return (
    <Card title="Two-factor authentication" description={user.two_factor ? 'On: signing in asks for a code from your app.' : 'Off. Protect your account with an authenticator app.'}>
      {codes ? (
        <>
          <p><strong>Save these recovery codes now. They are shown only once.</strong></p>
          <pre>{codes.join('\n')}</pre>
        </>
      ) : null}

      {!user.two_factor && !setup ? (
        <form key="start" onSubmit={start}>
          <Field label="Password" name="password" type="password" autoComplete="current-password" required />
          <Status error={error} />
          <button disabled={busy}>Turn on</button>
        </form>
      ) : null}

      {!user.two_factor && setup ? (
        <form key="confirm" onSubmit={confirm}>
          <p>Add this key to your authenticator app, then enter the code it shows.</p>
          <pre>{setup.secret}</pre>
          <p><a href={setup.otpauth_url}>Open in an authenticator app on this device</a></p>
          <Field label="Code" name="otp" inputMode="numeric" autoComplete="one-time-code" maxLength={6} required autoFocus />
          <Status error={error} />
          <button disabled={busy}>Confirm</button>
        </form>
      ) : null}

      {user.two_factor ? (
        <form key="disable" onSubmit={disable}>
          <Field label="Password" name="password" type="password" autoComplete="current-password" required />
          <Status error={error} />
          <button className="danger-button" disabled={busy}>Turn off</button>
        </form>
      ) : null}
    </Card>
  );
}

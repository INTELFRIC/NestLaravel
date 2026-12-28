'use client';

import { useEffect, useState } from 'react';
import { Card, Status, useAction } from '@/components/ui';
import { call, NOTIFICATIONS_URL } from '@/lib/platform';

type Preferences = Record<string, boolean>;

const labels: Record<string, string> = { email: 'Email', sms: 'SMS', in_app: 'In-app inbox' };

export default function NotificationSettingsPage() {
  const [preferences, setPreferences] = useState<Preferences | null>(null);
  const { busy, error, done, run } = useAction();

  useEffect(() => {
    void run(async () => setPreferences((await call<{ data: Preferences }>(`${NOTIFICATIONS_URL}/me/preferences`)).data));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- load once
  }, []);

  const toggle = (channel: string, on: boolean) =>
    run(async () => {
      setPreferences((await call<{ data: Preferences }>(`${NOTIFICATIONS_URL}/me/preferences`, { method: 'PUT', body: { [channel]: on } })).data);
      return 'Saved.';
    });

  return (
    <Card title="Notifications" description="Choose how the application may reach you.">
      {Object.entries(preferences ?? {}).map(([channel, on]) => (
        <label key={channel} className="check">
          <input type="checkbox" checked={on} disabled={busy} onChange={(e) => toggle(channel, e.target.checked)} />
          {labels[channel] ?? channel}
        </label>
      ))}
      <Status error={error} done={done} />
    </Card>
  );
}

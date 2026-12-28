'use client';

import { useCallback, useEffect, useState } from 'react';
import { Card, Status, useAction } from '@/components/ui';
import { AUTH_URL, call } from '@/lib/platform';

type Session = { id: string; ip: string; user_agent: string; last_active: string; current: boolean };

export default function SessionsPage() {
  const [sessions, setSessions] = useState<Session[]>([]);
  const { busy, error, run } = useAction();

  const load = useCallback(async () => setSessions((await call<{ data: Session[] }>(`${AUTH_URL}/auth/sessions`)).data), []);
  useEffect(() => {
    void run(load);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- run is recreated on every render
  }, [load]);

  const revoke = (id: string) =>
    run(async () => {
      await call(`${AUTH_URL}/auth/sessions/${id}`, { method: 'DELETE' });
      await load();
    });

  return (
    <Card title="Sessions" description="Where you are signed in. Sign out anything you do not recognise.">
      <Status error={error} />
      <ul className="rows">
        {sessions.map((session) => (
          <li key={session.id}>
            <span className="grow">
              <strong>{session.user_agent || 'Unknown device'}</strong>
              <span className="muted">{session.ip} · last active {session.last_active} UTC{session.current ? ' · this device' : ''}</span>
            </span>
            {session.current ? null : <button type="button" className="link danger" disabled={busy} onClick={() => revoke(session.id)}>Sign out</button>}
          </li>
        ))}
      </ul>
    </Card>
  );
}

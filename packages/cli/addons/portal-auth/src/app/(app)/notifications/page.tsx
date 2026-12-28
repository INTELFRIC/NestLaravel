'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { Card, Status, useAction } from '@/components/ui';
import { call, NOTIFICATIONS_URL } from '@/lib/platform';

type Note = { id: string; subject: string | null; body: string; read_at: string | null; created_at: string };
type Page = { data: Note[]; meta: { unread: number; page: number; last_page: number } };

export default function NotificationsPage() {
  const [list, setList] = useState<Page | null>(null);
  const [page, setPage] = useState(1);
  const { error, run } = useAction();

  const load = useCallback(async () => setList(await call<Page>(`${NOTIFICATIONS_URL}/me/notifications?page=${page}`)), [page]);
  useEffect(() => {
    void run(load);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- run is recreated on every render
  }, [load]);

  const mark = (path: string) =>
    run(async () => {
      await call(`${NOTIFICATIONS_URL}/me/notifications/${path}`, { method: 'POST' });
      await load();
      window.dispatchEvent(new Event('notifications-changed'));
    });

  return (
    <>
      <h1>Notifications</h1>
      <p><Link href="/settings/notifications">Choose what you receive</Link></p>
      <Status error={error} />
      <Card title="Inbox" description={list ? `${list.meta.unread} unread` : undefined}>
        {list && list.meta.unread > 0 ? <button type="button" className="secondary" onClick={() => mark('read-all')}>Mark all as read</button> : null}
        {list?.data.length === 0 ? <p className="muted">No notifications yet.</p> : null}
        <ul className="rows">
          {list?.data.map((note) => (
            <li key={note.id} className={note.read_at ? 'read' : undefined}>
              <span className="grow">
                <strong>{note.subject}</strong>
                <span>{note.body}</span>
                <span className="muted">{new Date(note.created_at).toLocaleString()}</span>
              </span>
              {note.read_at ? null : <button type="button" className="link" onClick={() => mark(`${note.id}/read`)}>Mark as read</button>}
            </li>
          ))}
        </ul>
        {list && list.meta.last_page > 1 ? (
          <p className="pager">
            <button type="button" className="secondary" disabled={page <= 1} onClick={() => setPage(page - 1)}>Previous</button>
            <span>Page {list.meta.page} of {list.meta.last_page}</span>
            <button type="button" className="secondary" disabled={page >= list.meta.last_page} onClick={() => setPage(page + 1)}>Next</button>
          </p>
        ) : null}
      </Card>
    </>
  );
}

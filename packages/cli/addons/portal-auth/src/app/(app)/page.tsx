'use client';

import Link from 'next/link';
import { Card } from '@/components/ui';
import { useAuth } from '@/lib/auth';

export default function DashboardPage() {
  const { user } = useAuth();
  if (!user) return null;

  return (
    <>
      <h1>Welcome, {user.name}</h1>
      <div className="grid">
        <Card title="Account" description={user.email}>
          <p>Email: {user.email_verified ? 'confirmed' : 'not confirmed'}</p>
          <p>Two-factor: {user.two_factor ? 'on' : <Link href="/settings/two-factor">off — turn it on</Link>}</p>
          <p>Roles: {user.roles.join(', ') || 'none'}</p>
        </Card>
        <Card title="Media" description="Upload and share files.">
          <Link href="/media">Open your library</Link>
        </Card>
        <Card title="Notifications" description="Messages from the application.">
          <Link href="/notifications">Open your inbox</Link>
        </Card>
      </div>
    </>
  );
}

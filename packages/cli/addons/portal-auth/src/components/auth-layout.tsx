import type { ReactNode } from 'react';
import { portal } from '@/portal';

export function AuthLayout({ title, description, children }: { title: string; description: string; children: ReactNode }) {
  return (
    <main className="centred">
      <div className="card narrow">
        <p className="eyebrow">{portal.name}</p>
        <h1>{title}</h1>
        <p className="muted">{description}</p>
        {children}
      </div>
    </main>
  );
}

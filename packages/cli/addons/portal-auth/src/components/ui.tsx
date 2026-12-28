'use client';

import { useState, type FormEvent, type InputHTMLAttributes, type ReactNode } from 'react';
import { ApiError } from '@/lib/platform';

/** Run a form or button action, keeping its progress, field errors and messages. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const [done, setDone] = useState<string | null>(null);

  async function run(action: () => Promise<string | void>) {
    setBusy(true);
    setError(null);
    setDone(null);
    try {
      setDone((await action()) ?? null);
    } catch (e) {
      setError(e instanceof ApiError ? e : new ApiError(e instanceof Error ? e.message : 'Something went wrong.', 0));
    } finally {
      setBusy(false);
    }
  }

  /** For <form onSubmit>. */
  const submit = (action: (form: FormData) => Promise<string | void>) => (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const element = event.currentTarget;
    void run(() => action(new FormData(element)));
  };

  return { busy, error, done, run, submit, setError };
}

export const text = (form: FormData, name: string) => String(form.get(name) ?? '');

export function Field({ label, errors, ...input }: InputHTMLAttributes<HTMLInputElement> & { label: string; errors?: string[] }) {
  return (
    <label className="field">
      <span>{label}</span>
      <input aria-invalid={errors ? true : undefined} {...input} />
      {errors ? <span className="error">{errors[0]}</span> : null}
    </label>
  );
}

export function Status({ error, done }: { error: ApiError | null; done?: string | null }) {
  // Field errors are shown under their fields.
  if (error && Object.keys(error.errors).length === 0) return <p className="error" role="alert">{error.message}</p>;
  return done ? <p className="success" role="status">{done}</p> : null;
}

export function Card({ title, description, children }: { title: string; description?: string; children: ReactNode }) {
  return (
    <section className="card">
      <header>
        <h2>{title}</h2>
        {description ? <p className="muted">{description}</p> : null}
      </header>
      {children}
    </section>
  );
}

'use client';

import { useSyncExternalStore } from 'react';
import { Card } from '@/components/ui';

const options = [
  ['', 'System'],
  ['light', 'Light'],
  ['dark', 'Dark'],
];

const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

const saved = () => window.localStorage.getItem('theme') ?? '';

function choose(value: string) {
  if (value) {
    window.localStorage.setItem('theme', value);
    document.documentElement.dataset.theme = value;
  } else {
    window.localStorage.removeItem('theme');
    delete document.documentElement.dataset.theme;
  }
  listeners.forEach((listener) => listener());
}

export default function AppearancePage() {
  const theme = useSyncExternalStore(subscribe, saved, () => '');

  return (
    <Card title="Appearance" description="Saved in this browser.">
      {options.map(([value, label]) => (
        <label key={label} className="check">
          <input type="radio" name="theme" checked={theme === value} onChange={() => choose(value)} />
          {label}
        </label>
      ))}
    </Card>
  );
}

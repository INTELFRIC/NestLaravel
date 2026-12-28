'use client';

import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { AUTH_URL, call, forget, keep, signedIn, type Tokens, type User } from './platform';

type State = {
  /** undefined while loading, null when signed out. */
  user: User | null | undefined;
  /** Store the tokens from login or register. */
  accept: (session: Tokens & { user: User }) => void;
  reload: () => Promise<void>;
  signOut: () => Promise<void>;
};

const Context = createContext<State | null>(null);

async function currentUser(): Promise<User | null> {
  try {
    return signedIn() ? (await call<{ data: User }>(`${AUTH_URL}/auth/me`)).data : null;
  } catch {
    return null;
  }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null | undefined>(undefined);

  const reload = useCallback(async () => setUser(await currentUser()), []);

  useEffect(() => {
    void currentUser().then(setUser);
  }, []);

  const accept = useCallback((session: Tokens & { user: User }) => {
    keep(session);
    setUser(session.user);
  }, []);

  const signOut = useCallback(async () => {
    try {
      await call(`${AUTH_URL}/auth/logout`, { method: 'POST' });
    } catch {
      // Already signed out on the server.
    }
    forget();
    setUser(null);
  }, []);

  return <Context.Provider value={{ user, accept, reload, signOut }}>{children}</Context.Provider>;
}

export function useAuth(): State {
  const state = useContext(Context);
  if (!state) throw new Error('useAuth needs <AuthProvider>.');
  return state;
}

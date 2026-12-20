import { useState, type FormEvent } from 'react';

import { AuthHttpError } from '../api/auth';
import { isAbortError } from '../api/health';
import { useAuth } from './context';

function errorMessage(error: unknown): string {
  if (error instanceof AuthHttpError) return error.message;
  if (isAbortError(error)) return '';
  return 'The request could not be completed. Check the server and try again.';
}

/** Minimal login and open-registration screen. */
export default function AuthScreen() {
  const auth = useAuth();
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      if (mode === 'login') {
        await auth.login(username, password);
      } else {
        await auth.register(username, password);
        setMode('login');
        setNotice('Account created. Log in to continue.');
      }
      setPassword('');
    } catch (requestError) {
      setError(errorMessage(requestError));
    } finally {
      setBusy(false);
    }
  };

  const changeMode = (next: 'login' | 'register') => {
    setMode(next);
    setPassword('');
    setError(null);
    setNotice(null);
  };

  return (
    <section className="auth-panel" aria-labelledby="auth-title">
      <h2 id="auth-title">{mode === 'login' ? 'Log in' : 'Create account'}</h2>
      <form onSubmit={submit}>
        <div>
          <label htmlFor="auth-username">Username</label>
          <input
            id="auth-username"
            name="username"
            autoComplete="username"
            value={username}
            onChange={(event) => setUsername(event.target.value)}
            required
          />
        </div>
        <div>
          <label htmlFor="auth-password">Password</label>
          <input
            id="auth-password"
            name="password"
            type="password"
            autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            required
          />
        </div>
        <button className="button" type="submit" disabled={busy}>
          {mode === 'login' ? 'Log in' : 'Create account'}
        </button>
      </form>
      {mode === 'login' && auth.registrationMode === 'open' ? (
        <button className="button" type="button" onClick={() => changeMode('register')}>
          Register
        </button>
      ) : null}
      {mode === 'register' ? (
        <button className="button" type="button" onClick={() => changeMode('login')}>
          Back to login
        </button>
      ) : null}
      {notice !== null ? <p role="status">{notice}</p> : null}
      {error !== null && error !== '' ? <p role="alert">{error}</p> : null}
    </section>
  );
}

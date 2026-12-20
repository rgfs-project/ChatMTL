import { useState, type FormEvent } from 'react';

import { AuthHttpError } from '../api/auth';
import { isAbortError } from '../api/health';
import { useAuth } from './context';

function errorMessage(error: unknown): string {
  if (error instanceof AuthHttpError) return error.message;
  if (isAbortError(error)) return '';
  return 'The request could not be completed. Check the server and try again.';
}

/** Minimal authenticated logout and own-password change controls. */
export default function AccountPanel() {
  const auth = useAuth();
  const [showPassword, setShowPassword] = useState(false);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  if (auth.user === null) return null;

  const logout = async () => {
    setBusy(true);
    setError(null);
    try {
      await auth.logout();
    } catch (requestError) {
      setError(errorMessage(requestError));
    } finally {
      setBusy(false);
    }
  };

  const submitPassword = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await auth.changePassword(currentPassword, newPassword);
      setCurrentPassword('');
      setNewPassword('');
      setShowPassword(false);
      setNotice('Password changed. Other sessions were revoked.');
    } catch (requestError) {
      setError(errorMessage(requestError));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="account-panel" aria-label="Account controls">
      <p>
        Signed in as <strong>{auth.user.username}</strong> ({auth.user.role})
      </p>
      <button
        className="button"
        type="button"
        onClick={() => setShowPassword((current) => !current)}
      >
        Change password
      </button>
      <button className="button" type="button" onClick={logout} disabled={busy}>
        Log out
      </button>
      {showPassword ? (
        <form onSubmit={submitPassword}>
          <div>
            <label htmlFor="current-password">Current password</label>
            <input
              id="current-password"
              type="password"
              autoComplete="current-password"
              value={currentPassword}
              onChange={(event) => setCurrentPassword(event.target.value)}
              required
            />
          </div>
          <div>
            <label htmlFor="new-password">New password</label>
            <input
              id="new-password"
              type="password"
              autoComplete="new-password"
              value={newPassword}
              onChange={(event) => setNewPassword(event.target.value)}
              required
            />
          </div>
          <button className="button" type="submit" disabled={busy}>
            Update password
          </button>
        </form>
      ) : null}
      {notice !== null ? <p role="status">{notice}</p> : null}
      {error !== null && error !== '' ? <p role="alert">{error}</p> : null}
    </section>
  );
}

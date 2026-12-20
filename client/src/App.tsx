import AccountPanel from './auth/AccountPanel';
import AuthScreen from './auth/AuthScreen';
import { useAuth } from './auth/context';
import ConversationPanel from './ConversationPanel';
import HealthStatus from './HealthStatus';

export default function App() {
  const auth = useAuth();
  return (
    <main className="page">
      <header className="header">
        <h1 className="title">ChatDS</h1>
        <p className="subtitle">Self-hosted chat with canonical Markdown storage.</p>
      </header>
      {auth.state === 'unknown' ? (
        <p role="status">Checking authentication…</p>
      ) : auth.state === 'authenticated' && auth.user !== null ? (
        <>
          <AccountPanel />
          <ConversationPanel />
        </>
      ) : (
        <AuthScreen />
      )}
      <HealthStatus />
    </main>
  );
}

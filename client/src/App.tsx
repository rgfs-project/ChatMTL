import GenerationPanel from './GenerationPanel';
import HealthStatus from './HealthStatus';

export default function App() {
  return (
    <main className="page">
      <header className="header">
        <h1 className="title">ChatDS</h1>
        <p className="subtitle">Self-hosted chat with canonical Markdown storage.</p>
      </header>
      <GenerationPanel />
      <HealthStatus />
    </main>
  );
}

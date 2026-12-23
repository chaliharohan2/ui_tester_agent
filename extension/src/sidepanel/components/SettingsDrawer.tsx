import type { AgentSettings, VllmServer } from '../../types'

export function SettingsDrawer({
  settings,
  servers,
  models,
  modelStatus,
  backendOnline,
  onChange,
  onRefreshModels,
  onClose,
}: {
  settings: AgentSettings
  servers: VllmServer[]
  models: string[]
  modelStatus: 'idle' | 'loading' | 'error'
  backendOnline: boolean
  onChange: (patch: Partial<AgentSettings>) => void
  onRefreshModels: () => void
  onClose: () => void
}) {
  return (
    <div className="drawer">
      <div className="drawer-header">
        <h2>Settings</h2>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Close settings">
          ✕
        </button>
      </div>

      <div className="drawer-scroll settings-form">
        <div className="status-banner">
          <span className={`conn-dot ${backendOnline ? 'is-online' : 'is-offline'}`} />
          <span>
            Python backend: <strong>{backendOnline ? 'Connected' : 'Offline'}</strong>
          </span>
          <button type="button" className="btn-ghost btn-sm" onClick={onRefreshModels}>
            Reconnect
          </button>
        </div>

        <label className="field">
          <span>Python Backend URL</span>
          <input
            type="text"
            className="text-input"
            value={settings.backendUrl}
            onChange={(e) => onChange({ backendUrl: e.target.value })}
            placeholder="http://127.0.0.1:8788"
          />
        </label>

        {servers.length > 0 ? (
          <label className="field">
            <span>Local vLLM Server</span>
            <select
              className="text-input"
              value={settings.server}
              onChange={(e) => onChange({ server: e.target.value, model: '' })}
            >
              {servers.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.label}
                </option>
              ))}
            </select>
          </label>
        ) : null}

        <label className="field">
          <div className="field-row">
            <span>Model ({modelStatus === 'loading' ? 'loading…' : `${models.length} available`})</span>
            <button type="button" className="link-btn" onClick={onRefreshModels}>
              Refresh
            </button>
          </div>
          {models.length > 0 ? (
            <select
              className="text-input"
              value={settings.model}
              onChange={(e) => onChange({ model: e.target.value })}
            >
              {models.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          ) : (
            <input
              type="text"
              className="text-input"
              value={settings.model}
              onChange={(e) => onChange({ model: e.target.value })}
              placeholder="cyankiwi/Qwen3.8-27B-AWQ-INT4"
            />
          )}
        </label>

        <label className="field">
          <span>API Key (optional override)</span>
          <input
            type="password"
            className="text-input"
            value={settings.apiKey}
            onChange={(e) => onChange({ apiKey: e.target.value })}
            placeholder="Leave empty to use .env VLLM_API_KEY"
            autoComplete="off"
          />
        </label>

        <label className="field">
          <span>Before delete, pay, send or submit actions</span>
          <select
            className="text-input"
            value={settings.safetyMode}
            onChange={(e) => onChange({ safetyMode: e.target.value as AgentSettings['safetyMode'] })}
          >
            <option value="ask">Ask me first (recommended)</option>
            <option value="readonly">Never allow them (read-only testing)</option>
            <option value="allow">Allow without asking (disposable test data only)</option>
          </select>
        </label>

        <label className="field">
          <span>Allowed sites (besides the one a run starts on)</span>
          <input
            type="text"
            className="text-input"
            value={settings.allowedSites}
            onChange={(e) => onChange({ allowedSites: e.target.value })}
            placeholder="login.example.com, 10.0.0.5:5500"
          />
        </label>

        <div className="field-grid">
          <label className="field">
            <span>Temperature</span>
            <input
              type="number"
              className="text-input"
              step="0.1"
              min="0"
              max="2"
              value={settings.temperature}
              onChange={(e) => onChange({ temperature: Number(e.target.value) })}
            />
          </label>
          <label className="field">
            <span>Max Steps</span>
            <input
              type="number"
              className="text-input"
              min="5"
              max="100"
              value={settings.maxSteps}
              onChange={(e) => onChange({ maxSteps: Number(e.target.value) })}
            />
          </label>
        </div>

        <label className="field">
          <span>Max Tokens per Step</span>
          <input
            type="number"
            className="text-input"
            min="256"
            max="16384"
            step="256"
            value={settings.maxTokens}
            onChange={(e) => onChange({ maxTokens: Number(e.target.value) })}
          />
        </label>

        <label className="checkbox-field">
          <input
            type="checkbox"
            checked={settings.enableThinking}
            onChange={(e) => onChange({ enableThinking: e.target.checked })}
          />
          <span>Enable Qwen3 thinking / reasoning trace</span>
        </label>

        <label className="field">
          <span>Custom QA System Prompt (optional)</span>
          <textarea
            className="text-input"
            rows={4}
            value={settings.systemPrompt}
            onChange={(e) => onChange({ systemPrompt: e.target.value })}
            placeholder="Leave blank to use the built-in QA UI Testing Agent prompt…"
          />
        </label>
      </div>
    </div>
  )
}

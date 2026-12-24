import { createContext, useContext, useEffect, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react';
import { rememberAssistantCredentials, setAssistantCredentials, type AssistantCredentials } from './keyStore';
import { providerUrl, type ProviderConfig } from './provider';
import { connectionPreset, connectionPresets, type ConnectionPresetId } from './connectionPresets';
import { testAssistantConnection } from './connectionTest';
import { detectKeyProvider } from './modelDefaults';

function notifyProviderCredentials() {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event('camnc:assistant-credentials'));
}

interface ProviderDraft {
  presetId: ConnectionPresetId;
  config: ProviderConfig;
  key: string;
  remember: boolean;
  advanced: boolean;
  customModel: boolean;
  picked: boolean;
}

function initialDraft(value: AssistantCredentials | null): ProviderDraft {
  const initial = connectionPreset(value?.config);
  // A blank model means automatic: the connection test chooses from the provider's own list.
  const config = value?.config ?? { ...initial.config, model: '' };
  const listed = !config.model || initial.models.some(model => model.id === config.model);
  return {
    presetId: initial.id,
    config,
    key: value?.key ?? '',
    // Reloading should not ask for the key again; unticking keeps it for this app session only.
    remember: true,
    advanced: initial.id === 'other',
    customModel: !listed,
    picked: !!value,
  };
}

interface ProviderDraftContextValue {
  draft: ProviderDraft;
  setDraft: Dispatch<SetStateAction<ProviderDraft>>;
}
const ProviderDraftContext = createContext<ProviderDraftContextValue | null>(null);

/** Shares unsaved connection form state between sibling ProviderSettings instances (e.g. dock setup & Settings modal). */
export function ProviderDraftProvider({ initialValue, children }: { initialValue: AssistantCredentials | null; children: ReactNode }) {
  const [draft, setDraft] = useState<ProviderDraft>(() => initialDraft(initialValue));
  return <ProviderDraftContext.Provider value={{ draft, setDraft }}>{children}</ProviderDraftContext.Provider>;
}

/**
 * Key only: the key's prefix picks the provider, the provider's model list picks the text and image models, and a test
 * request confirms them before saving. Models, address and capabilities stay available as optional overrides.
 */
export function ProviderSettings({
  value,
  onSave,
  test = testAssistantConnection,
}: {
  value: AssistantCredentials | null;
  onSave: (value: AssistantCredentials | null) => void;
  test?: typeof testAssistantConnection;
}) {
  const shared = useContext(ProviderDraftContext);
  const [localDraft, setLocalDraft] = useState<ProviderDraft>(() => initialDraft(value));
  const draft = shared ? shared.draft : localDraft;
  const setDraft = shared ? shared.setDraft : setLocalDraft;
  const { presetId, config, key, remember, advanced, customModel, picked } = draft;
  const preset = connectionPresets.find(item => item.id === presetId)!;
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState('');
  const [notes, setNotes] = useState<string[]>([]);
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  // A connection saved elsewhere (the dock's first-run form, another assistant) replaces what this form shows: it stays
  // mounted in the settings dialog, so its first render's value would otherwise be kept.
  const shown = useRef(value);
  useEffect(() => {
    if (shown.current === value) return;
    shown.current = value;
    if (!value) {
      setDraft(prev => ({ ...prev, key: '', picked: false }));
      setError('');
      setNotes([]);
      return;
    }
    const next = connectionPreset(value.config);
    setDraft(prev => ({
      ...prev,
      presetId: next.id,
      config: value.config,
      key: value.key,
      customModel: !!value.config.model && !next.models.some(model => model.id === value.config.model),
      advanced: next.id === 'other',
      picked: true,
    }));
    setError('');
  }, [value, setDraft]);
  const choosePreset = (id: ConnectionPresetId, extra?: Partial<ProviderDraft>) => {
    const next = connectionPresets.find(item => item.id === id)!;
    setDraft(prev => ({
      ...prev,
      ...extra,
      presetId: id,
      config: { ...next.config, model: '' },
      customModel: false,
      advanced: id === 'other',
    }));
    setError('');
    setNotes([]);
  };
  const setConfig = (next: ProviderConfig) => setDraft(prev => ({ ...prev, config: next }));
  const validate = (requireModel: boolean) => {
    providerUrl(config);
    if (!key.trim()) throw new Error('Enter your API key.');
    if (requireModel && !config.model.trim() && !preset.models[0]) throw new Error('Enter the model ID from your provider.');
    if (!config.tools) throw new Error('The assistants need a model that supports tools.');
    const model = config.model.trim() || (requireModel ? preset.models[0]!.id : '');
    const imageModel = config.imageModel?.trim();
    const { imageModel: _image, ...rest } = config;
    return { key: key.trim(), config: { ...rest, model, ...(imageModel && { imageModel }) } };
  };
  const save = (next: AssistantCredentials) => {
    setAssistantCredentials(next, remember);
    notifyProviderCredentials();
    onSave(next);
  };
  return (
    <form
      className="cad-assistant-settings"
      noValidate
      aria-busy={testing}
      onSubmit={event => {
        event.preventDefault();
        if (testing) return;
        let next: AssistantCredentials;
        try {
          next = validate(false);
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : 'Unable to save this connection.');
          return;
        }
        const abort = new AbortController();
        controller.current = abort;
        setTesting(true);
        setError('');
        setNotes([]);
        void test(next.config, next.key, abort.signal)
          .then(result => {
            if (abort.signal.aborted) return;
            setConfig(result.config);
            setNotes(result.notes);
            save({ ...next, config: result.config });
          })
          .catch(cause => {
            if (!abort.signal.aborted) setError(cause instanceof Error ? cause.message : 'The connection test failed.');
          })
          .finally(() => {
            if (controller.current === abort) setTesting(false);
          });
      }}>
      <div className="cad-assistant-connection-intro">
        <span className="cad-assistant-eyebrow">ONE CONNECTION FOR EVERY ASSISTANT</span>
        <h3>Connect an AI provider</h3>
        <p>Paste your key. The provider, models, address and capabilities are chosen and checked for you.</p>
      </div>
      <label>
        API key
        <input
          type="password"
          autoComplete="off"
          placeholder={preset.keyPlaceholder}
          value={key}
          disabled={testing}
          onChange={event => {
            const nextKey = event.target.value;
            // Until a provider is picked by hand, the key's prefix chooses it.
            const detected = detectKeyProvider(nextKey);
            if (!picked && detected && detected !== presetId) choosePreset(detected, { key: nextKey });
            else setDraft(prev => ({ ...prev, key: nextKey }));
          }}
        />
      </label>
      <div className="cad-assistant-presets" role="radiogroup" aria-label="Provider">
        {connectionPresets.map(item => (
          <button
            type="button"
            role="radio"
            key={item.id}
            aria-checked={presetId === item.id}
            disabled={testing}
            onClick={() => choosePreset(item.id, { picked: true })}>
            {item.label}
          </button>
        ))}
      </div>
      <details className="cad-assistant-advanced">
        <summary>Models (optional)</summary>
        <fieldset disabled={testing}>
          <label>
            Design model
            <select
              value={customModel ? 'custom' : config.model}
              onChange={event => {
                const custom = event.target.value === 'custom';
                setDraft(prev => ({
                  ...prev,
                  customModel: custom,
                  config: custom ? prev.config : { ...prev.config, model: event.target.value },
                }));
              }}>
              <option value="">Automatic (recommended)</option>
              {preset.models.map(model => (
                <option key={model.id} value={model.id}>
                  {model.label}
                </option>
              ))}
              <option value="custom">Another model ID…</option>
            </select>
          </label>
          {customModel && (
            <label>
              Model ID
              <input value={config.model} placeholder="Model ID" onChange={event => setConfig({ ...config, model: event.target.value })} />
            </label>
          )}
          {config.kind !== 'anthropic' && (
            <label>
              Image model, for Carve
              <input
                value={config.imageModel ?? ''}
                placeholder="Automatic"
                onChange={event => setConfig({ ...config, imageModel: event.target.value || undefined })}
              />
            </label>
          )}
        </fieldset>
      </details>
      <label className="cad-assistant-check">
        <input
          type="checkbox"
          checked={remember}
          disabled={testing}
          onChange={event => setDraft(prev => ({ ...prev, remember: event.target.checked }))}
        />
        Remember on this device
      </label>
      <details
        className="cad-assistant-advanced"
        open={advanced}
        onToggle={event => {
          const open = event.currentTarget.open;
          setDraft(prev => (prev.advanced === open ? prev : { ...prev, advanced: open }));
        }}>
        <summary>Address and capabilities</summary>
        <fieldset disabled={testing}>
          <label>
            API address
            <input type="url" value={config.endpoint} onChange={event => setConfig({ ...config, endpoint: event.target.value })} />
          </label>
          <label>
            API type
            <select
              value={config.kind === 'anthropic' ? 'anthropic' : config.protocol}
              onChange={event =>
                setConfig(
                  event.target.value === 'anthropic'
                    ? { ...config, kind: 'anthropic', protocol: 'chat' }
                    : { ...config, kind: 'compatible', protocol: event.target.value as 'chat' | 'responses' }
                )
              }>
              <option value="anthropic">Anthropic Messages</option>
              <option value="responses">OpenAI Responses</option>
              <option value="chat">OpenAI Chat Completions</option>
            </select>
          </label>
          <label className="cad-assistant-check">
            <input type="checkbox" checked={config.images} onChange={event => setConfig({ ...config, images: event.target.checked })} />
            Try image input (the test turns it off if the model refuses images)
          </label>
          {config.kind === 'anthropic' && (
            <label className="cad-assistant-check">
              <input
                type="checkbox"
                checked={config.promptCaching !== false}
                onChange={event => setConfig({ ...config, promptCaching: event.target.checked })}
              />
              Reuse prompt context with Anthropic caching (cache writes are billed)
            </label>
          )}
          <button
            type="button"
            onClick={() => {
              try {
                save(validate(true));
              } catch (cause) {
                setError(cause instanceof Error ? cause.message : 'Unable to save this connection.');
              }
            }}>
            Save without testing
          </button>
        </fieldset>
      </details>
      <p>
        Your key and requests go straight from this browser to the provider. The key stays out of account sync and settings backups. The
        test sends one tiny request (well under a cent) and no design data.
      </p>
      <div className="cad-assistant-actions">
        {testing && <p role="status">Testing the connection…</p>}
        {notes.map(note => (
          <p key={note} role="status">
            {note}
          </p>
        ))}
        {error && <p role="alert">{error}</p>}
        <button type="submit" disabled={testing}>
          {testing ? 'Testing…' : 'Test and connect'}
        </button>
        {testing && (
          <button type="button" onClick={() => controller.current?.abort()}>
            Cancel
          </button>
        )}
        {value && !testing && (
          <button
            type="button"
            onClick={() => {
              rememberAssistantCredentials(null);
              notifyProviderCredentials();
              setDraft(prev => ({ ...prev, key: '' }));
              onSave(null);
            }}>
            Forget key
          </button>
        )}
      </div>
    </form>
  );
}

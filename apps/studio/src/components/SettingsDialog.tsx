import { useEffect, useId, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { assistant, hintParts, KEY_PAGES, PROVIDERS, type AssistantError, type AssistantResult, type AssistantView, type ProviderId } from '../lib/assistant.ts';
import { desktop, type CompatibleDisplay } from '../lib/desktop.ts';
import { getMotionPreference, setMotionPreference, type MotionPreference } from '../lib/motion.ts';
import { setSafeZones, useSafeZones } from '../lib/prefs.ts';
import { getLang, setLang, useStrings, type Lang } from '../strings/index.ts';
import { Icon } from './Icon.tsx';
import { Dialog, DialogSection } from './ui/Dialog.tsx';
import { ExportOption } from './ui/ExportOption.tsx';
import { radioKey } from './ui/radio.ts';
import { SegmentedControl } from './ui/SegmentedControl.tsx';
import { TabPanel, Tabs } from './ui/Tabs.tsx';
import { Toggle } from './ui/Toggle.tsx';

declare const __LYNK_VERSION__: string;

export type SettingsTab = 'general' | 'assistant';

function Row({ title, sub, children, testId, below }: { title: string; sub: string; children: ReactNode; testId?: string; below?: ReactNode }) {
  return (
    <div className="ui-setting" data-testid={testId}>
      <div>
        <div className="ui-setting-title">{title}</div>
        <div className="ui-setting-sub">{sub}</div>
        {below}
      </div>
      {children}
    </div>
  );
}

/**
 * Algemeen: language (switches at once), safe zones, Rustige beweging, automatic updates (only in the app),
 * Compatibele weergave (only in the Windows app; applies after a restart, offered here), the version.
 */
function GeneralSettings() {
  const s = useStrings(); const S = s.settings;
  const safe = useSafeZones();
  const [motion, setMotion] = useState<MotionPreference>(getMotionPreference);
  const [autoUpdate, setAutoUpdate] = useState<boolean | null>(null);
  const [display, setDisplay] = useState<CompatibleDisplay | null>(null);
  const [version, setVersion] = useState(__LYNK_VERSION__);
  const lang = getLang();

  useEffect(() => {
    if (!desktop.hasAutoUpdate()) return;
    let live = true;
    void desktop.getAutoUpdate().then((on) => { if (live && on !== null) setAutoUpdate(on); });
    void desktop.getCompatibleDisplay().then((d) => { if (live && d) setDisplay(d); });
    void desktop.version().then((v) => { if (live && v) setVersion(v); });
    return () => { live = false; };
  }, []);

  return (
    <>
      <div className="ui-settings">
        <Row title={S.language} sub={S.languageSub}>
          <SegmentedControl<Lang>
            label={S.language} value={lang} onChange={setLang}
            options={[{ value: 'nl', label: S.languages.nl }, { value: 'en', label: S.languages.en }]}
          />
        </Row>
        <Row title={S.safeZones} sub={S.safeZonesSub}>
          <Toggle checked={safe} onChange={setSafeZones} label={S.safeZones} testId="settings-safe-zones" />
        </Row>
        <Row title={S.motion} sub={S.motionSub}>
          <SegmentedControl<MotionPreference>
            label={S.motion} value={motion} onChange={(m) => { setMotionPreference(m); setMotion(m); }}
            options={(['system', 'on', 'off'] as const).map((m) => ({ value: m, label: S.motionOptions[m] }))}
          />
        </Row>
        {autoUpdate !== null && (
          <Row title={S.updates} sub={S.updatesSub}>
            <Toggle
              checked={autoUpdate} label={S.updates} testId="settings-auto-update"
              onChange={(on) => { setAutoUpdate(on); void desktop.setAutoUpdate(on); }}
            />
          </Row>
        )}
        {display && (
          <Row
            title={S.display} sub={S.displaySub}
            below={display.on !== display.active && (
              <div className="ui-setting-restart">
                <span className="t-label" data-testid="settings-restart-note">{S.displayRestart}</span>
                <button type="button" className="btn small" onClick={() => void desktop.relaunch()} data-testid="settings-restart">{S.restartNow}</button>
              </div>
            )}
          >
            <Toggle
              checked={display.on} label={S.display} testId="settings-compatible-display"
              onChange={(on) => {
                setDisplay({ ...display, on });
                void desktop.setCompatibleDisplay(on).then((d) => { if (d) setDisplay(d); });
              }}
            />
          </Row>
        )}
      </div>
      <div className="t-label ui-version">{S.version(version)}</div>
    </>
  );
}

/** The hint as R3-01 draws it, `sk-ant-` dots `3f9a`, built from the backend's `sk-ant-…3f9a`; the dots are not read out. */
function KeyHint({ hint }: { hint: string }) {
  const parts = hintParts(hint);
  if (!parts) return <>{hint}</>;
  return <>{parts.start}<span aria-hidden>{'•'.repeat(10)}</span>{parts.end}</>;
}

/**
 * AI-assistent: Claude or ChatGPT (a radio group of two cards), the chosen provider's key, its status,
 * the cost note with the link to the provider's key page, and "Andere AI-app koppelen".
 *
 * The key field is not React state: the typed key is read from the field once when she saves, sent to
 * main (the app) or the studio server (a browser), and the field is cleared. What comes back, and what
 * is shown, is the hint (`sk-ant-…3f9a`) and the status, never the key. The field is a text field drawn
 * as dots, outside any form: a password field in a form that goes away would look like a login to the
 * browser, which would offer to keep the key in its password manager.
 */
function AssistantSettings({ onConnect, reason }: { onConnect(): void; reason?: string }) {
  const s = useStrings(); const S = s.settings;
  const keyId = useId();
  /** What the backend last said: the chosen provider, its key's status and hint. */
  const [info, setInfo] = useState<AssistantView | null>(null);
  /** The card she just chose, shown as chosen while the backend saves it. */
  const [choosing, setChoosing] = useState<ProviderId | null>(null);
  const [savingKey, setSavingKey] = useState(false);
  const [error, setError] = useState<AssistantError | null>(null);
  /** Wijzigen: an empty field for a new key, in place of the hint. */
  const [editing, setEditing] = useState(false);
  /** Whether the field holds anything (so Bewaren can be off); never what it holds. */
  const [typed, setTyped] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const changeButton = useRef<HTMLButtonElement>(null);
  const retryButton = useRef<HTMLButtonElement>(null);
  const live = useRef(true);
  /** Only the answer to the latest request counts (she may click the other card before the first answer). */
  const latest = useRef(0);

  const answer = (n: number, r: AssistantResult) => {
    if (!live.current || n !== latest.current) return false;
    if (r.ok) { setInfo(r.info); setError(null); } else setError(r.code);
    return true;
  };

  /** Ask the backend how things are: on opening, and again from Opnieuw proberen (a refused key is checked again). */
  const load = async (retry: boolean) => {
    const n = ++latest.current;
    setError(null);
    const r = await assistant.get({ fresh: true });
    if (!answer(n, r) || !retry) return;
    // the retry button has gone: focus what took its place (or the button again, if it failed again)
    requestAnimationFrame(() => (r.ok ? changeButton.current ?? field.current : retryButton.current)?.focus());
  };

  useEffect(() => {
    live.current = true;
    void load(false);
    return () => { live.current = false; };
  }, []);

  const provider: ProviderId = choosing ?? info?.provider ?? 'claude';
  // the backend has answered for the provider shown
  const known = !!info && info.provider === provider && !choosing;
  const showHint = known && !!info.keyHint && !editing;
  // the first look failed: nothing to show but why, and a way to ask again
  const loadFailed = !info && !choosing && !!error;

  const choose = async (p: ProviderId) => {
    if (p === provider) return;
    const n = ++latest.current;
    setChoosing(p); setEditing(false); setError(null);
    const r = await assistant.setProvider(p);
    if (answer(n, r)) setChoosing(null);
  };

  const save = async () => {
    const el = field.current;
    if (!el || savingKey) return;
    const key = el.value;
    // sent once, then gone from the page; an empty field changes nothing
    el.value = '';
    setTyped(false);
    if (!key.trim()) return;
    const n = ++latest.current;
    setSavingKey(true); setError(null);
    const r = await assistant.setKey(provider, key);
    if (!live.current) return;
    setSavingKey(false);
    if (!answer(n, r)) return;
    if (r.ok) {
      setEditing(false);
      requestAnimationFrame(() => changeButton.current?.focus());
    }
    // refused: the field is back, empty, for another try
    else requestAnimationFrame(() => field.current?.focus());
  };

  /** Sleutel verwijderen: the backend forgets the key (an empty key removes it); a field for a new one takes its place. */
  const remove = async () => {
    if (savingKey) return;
    const n = ++latest.current;
    setSavingKey(true); setError(null);
    const r = await assistant.setKey(provider, '');
    if (!live.current) return;
    setSavingKey(false);
    if (!answer(n, r)) return;
    setEditing(false); setTyped(false);
    requestAnimationFrame(() => (r.ok ? field.current : changeButton.current)?.focus());
  };

  const change = () => {
    setEditing(true); setError(null); setTyped(false);
    // the field takes the hint's place: focus it once it is there
    requestAnimationFrame(() => field.current?.focus());
  };
  const cancel = () => {
    if (field.current) field.current.value = '';
    setEditing(false); setTyped(false); setError(null);
  };

  const onFieldKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    void save();
  };

  const openKeyPage = (e: MouseEvent<HTMLAnchorElement>) => {
    // in the app, main opens the page in her browser; in a browser, the link opens a new tab
    if (desktop.openKeyPage(provider)) e.preventDefault();
  };

  // while she types a new key, the old key's status would describe the wrong key; after a refusal the
  // error says what happened, never "checking" next to it
  const status = savingKey || (!known && !error) ? 'checking' : !known || editing || info.status === 'missing' ? null : info.status;

  return (
    <div className="ui-assistant">
      {reason && !(known && info.status === 'ok') && (
        <p className="ui-settings-reason t-body-sm" role="status" data-testid="settings-reason"><Icon name="alert" size={18} />{reason}</p>
      )}
      <DialogSection title={S.providerQuestion}>
        <div role="radiogroup" aria-label={S.providerGroup} className="ui-provider-grid" data-testid="settings-providers">
          {PROVIDERS.map((p, i) => (
            <ExportOption
              key={p} name={S.providers[p].name} meta={S.providers[p].by} checked={p === provider} testId={`settings-provider-${p}`}
              onSelect={() => void choose(p)} onKeyDown={(e) => radioKey(e, i, PROVIDERS.length, (n) => void choose(PROVIDERS[n]))}
            />
          ))}
        </div>
      </DialogSection>

      <div className="ui-key">
        {loadFailed && error ? (
          <div className="ui-key-row ui-key-retry">
            <div className="ui-key-status t-label is-problem" role="alert" data-testid="settings-key-error">
              <Icon name="alert" size={16} />{S.errors[error]}
            </div>
            <button ref={retryButton} type="button" className="btn" onClick={() => void load(true)} data-testid="settings-key-retry">{S.retry}</button>
          </div>
        ) : showHint || !known ? (
          <>
            <div className="ui-key-label t-caption" id={`${keyId}-label`}>{S.keyLabel[provider]}</div>
            <div className="ui-key-row">
              <span className="ui-key-box" role="group" aria-labelledby={`${keyId}-label`}>
                <Icon name="key" size={18} />
                <span className="ui-key-hint" data-testid="settings-key-hint">{showHint && info.keyHint ? <KeyHint hint={info.keyHint} /> : ''}</span>
              </span>
              <button ref={changeButton} type="button" className="btn" onClick={change} disabled={!showHint || savingKey} data-testid="settings-key-change">{S.change}</button>
              {showHint && (
                <button type="button" className="btn ghost" onClick={() => void remove()} disabled={savingKey} data-testid="settings-key-remove">{S.removeKey}</button>
              )}
            </div>
          </>
        ) : (
          <div className="ui-key-edit">
            <label className="ui-key-label t-caption" htmlFor={`${keyId}-input`}>{S.keyLabel[provider]}</label>
            <div className="ui-key-row">
              <span className="ui-key-box ui-key-box--input">
                <Icon name="key" size={18} />
                <input
                  ref={field} id={`${keyId}-input`} type="text" className="ui-key-input" autoComplete="off" spellCheck={false} autoCapitalize="off" autoCorrect="off"
                  data-1p-ignore="" data-lpignore="true" data-form-type="other"
                  readOnly={savingKey} placeholder={S.keyPlaceholder} onInput={(e) => setTyped(!!e.currentTarget.value.trim())} onKeyDown={onFieldKey}
                  data-testid="settings-key-input" aria-describedby={error ? `${keyId}-error` : undefined}
                />
              </span>
              {info?.keyHint && <button type="button" className="btn" onClick={cancel} disabled={savingKey}>{S.cancel}</button>}
              <button type="button" className="btn" onClick={() => void save()} disabled={!typed || savingKey} data-testid="settings-key-save">{S.save}</button>
            </div>
          </div>
        )}
        {status && (
          <div className={`ui-key-status t-label ${status === 'ok' || status === 'checking' ? '' : 'is-problem'}`} role="status" data-testid="settings-key-status">
            {status !== 'checking' && <Icon name={status === 'ok' ? 'check' : 'alert'} size={16} />}
            {S.keyStatus[status]}
          </div>
        )}
        {error && !loadFailed && (
          <div className="ui-key-status t-label is-problem" role="alert" id={`${keyId}-error`} data-testid="settings-key-error">
            <Icon name="alert" size={16} />{S.errors[error]}
          </div>
        )}
      </div>

      <p className="ui-key-cost t-body-sm">
        {S.cost}{' '}
        <a className="ui-link" href={KEY_PAGES[provider]} target="_blank" rel="noopener" onClick={openKeyPage} data-testid="settings-key-page">{S.whereKey}</a>
      </p>

      <Row title={S.otherApp} sub={S.otherAppSub} testId="settings-connect-row">
        <button type="button" className="btn small" onClick={onConnect} data-testid="settings-connect"><Icon name="link2" size={18} />{S.connect}</button>
      </Row>
    </div>
  );
}

/**
 * Instellingen (screen 11, R3-01): two tabs, Algemeen and AI-assistent. The same dialog opens in a
 * project and on the desktop app's start screen; the settings apply to every project. `reason`: why it
 * opened by itself (Beginnen on "Wat wil je maken?" without a key that works), shown on the AI tab.
 */
export function SettingsDialog({ onClose, onConnect, initialTab = 'general', reason }: {
  onClose(): void; onConnect(): void; initialTab?: SettingsTab; reason?: string;
}) {
  const s = useStrings(); const S = s.settings;
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  const tabs = useId();

  return (
    <Dialog
      title={S.title} subtitle={S.subtitle} onClose={onClose} width={640} testId="settings-dialog"
      actions={<button type="button" className="btn primary" onClick={onClose}>{S.done}</button>}
    >
      <Tabs<SettingsTab>
        label={S.title} idBase={tabs} value={tab} onChange={setTab} testId="settings-tabs"
        options={[{ value: 'general', label: S.tabs.general, testId: 'settings-tab-general' }, { value: 'assistant', label: S.tabs.assistant, testId: 'settings-tab-assistant' }]}
      />
      <TabPanel idBase={tabs} value="general" selected={tab === 'general'}><GeneralSettings /></TabPanel>
      <TabPanel idBase={tabs} value="assistant" selected={tab === 'assistant'}><AssistantSettings onConnect={onConnect} reason={reason} /></TabPanel>
    </Dialog>
  );
}

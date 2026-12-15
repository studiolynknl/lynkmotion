import { useEffect, useState, type ReactNode } from 'react';
import { desktop } from '../lib/desktop.ts';
import { claudeConnected } from '../lib/exportPlan.ts';
import { getMotionPreference, setMotionPreference, type MotionPreference } from '../lib/motion.ts';
import { setSafeZones, useSafeZones } from '../lib/prefs.ts';
import { useStudio } from '../lib/store.ts';
import { getLang, setLang, useStrings, type Lang } from '../strings/index.ts';
import { Dialog } from './ui/Dialog.tsx';
import { SegmentedControl } from './ui/SegmentedControl.tsx';
import { Toggle } from './ui/Toggle.tsx';

declare const __LYNK_VERSION__: string;

function Row({ title, sub, children }: { title: string; sub: string; children: ReactNode }) {
  return (
    <div className="ui-setting">
      <div>
        <div className="ui-setting-title">{title}</div>
        <div className="ui-setting-sub">{sub}</div>
      </div>
      {children}
    </div>
  );
}

/**
 * Screen 11, "Instellingen": language (switches at once), safe zones (the viewer's own setting),
 * Rustige beweging, automatic updates (only inside the desktop app), connecting Claude again, and
 * the version.
 */
export function SettingsDialog() {
  const s = useStrings(); const S = s.settings;
  const close = () => useStudio.setState({ dialog: null });
  const safe = useSafeZones();
  const [motion, setMotion] = useState<MotionPreference>(getMotionPreference);
  const [autoUpdate, setAutoUpdate] = useState<boolean | null>(null);
  const [version, setVersion] = useState(__LYNK_VERSION__);
  const connected = useStudio((x) => claudeConnected(x.activity, x.progress));
  const lang = getLang();

  useEffect(() => {
    if (!desktop.hasAutoUpdate()) return;
    let live = true;
    void desktop.getAutoUpdate().then((on) => { if (live && on !== null) setAutoUpdate(on); });
    void desktop.version().then((v) => { if (live && v) setVersion(v); });
    return () => { live = false; };
  }, []);

  return (
    <Dialog
      title={S.title} subtitle={S.subtitle} onClose={close} width={640} testId="settings-dialog"
      actions={<button type="button" className="btn primary" onClick={close}>{S.done}</button>}
    >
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
        <Row title={S.claude} sub={connected ? S.claudeSub : S.claudeNotConnected}>
          <button type="button" className="btn small" onClick={() => useStudio.setState({ dialog: 'connect' })} data-testid="settings-reconnect">{S.reconnect}</button>
        </Row>
      </div>
      <div className="t-label ui-version">{S.version(version)}</div>
    </Dialog>
  );
}

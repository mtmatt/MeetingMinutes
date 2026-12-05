import { useI18n } from "../i18n";
import { silentTabSupported } from "../lib/recorder";
import { useStoredFlag } from "../lib/storedFlag";

/** Whether the shared tab is muted on this computer while it is recorded, remembered in this browser. */
export function useSilentTabChoice(): [boolean, (on: boolean) => void] {
  const [on, set] = useStoredFlag("mm.silentTab");
  return [on && silentTabSupported(), set];
}

/** "Don't play the tab here": its sound is recorded, the speakers stay quiet, other tabs still play. */
export function SilentTabOption({ checked, onChange }: { checked: boolean; onChange: (on: boolean) => void }) {
  const { t } = useI18n();
  if (!silentTabSupported()) return null;
  return (
    <div className="field silent-tab-option">
      <label className="switch">
        <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
        <span className="switch-track" />
        <span className="switch-label">{t("recorder.silentTab")}</span>
      </label>
      <span className="field-hint">{t("recorder.silentTabHint")}</span>
    </div>
  );
}

import {
  POSIX_TZ_PRESETS,
  useClockConnection,
} from "../serial/ClockConnectionContext";
import type { Jp1Mode } from "../types/clockHost";

export function HardwareShellConfigCard() {
  const conn = useClockConnection();
  const { hwConfig, updateHwConfig } = conn;

  return (
    <section className="studio-card">
      <div className="card-header">
        <div>
          <span className="step-badge">ESP32-C3 Hardware Shell Config</span>
          <h2>Wi-Fi Credentials, Hostname, JP1 Jumper &amp; Timezone / NTP</h2>
        </div>
        <div className="header-actions">
          <button
            type="button"
            className="btn-secondary btn-compact"
            disabled={!conn.serialSupported || Boolean(conn.busyMessage)}
            onClick={() => void conn.saveHwConfigOverUsb()}
          >
            ⚡ Save Hardware Config (USB-C)
          </button>
          <button
            type="button"
            className="btn-secondary btn-compact"
            disabled={Boolean(conn.busyMessage)}
            onClick={() => void conn.saveHwConfigOverLan()}
          >
            🌐 Save Hardware Config (Wi-Fi LAN)
          </button>
        </div>
      </div>

      {conn.connError && <div className="alert-banner alert-error">{conn.connError}</div>}
      {conn.connSuccess && <div className="alert-banner alert-ok">{conn.connSuccess}</div>}

      <div className="subpanel">
        <div className="form-grid-3">
          <label className="field-block">
            <span className="field-label">Wi-Fi SSID</span>
            <input
              type="text"
              maxLength={32}
              placeholder="Home 2.4 GHz Wi-Fi SSID"
              value={hwConfig.wifi_ssid}
              onChange={(e) => updateHwConfig({ wifi_ssid: e.target.value })}
            />
            <span className="field-hint">Stored in ESP32 NVS (never written to .luau files)</span>
          </label>

          <label className="field-block">
            <span className="field-label">
              Wi-Fi Password {hwConfig.has_password ? "(saved in NVS)" : ""}
            </span>
            <input
              type="password"
              maxLength={64}
              placeholder={
                hwConfig.has_password
                  ? "Leave blank to keep saved password"
                  : "WPA2 password"
              }
              value={hwConfig.wifi_pass ?? ""}
              onChange={(e) => updateHwConfig({ wifi_pass: e.target.value })}
            />
          </label>

          <label className="field-block">
            <span className="field-label">mDNS Hostname (.local)</span>
            <input
              type="text"
              maxLength={31}
              value={hwConfig.hostname}
              onChange={(e) => updateHwConfig({ hostname: e.target.value })}
            />
            <span className="field-hint">
              Reachable on LAN at <code>http://{hwConfig.hostname || "word-clock"}.local</code>
            </span>
          </label>

          <label className="field-block">
            <span className="field-label">JP1 GPIO5 Hardware Mode</span>
            <select
              value={hwConfig.jp1_mode}
              onChange={(e) => updateHwConfig({ jp1_mode: e.target.value as Jp1Mode })}
            >
              <option value="button">LIGHT Tactile Button (JP1 1-2)</option>
              <option value="sensor">Photoresistor Divider (JP1 2-3)</option>
            </select>
            <span className="field-hint">
              Synced live with the 3D Simulator&apos;s JP1 jumper behavior
            </span>
          </label>

          <label className="field-block">
            <span className="field-label">POSIX Timezone (Automatic DST)</span>
            <select
              value={
                POSIX_TZ_PRESETS.some((p) => p.value === hwConfig.tz_posix)
                  ? hwConfig.tz_posix
                  : "__custom__"
              }
              onChange={(e) => {
                if (e.target.value !== "__custom__") {
                  updateHwConfig({ tz_posix: e.target.value });
                }
              }}
            >
              {POSIX_TZ_PRESETS.map((tz) => (
                <option key={tz.value} value={tz.value}>
                  {tz.label}
                </option>
              ))}
              <option value="__custom__">Custom POSIX String</option>
            </select>
            <input
              type="text"
              maxLength={63}
              value={hwConfig.tz_posix}
              onChange={(e) => updateHwConfig({ tz_posix: e.target.value })}
            />
          </label>

          <label className="field-block">
            <span className="field-label">NTP Time Server</span>
            <input
              type="text"
              maxLength={63}
              value={hwConfig.ntp_server}
              onChange={(e) => updateHwConfig({ ntp_server: e.target.value })}
            />
            <span className="field-hint">Used during transient scheduled NTP wakes</span>
          </label>
        </div>

        <div className="builder-actions-row">
          <button
            type="button"
            className="btn-ghost"
            disabled={!conn.serialSupported || Boolean(conn.busyMessage)}
            onClick={() => void conn.syncRtcOverUsb()}
          >
            🕒 Sync Browser Time to RTC (USB-C)
          </button>
          <button
            type="button"
            className="btn-ghost"
            disabled={Boolean(conn.busyMessage)}
            onClick={() => void conn.syncTimeOverLan()}
          >
            🕒 Sync Browser Time to RTC (Wi-Fi LAN)
          </button>
          <span className="field-hint">
            Target LAN Host: <code>{conn.lanHost}</code>
          </span>
        </div>
      </div>
    </section>
  );
}

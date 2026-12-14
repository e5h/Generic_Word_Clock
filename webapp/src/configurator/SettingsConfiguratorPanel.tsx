import { useEffect, useMemo, useState } from "react";
import { useOptionalClockConnection } from "../serial/ClockConnectionContext";
import { useStudioRuntime } from "../simulator/StudioRuntimeContext";
import type {
  RgbColor,
  SchemaFieldDescriptor,
} from "../types/clockHost";
import type { StudioWorkspaceContext } from "../types/studio";
import { downloadTextAsFile } from "../utils/download";

export function rgbToHex(c: RgbColor | undefined): string {
  const r = Math.max(0, Math.min(255, Math.round(c?.r ?? 0)));
  const g = Math.max(0, Math.min(255, Math.round(c?.g ?? 0)));
  const b = Math.max(0, Math.min(255, Math.round(c?.b ?? 0)));
  return `#${r.toString(16).padStart(2, "0")}${g.toString(16).padStart(2, "0")}${b
    .toString(16)
    .padStart(2, "0")}`;
}

export function hexToRgb(hex: string): RgbColor | null {
  const m = /^#?([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})$/.exec(hex.trim());
  if (!m) return null;
  return {
    r: parseInt(m[1], 16),
    g: parseInt(m[2], 16),
    b: parseInt(m[3], 16),
  };
}

function buildDefaultTableItem(
  itemFields: readonly SchemaFieldDescriptor[],
  customWords: readonly string[],
): Record<string, unknown> {
  const item: Record<string, unknown> = {};
  for (const sub of itemFields) {
    if (sub.type === "string_list") {
      if (Array.isArray(sub.default) && sub.default.length > 0) {
        item[sub.key] = [...sub.default];
      } else {
        item[sub.key] = [...customWords];
      }
    } else if (sub.type === "color" && sub.default && typeof sub.default === "object") {
      item[sub.key] = { ...(sub.default as Record<string, unknown>) };
    } else if (sub.default !== undefined) {
      item[sub.key] = sub.default;
    } else if (sub.type === "number") {
      item[sub.key] = sub.min ?? 1;
    } else if (sub.type === "boolean") {
      item[sub.key] = false;
    } else {
      item[sub.key] = "";
    }
  }
  return item;
}

function normalizeColorValue(val: unknown): RgbColor {
  if (val && typeof val === "object") {
    const rec = val as Record<string, unknown>;
    if (
      typeof rec.r === "number" &&
      typeof rec.g === "number" &&
      typeof rec.b === "number"
    ) {
      return { r: rec.r, g: rec.g, b: rec.b };
    }
  }
  return { r: 0, g: 255, b: 255 };
}

interface StringListEditorProps {
  value: string[];
  availableCustomWords: readonly string[];
  placeholder?: string;
  description?: string;
  onChange: (nextWords: string[]) => void;
}

function StringListFieldEditor({
  value,
  availableCustomWords,
  placeholder,
  description,
  onChange,
}: StringListEditorProps) {
  const [textDraft, setTextDraft] = useState<string>(() => value.join(", "));
  const joinedCanonical = value.join(", ");

  useEffect(() => {
    setTextDraft(joinedCanonical);
  }, [joinedCanonical]);

  const toggleWordChip = (word: string) => {
    const upper = word.toUpperCase();
    if (value.includes(upper)) {
      onChange(value.filter((w) => w !== upper));
    } else {
      onChange([...value, upper]);
    }
  };

  const commitFreeText = (raw: string) => {
    const parsed = raw
      .split(/[,\s]+/)
      .map((t) => t.trim().toUpperCase())
      .filter((t) => t.length > 0);
    const dedup: string[] = [];
    for (const token of parsed) {
      if (!dedup.includes(token)) {
        dedup.push(token);
      }
    }
    onChange(dedup);
  };

  return (
    <div className="string-list-editor">
      {availableCustomWords.length > 0 && (
        <div className="toggle-chip-bar">
          {availableCustomWords.map((cw) => {
            const upper = cw.toUpperCase();
            const active = value.includes(upper);
            return (
              <button
                key={upper}
                type="button"
                className={`word-toggle-chip ${active ? "word-toggle-chip-on" : ""}`}
                onClick={() => toggleWordChip(upper)}
              >
                {active ? "✓ " : "+ "}
                {upper}
              </button>
            );
          })}
        </div>
      )}
      <input
        type="text"
        value={textDraft}
        placeholder={placeholder ?? "e.g. MY, HAPPY, BDAY"}
        onChange={(e) => setTextDraft(e.target.value)}
        onBlur={() => commitFreeText(textDraft)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            commitFreeText(textDraft);
          }
        }}
      />
      {description && <span className="field-hint">{description}</span>}
    </div>
  );
}

interface ColorFieldInputProps {
  label: string;
  value: RgbColor;
  onChange: (next: RgbColor) => void;
}

function ColorFieldInput({ label, value, onChange }: ColorFieldInputProps) {
  const hex = rgbToHex(value);
  return (
    <div className="field-block">
      <span className="field-label">{label}</span>
      <div className="color-picker-row">
        <input
          type="color"
          className="color-swatch-input"
          aria-label={label}
          value={hex}
          onChange={(e) => {
            const parsed = hexToRgb(e.target.value);
            if (parsed) onChange(parsed);
          }}
        />
        <code className="color-hex-code">{hex.toUpperCase()}</code>
        <span className="field-hint">
          rgb({value.r}, {value.g}, {value.b})
        </span>
      </div>
    </div>
  );
}

export interface SettingsConfiguratorPanelProps {
  ctx: StudioWorkspaceContext;
  showClockPushButtons?: boolean;
}

export function SettingsConfiguratorPanel({
  ctx,
  showClockPushButtons = true,
}: SettingsConfiguratorPanelProps) {
  const runtime = useStudioRuntime();
  const conn = useOptionalClockConnection();
  const [showRawJson, setShowRawJson] = useState(false);
  const [statusNote, setStatusNote] = useState<string | null>(null);

  const schema = runtime.schema;
  const values = runtime.settings;

  const availableCustomWords = useMemo(() => {
    if (schema?.customWords && schema.customWords.length > 0) {
      return schema.customWords;
    }
    return ctx.confirmedDesign.layout.customWords;
  }, [schema?.customWords, ctx.confirmedDesign.layout.customWords]);

  const groupedFields = useMemo(() => {
    if (!schema) return [];
    const groups: Array<{ title: string; fields: SchemaFieldDescriptor[] }> = [];
    const byTitle = new Map<string, SchemaFieldDescriptor[]>();
    for (const f of schema.fields) {
      const gTitle = f.group ?? "General Settings";
      let bucket = byTitle.get(gTitle);
      if (!bucket) {
        bucket = [];
        byTitle.set(gTitle, bucket);
        groups.push({ title: gTitle, fields: bucket });
      }
      bucket.push(f);
    }
    return groups;
  }, [schema]);

  const updateTopLevelField = (
    key: string,
    nextVal: unknown,
    immediate = false,
  ) => {
    runtime.queueSettingsPatch({ [key]: nextVal }, immediate);
    setStatusNote("Live settings synced to Luau VM");
  };

  const renderPrimitiveField = (
    field: SchemaFieldDescriptor,
    rawVal: unknown,
    onChangeValue: (val: unknown, immediate?: boolean) => void,
  ) => {
    switch (field.type) {
      case "color":
        return (
          <ColorFieldInput
            key={field.key}
            label={field.label}
            value={normalizeColorValue(rawVal ?? field.default)}
            onChange={(rgb) => onChangeValue(rgb, false)}
          />
        );

      case "enum": {
        const opts = field.options ?? [];
        const current = typeof rawVal === "string" ? rawVal : String(field.default ?? opts[0] ?? "");
        return (
          <label key={field.key} className="field-block">
            <span className="field-label">{field.label}</span>
            <select
              value={current}
              onChange={(e) => onChangeValue(e.target.value, true)}
            >
              {opts.map((opt) => (
                <option key={opt} value={opt}>
                  {field.optionLabels &&
                  Object.prototype.hasOwnProperty.call(field.optionLabels, opt) &&
                  typeof field.optionLabels[opt] === "string"
                    ? field.optionLabels[opt]
                    : opt}
                </option>
              ))}
            </select>
            {field.description && <span className="field-hint">{field.description}</span>}
          </label>
        );
      }

      case "number": {
        const min = field.min ?? 0;
        const max = field.max ?? 100;
        const step = field.step ?? 1;
        const num =
          typeof rawVal === "number" && Number.isFinite(rawVal)
            ? rawVal
            : typeof field.default === "number"
              ? field.default
              : min;
        return (
          <label key={field.key} className="field-block">
            <span className="field-label">
              {field.label}: <strong>{num}</strong>
            </span>
            <input
              type="range"
              min={min}
              max={max}
              step={step}
              value={num}
              onChange={(e) => onChangeValue(Number(e.target.value), false)}
            />
            {field.description && <span className="field-hint">{field.description}</span>}
          </label>
        );
      }

      case "boolean": {
        const checked =
          typeof rawVal === "boolean" ? rawVal : Boolean(field.default);
        return (
          <div key={field.key} className="field-block checkbox-center">
            <span className="field-label">{field.label}</span>
            <label className="inline-checkbox">
              <input
                type="checkbox"
                checked={checked}
                onChange={(e) => onChangeValue(e.target.checked, true)}
              />
              <span>{field.toggleLabel ?? field.label}</span>
            </label>
          </div>
        );
      }

      case "string": {
        const str = typeof rawVal === "string" ? rawVal : String(field.default ?? "");
        return (
          <label key={field.key} className="field-block">
            <span className="field-label">{field.label}</span>
            <input
              type="text"
              value={str}
              maxLength={field.maxLength}
              placeholder={field.placeholder}
              onChange={(e) => onChangeValue(e.target.value, false)}
            />
          </label>
        );
      }

      case "string_list": {
        const arr = Array.isArray(rawVal)
          ? rawVal.map((x) => String(x).toUpperCase())
          : [];
        return (
          <div key={field.key} className="field-block field-span-full">
            <span className="field-label">{field.label}</span>
            <StringListFieldEditor
              value={arr}
              availableCustomWords={availableCustomWords}
              placeholder={field.placeholder}
              description={field.description}
              onChange={(nextWords) => onChangeValue(nextWords, true)}
            />
          </div>
        );
      }

      default:
        return null;
    }
  };

  const renderTableListField = (field: SchemaFieldDescriptor) => {
    const rawList = values?.[field.key];
    const items: Array<Record<string, unknown>> = Array.isArray(rawList)
      ? (rawList as Array<Record<string, unknown>>)
      : [];
    const itemFields = field.itemFields ?? [];

    const handleAddEntry = () => {
      const nextEntry = buildDefaultTableItem(itemFields, availableCustomWords);
      // Default new birthday to current simulator calendar month/day for instant gratification!
      if ("month" in nextEntry && "day" in nextEntry) {
        nextEntry.month = runtime.simDateTime.month;
        nextEntry.day = runtime.simDateTime.day;
      }
      updateTopLevelField(field.key, [...items, nextEntry], true);
    };

    const handleRemoveEntry = (idx: number) => {
      const nextList = items.filter((_, i) => i !== idx);
      updateTopLevelField(field.key, nextList, true);
    };

    const handleUpdateEntryField = (
      idx: number,
      subKey: string,
      subVal: unknown,
      immediate = false,
    ) => {
      const nextList = items.map((entry, i) =>
        i === idx ? { ...entry, [subKey]: subVal } : entry,
      );
      updateTopLevelField(field.key, nextList, immediate);
    };

    return (
      <div key={field.key} className="table-list-section">
        <div className="subpanel-header">
          <div>
            <strong>{field.label}</strong>
            {field.description && (
              <div className="field-hint">{field.description}</div>
            )}
          </div>
          <button
            type="button"
            className="btn-primary btn-compact"
            onClick={handleAddEntry}
          >
            + Add {field.itemLabel ?? "Special Date"}
          </button>
        </div>

        {items.length === 0 ? (
          <p className="muted-note">
            No {field.label.toLowerCase()} configured yet. Click{" "}
            <strong>+ Add {field.itemLabel ?? "Special Date"}</strong> to light up{" "}
            {availableCustomWords.length > 0 ? (
              <code>{availableCustomWords.join(", ")}</code>
            ) : (
              "custom face words"
            )}{" "}
            with rainbow, two-color snake, pulse, or solid effects!
          </p>
        ) : (
          <div className="birthday-cards-stack">
            {items.map((entry, idx) => {
              const entryMonth =
                typeof entry.month === "number" ? entry.month : null;
              const entryDay = typeof entry.day === "number" ? entry.day : null;
              const entryLabel =
                typeof entry.label === "string" && entry.label.trim().length > 0
                  ? entry.label
                  : `${field.itemLabel ?? "Item"} #${idx + 1}`;
              const isActiveOnClock =
                entryMonth === runtime.simDateTime.month &&
                entryDay === runtime.simDateTime.day;

              return (
                <div
                  key={idx}
                  className={`birthday-card ${isActiveOnClock ? "birthday-card-active" : ""}`}
                >
                  <div className="birthday-card-header">
                    <div>
                      <strong>
                        🎂 {entryLabel}
                        {entryMonth !== null && entryDay !== null
                          ? ` (${entryMonth}/${entryDay})`
                          : ""}
                      </strong>
                      {isActiveOnClock && (
                        <span className="preset-tag">Active on 3D Clock</span>
                      )}
                    </div>
                    <div className="inline-btn-group">
                      {entryMonth !== null && entryDay !== null && (
                        <button
                          type="button"
                          className="btn-secondary btn-compact"
                          onClick={() =>
                            runtime.setCalendarDate(
                              runtime.simDateTime.year,
                              entryMonth,
                              entryDay,
                            )
                          }
                        >
                          Preview Date on 3D Clock
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn-ghost"
                        onClick={() => handleRemoveEntry(idx)}
                      >
                        Remove
                      </button>
                    </div>
                  </div>

                  <div className="form-grid-3">
                    {itemFields.map((subField) =>
                      renderPrimitiveField(
                        subField,
                        entry[subField.key],
                        (val, imm) =>
                          handleUpdateEntryField(idx, subField.key, val, imm),
                      ),
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  };

  return (
    <section className="studio-card" data-slot="settings-configurator">
      <div className="card-header">
        <div>
          <span className="step-badge">Clock Program Settings</span>
          <h2>{schema?.title ?? "Colors, Brightness & Birthdays"}</h2>
        </div>
        <div className="header-actions">
          <span className="metric-chip">
            Schema v{schema?.version ?? 1} • {availableCustomWords.length} Custom Word
            {availableCustomWords.length === 1 ? "" : "s"}
          </span>
          {showClockPushButtons && conn && (
            <>
              <button
                type="button"
                className="btn-primary btn-compact"
                disabled={
                  !conn.serialSupported ||
                  Boolean(conn.busyMessage) ||
                  !schema ||
                  !values ||
                  !runtime.vmReady
                }
                onClick={async () => {
                  await conn.pushSettingsOverUsb();
                }}
              >
                ⚡ Push Settings (USB-C)
              </button>
              <button
                type="button"
                className="btn-secondary btn-compact"
                disabled={
                  Boolean(conn.busyMessage) ||
                  !schema ||
                  !values ||
                  !runtime.vmReady
                }
                onClick={async () => {
                  await conn.pushSettingsOverLan();
                }}
              >
                🌐 Push Settings (Wi-Fi LAN)
              </button>
            </>
          )}
        </div>
      </div>

      {showClockPushButtons && conn && (
        <>
          {conn.connError && (
            <div className="alert-banner alert-error">{conn.connError}</div>
          )}
          {conn.connSuccess && (
            <div className="alert-banner alert-ok">{conn.connSuccess}</div>
          )}
          {conn.busyMessage && (
            <div className="alert-banner alert-info">{conn.busyMessage}</div>
          )}
        </>
      )}

      {!schema || !values ? (
        <p className="muted-note">Loading schema descriptors from Luau VM...</p>
      ) : (
        <>
          {groupedFields.map((grp) => {
            const tableFields = grp.fields.filter((f) => f.type === "table_list");
            const regularFields = grp.fields.filter((f) => f.type !== "table_list");
            return (
              <div key={grp.title} className="subpanel">
                <div className="subpanel-header">
                  <strong>{grp.title}</strong>
                </div>
                {regularFields.length > 0 && (
                  <div className="form-grid-3">
                    {regularFields.map((f) =>
                      renderPrimitiveField(f, values[f.key], (val, imm) =>
                        updateTopLevelField(f.key, val, imm),
                      ),
                    )}
                  </div>
                )}
                {tableFields.map((tf) => renderTableListField(tf))}
              </div>
            );
          })}

          <div className="builder-actions-row">
            <button
              type="button"
              className="btn-secondary btn-compact"
              onClick={async () => {
                const latestJson = await runtime.flushLatestSettingsJson();
                downloadTextAsFile(
                  latestJson,
                  "settings_data.json",
                  "application/json;charset=utf-8",
                );
              }}
            >
              Download settings_data.json
            </button>
            <button
              type="button"
              className="btn-ghost"
              onClick={() => {
                void runtime.resetSettingsToDefaults().then((res) => {
                  if (res) setStatusNote("Reset settings to schema defaults");
                });
              }}
            >
              Reset to Defaults
            </button>
            <button
              type="button"
              className="btn-ghost"
              onClick={() => setShowRawJson((v) => !v)}
            >
              {showRawJson ? "Hide settings_data.json" : "Inspect settings_data.json"}
            </button>
            {statusNote && <span className="field-hint">{statusNote}</span>}
          </div>

          {showRawJson && (
            <div className="code-inspector">
              <pre className="code-pre">{runtime.settingsJson}</pre>
            </div>
          )}
        </>
      )}
    </section>
  );
}

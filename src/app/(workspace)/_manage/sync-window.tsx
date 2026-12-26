import { useId, useState } from "react";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "./native-select";
import { validSyncDays, syncDaysError } from "./sync-days";

const presets = [7, 30, 90];

export function SyncWindow({
  initialDays, disabled, onChange, label = "Meta sync history",
}: {
  initialDays: number;
  disabled: boolean;
  onChange?: (days: number) => void;
  label?: string;
}) {
  const id = useId();
  const [custom, setCustom] = useState(!presets.includes(initialDays));
  const [value, setValue] = useState(String(initialDays));
  const days = Number(value);
  const valid = validSyncDays(days);
  function update(raw: string) {
    setValue(raw);
    onChange?.(Number(raw));
  }
  return (
    <fieldset disabled={disabled} className="min-w-0">
      <legend className="mb-2 text-sm font-semibold">{label}</legend>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <NativeSelect
          className="h-9 rounded-md border border-input bg-background text-sm"
          aria-label={label}
          value={custom ? "custom" : value}
          onChange={(event) => {
            const next = event.target.value;
            setCustom(next === "custom");
            if (next !== "custom") update(next);
          }}
        >
          {presets.map((n) => <option key={n} value={n}>Last {n} days</option>)}
          <option value="custom">Custom</option>
        </NativeSelect>
        {custom && (
          <label className="flex min-w-0 items-center gap-2 text-sm">
            <Input
              className="w-24"
              type="number"
              inputMode="numeric"
              required min={1} max={365} step={1}
              value={value}
              onChange={(event) => update(event.target.value)}
              aria-invalid={!valid}
              aria-describedby={id}
            />
            days
          </label>
        )}
        <input type="hidden" name="meta_sync_days" value={value} />
      </div>
      <p id={id} className="mt-2 text-xs leading-relaxed text-muted-foreground">
        {custom && !valid && <span role="alert" className="block text-destructive">{syncDaysError}</span>}
        Smart sync fills in missing days and refreshes recent results as conversions come in.
      </p>
    </fieldset>
  );
}

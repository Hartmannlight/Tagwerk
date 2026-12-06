// Small inspector controls. Every edit runs through the store; a focused field is one undo step (begin on focus,
// end on blur), so typing "12.5" does not create four steps.
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { useDesigner } from "./store.ts";

const cls =
  "w-full min-w-0 rounded border border-zinc-300 bg-white px-1.5 py-1 text-xs dark:border-zinc-700 dark:bg-zinc-900";

/** The label of the enclosing Row: controls use it as their accessible name (a wrapping <label> would also read the
 *  options of a select or the value of an input into the name). */
const RowLabel = createContext<string | undefined>(undefined);
function useRowLabel(own?: string) {
  const ctx = useContext(RowLabel);
  return own ?? ctx;
}

export function Row({ label, children, title }: { label: string; children: ReactNode; title?: string }) {
  return (
    <RowLabel.Provider value={label}>
    <label className="grid grid-cols-[6.5rem_minmax(0,1fr)] items-center gap-2 text-xs in-[.pair]:grid-cols-1 in-[.pair]:gap-0.5" title={title}>
      <span className="truncate text-zinc-500">{label}</span>
      <span className="flex min-w-0 items-center gap-1">{children}</span>
    </label>
    </RowLabel.Provider>
  );
}

export function Section({ title, children, open = true }: { title: string; children: ReactNode; open?: boolean }) {
  return (
    <details open={open} className="border-b border-zinc-200 px-3 py-2 dark:border-zinc-800">
      <summary className="cursor-pointer select-none py-1 text-xs font-semibold uppercase tracking-wide text-zinc-500">{title}</summary>
      <div className="space-y-1.5 pt-1">{children}</div>
    </details>
  );
}

const gesture = {
  onFocus: () => useDesigner.getState().begin(),
  onBlur: () => useDesigner.getState().end(),
};

/** Number input in mm (or a bare number). Empty → undefined. */
export function Num({
  value,
  onChange,
  step = 0.1,
  min,
  max,
  placeholder,
  suffix,
  ariaLabel,
}: {
  value: number | undefined;
  onChange(v: number | undefined): void;
  step?: number;
  min?: number;
  max?: number;
  placeholder?: string;
  suffix?: string;
  ariaLabel?: string;
}) {
  const name = useRowLabel(ariaLabel);
  const [text, setText] = useState(value === undefined ? "" : String(value));
  useEffect(() => {
    // follow outside changes (undo, drag) unless the text already means the same number
    if (Number(text.replace(",", ".")) !== value) setText(value === undefined ? "" : String(Math.round(value * 1000) / 1000));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);
  return (
    <>
      <input
        className={cls}
        inputMode="decimal"
        value={text}
        placeholder={placeholder}
        aria-label={name}
        {...gesture}
        onChange={(e) => {
          setText(e.target.value);
          const s = e.target.value.trim().replace(",", ".");
          if (s === "") return onChange(undefined);
          const n = Number(s);
          if (!Number.isFinite(n)) return;
          onChange(min !== undefined && n < min ? min : max !== undefined && n > max ? max : n);
        }}
        onKeyDown={(e) => {
          if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
          e.preventDefault();
          const n = (value ?? 0) + (e.key === "ArrowUp" ? 1 : -1) * step * (e.shiftKey ? 10 : 1);
          onChange(Math.round(n * 1000) / 1000);
        }}
      />
      {suffix && <span className="text-zinc-400">{suffix}</span>}
    </>
  );
}

/** Length = mm or "n%". */
export function Len({ value, onChange, ariaLabel }: { value: number | string | undefined; onChange(v: number | `${number}%` | undefined): void; ariaLabel?: string }) {
  const name = useRowLabel(ariaLabel);
  const [text, setText] = useState(value === undefined ? "" : String(value));
  useEffect(() => {
    if (text !== String(value ?? "")) setText(value === undefined ? "" : typeof value === "number" ? String(Math.round(value * 1000) / 1000) : value);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);
  return (
    <input
      className={cls}
      value={text}
      aria-label={name}
      {...gesture}
      onChange={(e) => {
        setText(e.target.value);
        const s = e.target.value.trim().replace(",", ".");
        if (s === "") return onChange(undefined);
        if (/^-?\d+(\.\d+)?%$/.test(s)) return onChange(s as `${number}%`);
        const n = Number(s);
        if (Number.isFinite(n)) onChange(n);
      }}
    />
  );
}

export function Txt({
  value,
  onChange,
  multiline,
  placeholder,
  ariaLabel,
  onKeyDown,
  inputRef,
}: {
  value: string;
  onChange(v: string): void;
  multiline?: boolean;
  placeholder?: string;
  ariaLabel?: string;
  onKeyDown?: (e: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => void;
  inputRef?: React.Ref<HTMLTextAreaElement & HTMLInputElement>;
}) {
  const name = useRowLabel(ariaLabel);
  return multiline ? (
    <textarea ref={inputRef} className={`${cls} font-mono`} rows={3} value={value} placeholder={placeholder} aria-label={name} onKeyDown={onKeyDown} {...gesture} onChange={(e) => onChange(e.target.value)} />
  ) : (
    <input ref={inputRef} className={cls} value={value} placeholder={placeholder} aria-label={name} onKeyDown={onKeyDown} {...gesture} onChange={(e) => onChange(e.target.value)} />
  );
}

export function Sel<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
}: {
  value: T | undefined;
  options: (T | [T, string])[];
  onChange(v: T): void;
  ariaLabel?: string;
}) {
  const name = useRowLabel(ariaLabel);
  return (
    <select className={cls} value={value ?? ""} aria-label={name} onChange={(e) => onChange(e.target.value as T)}>
      {value === undefined && <option value="">–</option>}
      {options.map((o) => {
        const [v, l] = Array.isArray(o) ? o : [o, o];
        return (
          <option key={v} value={v}>
            {l}
          </option>
        );
      })}
    </select>
  );
}

export function Check({ checked, onChange, label }: { checked: boolean; onChange(v: boolean): void; label: string }) {
  return (
    <label className="flex items-center gap-1.5 text-xs">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      {label}
    </label>
  );
}

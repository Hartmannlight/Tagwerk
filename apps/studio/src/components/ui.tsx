import * as Dialog from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import type { ButtonHTMLAttributes, InputHTMLAttributes, ReactNode, SelectHTMLAttributes } from "react";
import { useTranslation } from "react-i18next";
import { ApiError } from "../lib/api.ts";
import { useToasts } from "../lib/toast.ts";

const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(" ");

export function Button({
  variant = "default",
  className,
  ...p
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "default" | "primary" | "ghost" | "danger" }) {
  return (
    <button
      type="button"
      {...p}
      className={cx(
        "inline-flex items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium transition disabled:cursor-not-allowed disabled:opacity-50",
        variant === "primary" && "bg-blue-600 text-white hover:bg-blue-700",
        variant === "default" &&
          "border border-zinc-300 bg-white hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:bg-zinc-800",
        variant === "ghost" && "hover:bg-zinc-200/70 dark:hover:bg-zinc-800",
        variant === "danger" &&
          "border border-red-300 text-red-700 hover:bg-red-50 dark:border-red-800 dark:text-red-300 dark:hover:bg-red-950",
        className,
      )}
    />
  );
}

export function Toggle({
  pressed,
  onPressedChange,
  label,
  children,
}: {
  pressed: boolean;
  onPressedChange(v: boolean): void;
  label: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      aria-label={label}
      title={label}
      onClick={() => onPressedChange(!pressed)}
      className={cx(
        "inline-flex h-8 min-w-8 items-center justify-center rounded-md px-2 text-sm",
        pressed
          ? "bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900"
          : "hover:bg-zinc-200 dark:hover:bg-zinc-800",
      )}
    >
      {children}
    </button>
  );
}

export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="block space-y-1">
      <span className="text-sm font-medium">{label}</span>
      {children}
      {hint && <span className="block text-xs text-zinc-500">{hint}</span>}
    </label>
  );
}

const inputCls =
  "w-full rounded-md border border-zinc-300 bg-white px-2.5 py-1.5 text-sm dark:border-zinc-700 dark:bg-zinc-900";
export const Input = (p: InputHTMLAttributes<HTMLInputElement>) => (
  <input {...p} className={cx(inputCls, p.className)} />
);
export const Select = (p: SelectHTMLAttributes<HTMLSelectElement>) => (
  <select {...p} className={cx(inputCls, p.className)} />
);

export function Modal({
  open,
  onOpenChange,
  title,
  children,
}: {
  open: boolean;
  onOpenChange(v: boolean): void;
  title: string;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-black/40" />
        <Dialog.Content className="fixed top-1/2 left-1/2 z-50 w-[min(28rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 rounded-lg bg-white p-5 shadow-xl dark:bg-zinc-900">
          <div className="mb-3 flex items-center justify-between">
            <Dialog.Title className="text-base font-semibold">{title}</Dialog.Title>
            <Dialog.Close
              aria-label={t("common.close")}
              className="rounded p-1 hover:bg-zinc-100 dark:hover:bg-zinc-800"
            >
              <X size={16} />
            </Dialog.Close>
          </div>
          <Dialog.Description className="sr-only">{title}</Dialog.Description>
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function ErrorText({ error }: { error: unknown }) {
  if (!error) return null;
  const msg =
    error instanceof ApiError
      ? error.detail || error.code
      : error instanceof Error
        ? error.message
        : String(error);
  return (
    <p role="alert" className="text-sm text-red-600 dark:text-red-400">
      {msg}
    </p>
  );
}

const STATE_COLORS: Record<string, string> = {
  completed: "bg-green-100 text-green-800 dark:bg-green-950 dark:text-green-300",
  ready: "bg-green-100 text-green-800 dark:bg-green-950 dark:text-green-300",
  printing: "bg-blue-100 text-blue-800 dark:bg-blue-950 dark:text-blue-300",
  dispatched: "bg-blue-100 text-blue-800 dark:bg-blue-950 dark:text-blue-300",
  rendering: "bg-blue-100 text-blue-800 dark:bg-blue-950 dark:text-blue-300",
  queued: "bg-zinc-200 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300",
  held: "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300",
  unknown: "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300",
  paused: "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300",
  attention: "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300",
  failed: "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300",
  error: "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300",
  offline: "bg-zinc-200 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400",
  canceled: "bg-zinc-200 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400",
};

export function Badge({ state, children }: { state: string; children: ReactNode }) {
  return (
    <span
      className={cx(
        "inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium",
        STATE_COLORS[state] ?? STATE_COLORS.queued,
      )}
    >
      {children}
    </span>
  );
}

export function Toaster() {
  const { toasts, dismiss } = useToasts();
  const tone = {
    info: "border-zinc-300",
    ok: "border-green-500",
    warn: "border-amber-500",
    error: "border-red-500",
  } as const;
  return (
    <div
      aria-live="polite"
      className="pointer-events-none fixed right-3 bottom-16 z-50 flex w-80 max-w-[calc(100vw-1.5rem)] flex-col gap-2 md:bottom-3"
    >
      {toasts.map((t) => (
        <div
          key={t.id}
          role="status"
          className={cx(
            "pointer-events-auto rounded-md border-l-4 bg-white p-3 text-sm shadow-lg dark:bg-zinc-900",
            tone[t.tone],
          )}
        >
          <div className="flex items-start justify-between gap-2">
            <div>
              <div className="font-medium">{t.title}</div>
              {t.body && <div className="text-zinc-600 dark:text-zinc-400">{t.body}</div>}
            </div>
            <button
              type="button"
              aria-label="close"
              onClick={() => dismiss(t.id)}
              className="text-zinc-400 hover:text-zinc-700"
            >
              <X size={14} />
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}

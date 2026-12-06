import { create } from "zustand";

export interface Toast {
  id: number;
  title: string;
  body?: string;
  tone: "info" | "ok" | "warn" | "error";
  jobId?: string;
}

interface ToastStore {
  toasts: Toast[];
  push(t: Omit<Toast, "id">): number;
  update(id: number, t: Partial<Toast>): void;
  dismiss(id: number): void;
}

let next = 1;
export const useToasts = create<ToastStore>((set) => ({
  toasts: [],
  push: (t) => {
    const id = next++;
    set((s) => ({ toasts: [...s.toasts.slice(-4), { ...t, id }] }));
    setTimeout(() => set((s) => ({ toasts: s.toasts.filter((x) => x.id !== id) })), 8000);
    return id;
  },
  update: (id, t) => set((s) => ({ toasts: s.toasts.map((x) => (x.id === id ? { ...x, ...t } : x)) })),
  dismiss: (id) => set((s) => ({ toasts: s.toasts.filter((x) => x.id !== id) })),
}));

export const toast = (t: Omit<Toast, "id">) => useToasts.getState().push(t);

// Designer state (spec 10.4 "Zustand, Undo, Autosave"): zustand store, unlimited undo/redo within the session.
// History keeps document snapshots (structural copies) instead of Immer patches (D-155); a continuous gesture
// (drag, resize, typing in one inspector field) is one step: `begin()` … `apply()`* … `end()`.
import { create } from "zustand";
import type { LabelDocument } from "@tagwerk/label-format";

export type Tool = "select" | "text" | "qr" | "barcode" | "image" | "rect" | "ellipse" | "line" | "frame";

export interface DesignerState {
  doc: LabelDocument;
  pageIdx: number;
  selection: string[];
  past: LabelDocument[];
  future: LabelDocument[];
  /** snapshot at the start of the running gesture */
  gesture: LabelDocument | null;
  /** changes since load/save */
  revision: number;
  savedRevision: number;
  tool: Tool;
  editingText: string | null;
  load(doc: LabelDocument): void;
  /** Applies a mutation to a copy of the document. Outside a gesture each call is one undo step. */
  apply(fn: (doc: LabelDocument) => void): void;
  begin(): void;
  end(): void;
  undo(): void;
  redo(): void;
  select(ids: string[]): void;
  setTool(t: Tool): void;
  setPage(i: number): void;
  setEditingText(id: string | null): void;
  markSaved(): void;
}

export const useDesigner = create<DesignerState>((set, get) => ({
  doc: null as unknown as LabelDocument,
  pageIdx: 0,
  selection: [],
  past: [],
  future: [],
  gesture: null,
  revision: 0,
  savedRevision: 0,
  tool: "select",
  editingText: null,
  load(doc) {
    set({ doc, pageIdx: 0, selection: [], past: [], future: [], gesture: null, revision: 0, savedRevision: 0, editingText: null });
  },
  apply(fn) {
    const s = get();
    const next = structuredClone(s.doc);
    fn(next);
    if (s.gesture) set({ doc: next, revision: s.revision + 1 });
    else set({ doc: next, past: [...s.past, s.doc], future: [], revision: s.revision + 1 });
  },
  begin() {
    const s = get();
    if (!s.gesture) set({ gesture: s.doc });
  },
  end() {
    const s = get();
    if (!s.gesture) return;
    if (s.gesture === s.doc) set({ gesture: null });
    else set({ gesture: null, past: [...s.past, s.gesture], future: [] });
  },
  undo() {
    const s = get();
    if (s.gesture) s.end();
    const { past, doc, future, revision } = get();
    const prev = past.at(-1);
    if (!prev) return;
    set({ doc: prev, past: past.slice(0, -1), future: [doc, ...future], revision: revision + 1, editingText: null });
    get().select(get().selection);
  },
  redo() {
    const { past, doc, future, revision } = get();
    const next = future[0];
    if (!next) return;
    set({ doc: next, past: [...past, doc], future: future.slice(1), revision: revision + 1, editingText: null });
    get().select(get().selection);
  },
  select(ids) {
    // drop ids that no longer exist (after undo)
    const json = JSON.stringify(get().doc);
    set({ selection: ids.filter((id) => json.includes(`"id":${JSON.stringify(id)}`)) });
  },
  setTool(tool) {
    set({ tool });
  },
  setPage(pageIdx) {
    set({ pageIdx, selection: [] });
  },
  setEditingText(editingText) {
    set({ editingText });
  },
  markSaved() {
    set({ savedRevision: get().revision });
  },
}));

// Event outbox (spec 5.2 `events`) + in-process fan-out to SSE subscribers (spec 6.4).
import { EventEmitter } from "node:events";
import { and, gt, inArray, lt } from "drizzle-orm";
import { schema, type Db } from "../../db/index.ts";
import { newId, nowIso } from "../../lib/ids.ts";

export interface HubEvent {
  seq: number;
  id: string;
  type: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

export class EventBus {
  private db: Db;
  private emitter = new EventEmitter();
  constructor(db: Db) {
    this.db = db;
    this.emitter.setMaxListeners(1000);
  }
  emit(type: string, payload: Record<string, unknown>): HubEvent {
    const ev = { id: newId("evt"), type, payload, createdAt: nowIso() };
    const row = this.db.insert(schema.events).values(ev).returning({ seq: schema.events.seq }).get();
    const full = { ...ev, seq: row.seq };
    this.emitter.emit("event", full);
    return full;
  }
  subscribe(fn: (e: HubEvent) => void): () => void {
    this.emitter.on("event", fn);
    return () => this.emitter.off("event", fn);
  }
  since(seq: number, types?: string[]): HubEvent[] {
    const where = types?.length
      ? and(gt(schema.events.seq, seq), inArray(schema.events.type, types))
      : gt(schema.events.seq, seq);
    return this.db
      .select()
      .from(schema.events)
      .where(where)
      .orderBy(schema.events.seq)
      .limit(1000)
      .all() as HubEvent[];
  }
  prune(olderThanIso: string) {
    this.db.delete(schema.events).where(lt(schema.events.createdAt, olderThanIso)).run();
  }
}

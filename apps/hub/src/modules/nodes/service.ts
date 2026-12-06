// Nodes: pairing tokens, credentials, local sidecar identity (spec 7.2, 12.3).
import { and, eq, gt, isNull } from "drizzle-orm";
import { schema, type Db } from "../../db/index.ts";
import { AppError, notFound } from "../../lib/errors.ts";
import { newNodeCredential, newPairingToken, sha256 } from "../../lib/crypto.ts";
import { newId, nowIso } from "../../lib/ids.ts";

export type NodeRow = typeof schema.nodes.$inferSelect;
export const LOCAL_NODE_ID = "nod_local";

export class NodeService {
  private db: Db;
  constructor(db: Db) {
    this.db = db;
  }

  list(): NodeRow[] {
    return this.db.select().from(schema.nodes).all();
  }
  get(id: string): NodeRow | undefined {
    return this.db.select().from(schema.nodes).where(eq(schema.nodes.id, id)).get();
  }

  /** The local sidecar authenticates with a per-process token (spec 2.4); its hash is refreshed at every hub start. */
  ensureLocalNode(token: string) {
    const existing = this.get(LOCAL_NODE_ID);
    if (existing)
      this.db
        .update(schema.nodes)
        .set({ credentialHash: sha256(token), disabledAt: null })
        .where(eq(schema.nodes.id, LOCAL_NODE_ID))
        .run();
    else
      this.db
        .insert(schema.nodes)
        .values({
          id: LOCAL_NODE_ID,
          name: "Lokal",
          kind: "local",
          credentialHash: sha256(token),
          createdAt: nowIso(),
        })
        .run();
  }

  authenticate(credential: string): NodeRow | null {
    if (!credential.startsWith("twn_")) return null;
    const n = this.db
      .select()
      .from(schema.nodes)
      .where(eq(schema.nodes.credentialHash, sha256(credential)))
      .get();
    if (!n || n.disabledAt) return null;
    return n;
  }

  /** `fingerprint` only for self-signed hub certificates (spec 7.2). */
  createPairingToken(createdBy: string, publicUrl: string, fingerprint?: string) {
    const token = newPairingToken();
    const expiresAt = new Date(Date.now() + 15 * 60_000).toISOString();
    this.db
      .insert(schema.nodePairingTokens)
      .values({ id: newId("npt"), tokenHash: sha256(token), createdBy, createdAt: nowIso(), expiresAt })
      .run();
    return {
      token,
      expiresAt,
      command: `sudo tagwerk-node pair --hub ${publicUrl} --token ${token}${fingerprint ? ` --fingerprint ${fingerprint}` : ""}`,
      fingerprint: fingerprint ?? null,
    };
  }

  pair(input: { pairingToken: string; name: string; platform?: string; version?: string }, ip?: string) {
    const row = this.db
      .select()
      .from(schema.nodePairingTokens)
      .where(
        and(
          eq(schema.nodePairingTokens.tokenHash, sha256(input.pairingToken)),
          isNull(schema.nodePairingTokens.usedAt),
          gt(schema.nodePairingTokens.expiresAt, nowIso()),
        ),
      )
      .get();
    if (!row) throw new AppError(401, "invalid_pairing_token", "Pairing-Token ungültig oder abgelaufen");
    const credential = newNodeCredential();
    const nodeId = newId("nod");
    this.db.transaction((tx) => {
      tx.insert(schema.nodes)
        .values({
          id: nodeId,
          name: input.name.slice(0, 100),
          kind: "remote",
          credentialHash: sha256(credential),
          platform: input.platform ?? null,
          version: input.version ?? null,
          lastIp: ip ?? null,
          createdAt: nowIso(),
        })
        .run();
      tx.update(schema.nodePairingTokens)
        .set({ usedAt: nowIso(), nodeId })
        .where(eq(schema.nodePairingTokens.id, row.id))
        .run();
    });
    return { nodeId, credential };
  }

  seen(id: string, info: { platform?: string; version?: string; protocol?: number; ip?: string }) {
    this.db
      .update(schema.nodes)
      .set({
        lastSeenAt: nowIso(),
        ...(info.platform ? { platform: info.platform } : {}),
        ...(info.version ? { version: info.version } : {}),
        ...(info.protocol ? { protocol: info.protocol } : {}),
        ...(info.ip ? { lastIp: info.ip } : {}),
      })
      .where(eq(schema.nodes.id, id))
      .run();
  }

  patch(id: string, p: { name?: string; disabled?: boolean }) {
    if (!this.get(id)) throw notFound("Node");
    this.db
      .update(schema.nodes)
      .set({
        ...(p.name ? { name: p.name } : {}),
        ...(p.disabled !== undefined ? { disabledAt: p.disabled ? nowIso() : null } : {}),
      })
      .where(eq(schema.nodes.id, id))
      .run();
    return this.get(id)!;
  }

  remove(id: string) {
    if (id === LOCAL_NODE_ID)
      throw new AppError(400, "validation_failed", "Der lokale Node kann nicht gelöscht werden");
    this.db.delete(schema.nodes).where(eq(schema.nodes.id, id)).run();
  }
}

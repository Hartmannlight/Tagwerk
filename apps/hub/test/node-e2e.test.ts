// Hub ↔ real Rust node (sidecar mode, driver `virtual`). Runs only when TAGWERK_NODE_BIN points to a tagwerk-node binary
// (Linux container: `docker build --target test -f deploy/Dockerfile .`).
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { schema } from "../src/db/index.ts";
import { decodeMonoPng } from "@tagwerk/render/node";
import { jobState, startTestHub, waitFor, type TestHub } from "./helpers/harness.ts";
import { ZplSimulator } from "./helpers/zpl-sim.ts";

const BIN = process.env.TAGWERK_NODE_BIN;
const run = BIN && existsSync(BIN) ? describe : describe.skip;

run("hub ↔ tagwerk-node (sidecar, virtual driver)", () => {
  let t: TestHub;
  let printerId: string;
  const ledger = (jobId: string) =>
    t.hub.db.select().from(schema.ledger).where(eq(schema.ledger.jobId, jobId)).all();

  async function settings(values: Record<string, unknown>) {
    const r = await t.admin.put(`/printers/${printerId}/settings`, { values, persist: false });
    expect(r.status).toBe(202);
    await waitFor(
      async () => (await t.admin.get(`/printers/${printerId}/settings`)).data.values,
      (v: Record<string, unknown>) => Object.entries(values).every(([k, x]) => v[k] === x),
    );
  }

  beforeAll(async () => {
    t = await startTestHub({ localNode: true, localNodeBin: BIN, unknownTimeoutSec: 5 });
    t.hub.startBackground(Number(new URL(t.base).port));
    const p = await waitFor(
      async () => (await t.admin.get("/printers")).data.items,
      (items: any[]) => items.some((x) => x.driver === "virtual" && x.online && x.status.state === "ready"),
      20_000,
    );
    printerId = p.find((x: any) => x.driver === "virtual").id;
    await settings({ latencyMsPerLabel: 30 });
  }, 60_000);

  afterAll(async () => {
    await t?.close();
  });

  it("M1 the sidecar node registers the test printer with its settings schema", async () => {
    const p = (await t.admin.get(`/printers/${printerId}`)).data;
    expect(p.nodeId).toBe("nod_local");
    expect(p.capabilities.dpi).toBe(203);
    expect(Object.keys(p.settingsSchema.properties)).toEqual(
      expect.arrayContaining(["behavior", "latencyMsPerLabel"]),
    );
    const nodes = (await t.admin.get("/nodes")).data.items;
    expect(nodes.find((n: any) => n.id === "nod_local").online).toBe(true);
  });

  it("M1 text print → completed with device confirmation; ledger; node stored the page", async () => {
    const r = await t.admin.post("/print", {
      template: "qf-text",
      data: { text: "Ende zu Ende" },
      copies: 2,
    });
    expect(r.status).toBe(201);
    const j = await jobState(t.admin, r.data.id, ["completed"], 15_000);
    expect(j.labelsDone).toBe(2);
    expect(ledger(j.id).map((x) => x.confirmation)).toEqual(["device", "device"]);
    const dir = join(t.hub.config.dataDir, "node", "virtual", "test");
    expect(readdirSync(dir).filter((f) => f.endsWith(".png")).length).toBeGreaterThanOrEqual(2);
  });

  it("JOB-06 fail_before_start → failed → retry with behaviour ok → completed", async () => {
    await settings({ behavior: "fail_before_start" });
    const r = await t.admin.post("/print", { template: "qf-text", data: { text: "x" } });
    const f = await jobState(t.admin, r.data.id, ["failed", "completed", "unknown"], 15_000);
    expect(f.state).toBe("failed");
    await settings({ behavior: "ok" });
    await t.admin.post(`/jobs/${f.id}/retry`);
    await jobState(t.admin, f.id, ["completed"], 15_000);
  });

  it("JOB-05 fail_midway_unknown → unknown (no automatic retry)", async () => {
    await settings({ behavior: "fail_midway_unknown" });
    const r = await t.admin.post("/print", { template: "qf-text", data: { text: "x" }, copies: 4 });
    const u = await jobState(t.admin, r.data.id, ["unknown", "failed", "completed"], 15_000);
    expect(u.state).toBe("unknown");
    expect(ledger(u.id).filter((x) => x.outcome === "unknown")).toHaveLength(2);
    await settings({ behavior: "ok" });
  });

  it("JOB-06 reject_offline → job waits in ready, prints once the printer is back", async () => {
    await settings({ behavior: "reject_offline" });
    const r = await t.admin.post("/print", { template: "qf-text", data: { text: "x" } });
    await waitFor(
      async () => (await t.admin.get(`/printers/${printerId}`)).data.status.state,
      (s) => s === "offline",
      10_000,
    );
    expect((await t.admin.get(`/jobs/${r.data.id}`)).data.state).toMatch(/ready|dispatched/);
    await settings({ behavior: "ok" });
    await jobState(t.admin, r.data.id, ["completed"], 15_000);
  });

  it("JOB-05 disconnect_midway → node finishes offline and reports after reconnect → completed", async () => {
    await settings({ behavior: "disconnect_midway", latencyMsPerLabel: 200 });
    const r = await t.admin.post("/print", { template: "qf-text", data: { text: "x" }, copies: 4 });
    const j = await jobState(t.admin, r.data.id, ["completed", "unknown", "failed"], 20_000);
    expect(j.state).toBe("completed");
    expect(ledger(j.id)).toHaveLength(4);
    await settings({ behavior: "ok", latencyMsPerLabel: 30 });
  });

  it("JOB-05 node restart during print → unknown (inflight marker)", async () => {
    await settings({ behavior: "slow", latencyMsPerLabel: 300 });
    const r = await t.admin.post("/print", { template: "qf-text", data: { text: "x" }, copies: 3 });
    await jobState(t.admin, r.data.id, ["printing"], 15_000);
    t.hub.sidecar!.kill("SIGKILL");
    const j = await jobState(t.admin, r.data.id, ["unknown", "completed"], 20_000);
    expect(j.state).toBe("unknown");
    expect(j.errorCode).toMatch(/node_restart|node_lost/);
    // the restarted node comes back with default settings and prints again
    await waitFor(
      async () => (await t.admin.get(`/printers/${printerId}`)).data,
      (p: any) => p.online && p.status.state === "ready",
      20_000,
    );
  }, 60_000);

  describe("zebra-zpl over TCP against the ZPL simulator (M2)", () => {
    const sim = new ZplSimulator();
    let zebraId: string;

    beforeAll(async () => {
      const port = await sim.start();
      const r = await t.admin.post("/printers", {
        nodeId: "nod_local",
        driver: "zebra-zpl",
        connection: { kind: "tcp", host: "127.0.0.1", port },
        name: "Zebra (Simulator)",
      });
      expect(r.status).toBe(201);
      zebraId = r.data.id;
      await waitFor(
        async () => (await t.admin.get(`/printers/${zebraId}`)).data,
        (p: any) =>
          p.online &&
          p.status.state === "ready" &&
          Object.keys(p.settingsSchema.properties ?? {}).includes("darkness"),
        20_000,
      );
    }, 40_000);

    afterAll(async () => {
      await sim.stop();
    });

    it("PRN-01 manual network printer: identified via ~HI/^HH, schema and actions from the driver", async () => {
      const p = (await t.admin.get(`/printers/${zebraId}`)).data;
      expect(p.driver).toBe("zebra-zpl");
      expect(p.capabilities).toMatchObject({ dpi: 203, printWidthDots: 832, statusQuery: true });
      expect(p.actions.map((a: any) => a.id)).toEqual(
        expect.arrayContaining(["test_pattern", "feed", "calibrate", "cancel_all"]),
      );
      expect(p.settingsSchema.properties.graphicEncoding["x-scope"]).toBe("job");
    });

    it("M2 TCP test server: decoded Z64 graphic is bit-identical to the artifact, copies as ^PQ", async () => {
      sim.formats.length = 0;
      const r = await t.admin.post("/print", {
        template: "qf-text",
        data: { text: "Zebra 1:1" },
        printer: zebraId,
        copies: 3,
      });
      const j = await jobState(t.admin, r.data.id, ["completed", "failed", "unknown"], 20_000);
      expect(j.state).toBe("completed");
      expect(j.labelsDone).toBe(3);
      expect(ledger(j.id).map((x) => x.confirmation)).toEqual(["transport", "transport", "transport"]);
      await waitFor(
        async () => sim.formats.length,
        (n) => n === 1,
        5_000,
      );
      const f = sim.formats[0]!;
      expect(f.copies).toBe(3);
      expect(f.graphic!.encoding).toBe("z64");
      const row = t.hub.jobs.get(j.id)!;
      const art = decodeMonoPng(t.hub.jobs.labelPng(row, 0));
      expect(f.pw).toBe(art.widthDots);
      expect(f.ll).toBe(art.heightDots);
      expect(f.graphic!.bytesPerRow).toBe(art.stride);
      expect(Buffer.compare(f.graphic!.data, Buffer.from(art.data))).toBe(0);
    });

    it("M2 paper out is shown as a condition and the job waits until the printer is ready again", async () => {
      sim.formats.length = 0;
      sim.paperOut = true;
      try {
        const r = await t.admin.post("/print", {
          template: "qf-text",
          data: { text: "warte" },
          printer: zebraId,
        });
        const p = await waitFor(
          async () => (await t.admin.get(`/printers/${zebraId}`)).data,
          (x: any) => x.status.conditions.some((c: any) => c.code === "paper_out"),
          20_000,
        );
        expect(p.status.state).toBe("attention");
        // rendering may still be running on a slow machine; the job must then wait, not print
        await jobState(t.admin, r.data.id, ["ready", "dispatched"], 20_000);
        expect(sim.formats).toHaveLength(0);
        sim.paperOut = false;
        await jobState(t.admin, r.data.id, ["completed"], 30_000);
        expect(sim.formats).toHaveLength(1);
      } finally {
        sim.paperOut = false; // never leave the simulator without paper for the next test
      }
    }, 60_000);

    it("8.4 job-scoped setting graphicEncoding=hex is stored by the hub and used for the next job", async () => {
      const put = await t.admin.put(`/printers/${zebraId}/settings`, { values: { graphicEncoding: "hex" } });
      expect(put.status).toBe(200);
      sim.formats.length = 0;
      const r = await t.admin.post("/print", {
        template: "qf-text",
        data: { text: "hex" },
        printer: zebraId,
      });
      await jobState(t.admin, r.data.id, ["completed"], 20_000);
      await waitFor(
        async () => sim.formats.length,
        (n) => n === 1,
        5_000,
      );
      expect(sim.formats[0]!.graphic!.encoding).toBe("hex");
      const art = decodeMonoPng(t.hub.jobs.labelPng(t.hub.jobs.get(r.data.id)!, 0));
      expect(Buffer.compare(sim.formats[0]!.graphic!.data, Buffer.from(art.data))).toBe(0);
    });

    it("8.5 actions are sent to the device", async () => {
      sim.commands.length = 0;
      const r = await t.admin.post(`/printers/${zebraId}/actions/calibrate`, {});
      expect(r.status).toBeLessThan(300);
      await waitFor(
        async () => sim.commands,
        (c: string[]) => c.includes("~JC"),
        5_000,
      );
    });
  });
});

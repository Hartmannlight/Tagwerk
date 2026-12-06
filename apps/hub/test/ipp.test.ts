// IPP Everywhere server (spec 9): attributes from the loaded roll, Print-Job → hub job, holds, access modes.
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  A,
  decodeMessage,
  encodeMessage,
  first,
  group,
  Op,
  Status,
  Tag,
  type IppAttribute,
  type IppMessage,
} from "../src/modules/ipp/codec.ts";
import { isPrivateAddress } from "../src/modules/ipp/server.ts";
import { makePdf } from "./helpers/pdf.ts";
import type { FakeNode } from "./helpers/fake-node.ts";
import { jobState, startTestHub, waitFor, type TestHub } from "./helpers/harness.ts";

const hasPoppler = (() => {
  try {
    execFileSync("pdftoppm", ["-v"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();
const IPPTOOL_TESTS = "/usr/share/cups/ipptool";
const hasIpptool = existsSync(join(IPPTOOL_TESTS, "ipp-everywhere.test"));

let t: TestHub;
let node: FakeNode;
let printerId: string;
let ippPort: number;
let slug: string;
let reqId = 1;

async function ipp(
  op: number,
  attrs: IppAttribute[] = [],
  opts: { job?: IppAttribute[]; data?: Buffer; path?: string; auth?: string; version?: [number, number] } = {},
) {
  const m: IppMessage = {
    version: { major: opts.version?.[0] ?? 2, minor: opts.version?.[1] ?? 0 },
    code: op,
    requestId: reqId++,
    groups: [
      {
        tag: Tag.operation,
        attributes: [
          A.str(Tag.charset, "attributes-charset", "utf-8"),
          A.str(Tag.naturalLanguage, "attributes-natural-language", "de"),
          A.uri("printer-uri", `ipp://127.0.0.1:${ippPort}/ipp/print/${slug}`),
          A.name("requesting-user-name", "anna"),
          ...attrs,
        ],
      },
      ...(opts.job ? [{ tag: Tag.job, attributes: opts.job }] : []),
    ],
  };
  const body = Buffer.concat([encodeMessage(m), opts.data ?? Buffer.alloc(0)]);
  const res = await fetch(`http://127.0.0.1:${ippPort}${opts.path ?? `/ipp/print/${slug}`}`, {
    method: "POST",
    headers: { "content-type": "application/ipp", ...(opts.auth ? { authorization: opts.auth } : {}) },
    body,
  });
  if (res.status !== 200) return { http: res.status, msg: null as unknown as IppMessage };
  return { http: 200, msg: decodeMessage(Buffer.from(await res.arrayBuffer())).message };
}
const printerAttr = (m: IppMessage, name: string) => group(m, Tag.printer)?.attributes.find((a) => a.name === name);
const jobAttr = (m: IppMessage, name: string) => first(group(m, Tag.job), name);

async function hubJobOf(ippJobId: number) {
  const { schema } = await import("../src/db/index.ts");
  const { and, eq } = await import("drizzle-orm");
  return waitFor(
    () =>
      t.hub.db
        .select()
        .from(schema.ippJobs)
        .where(and(eq(schema.ippJobs.printerId, printerId), eq(schema.ippJobs.ippJobId, ippJobId)))
        .get(),
    (r) => !!r,
  ).then((r) => r!.jobId);
}

beforeAll(async () => {
  t = await startTestHub();
  ippPort = await t.hub.startIpp(0, "127.0.0.1", { mdns: false });
  node = t.node();
  await node.connect();
  printerId = await node.attachedPrinter();
  node.sendStatus("ready");
  const r = await t.admin.patch(`/printers/${printerId}`, { ippEnabled: true, ippSlug: "virtuell" });
  expect(r.status).toBe(200);
  slug = r.data.ipp.slug;
});
afterAll(async () => {
  await t?.close();
});

describe("IPP printer attributes (spec 9.3/9.4)", () => {
  it("IPP-01 the shared printer answers Get-Printer-Attributes; the Studio shows its queue URI", async () => {
    const p = (await t.admin.get(`/printers/${printerId}`)).data;
    expect(p.ipp).toMatchObject({ enabled: true, slug: "virtuell", access: "lan" });
    expect(p.ipp.uri).toMatch(/^ipp:\/\/.+:\d+\/ipp\/print\/virtuell$/);
    const { msg } = await ipp(Op.getPrinterAttributes);
    expect(msg.code).toBe(Status.ok);
    expect(printerAttr(msg, "printer-uri-supported")!.values[0]!.value).toBe(`ipp://127.0.0.1:${ippPort}/ipp/print/virtuell`);
    expect(printerAttr(msg, "document-format-supported")!.values.map((v) => v.value)).toEqual(
      expect.arrayContaining(["application/pdf", "image/pwg-raster", "image/urf", "image/jpeg", "image/png"]),
    );
    expect(printerAttr(msg, "color-supported")!.values[0]!.value).toBe(false);
    expect(printerAttr(msg, "urf-supported")!.values.map((v) => v.value)).toContain("RS203");
    expect(printerAttr(msg, "printer-uuid")!.values[0]!.value).toMatch(/^urn:uuid:[0-9a-f-]{36}$/);
    // media-col-database only on explicit request
    expect(printerAttr(msg, "media-col-database")).toBeUndefined();
  });

  it("IPP-02 media-default/-ready is the loaded roll; a roll change updates it without reinstalling", async () => {
    const { msg } = await ipp(Op.getPrinterAttributes, [
      A.kw("requested-attributes", ["media-default", "media-ready", "media-supported", "media-col-default"]),
    ]);
    const def = printerAttr(msg, "media-default")!.values[0]!.value as string;
    expect(def).toMatch(/^om_.+_50x\d+mm$/);
    expect(printerAttr(msg, "media-ready")!.values[0]!.value).toBe(def);
    // D-151: only the loaded roll is offered, so print dialogs cannot preselect another size
    expect(printerAttr(msg, "media-supported")!.values.map((v) => v.value)).toEqual([def]);
    expect(printerAttr(msg, "printer-uri-supported")).toBeUndefined();
    // new roll 62 × 29
    const prof = await t.admin.post("/media-profiles", {
      name: "Etikett 62x29",
      widthMm: 62,
      lengthMm: 29,
      gapMm: 3,
      sensing: "gap",
      material: "direct_thermal",
    });
    expect(prof.status).toBe(201);
    const before = (await t.admin.get(`/printers/${printerId}`)).data.loadedRoll;
    expect((await t.admin.put(`/printers/${printerId}/roll`, { newRoll: { profileId: prof.data.id, label: "62", quantity: 100 } })).status).toBe(200);
    const after = await ipp(Op.getPrinterAttributes, [A.kw("requested-attributes", ["media-default", "media-col-default"])]);
    expect(printerAttr(after.msg, "media-default")!.values[0]!.value).toBe("om_etikett-62x29_62x29mm");
    const col = printerAttr(after.msg, "media-col-default")!.values[0]!.value as IppAttribute[];
    const size = col.find((a) => a.name === "media-size")!.values[0]!.value as IppAttribute[];
    expect(size.map((a) => [a.name, a.values[0]!.value])).toEqual([
      ["x-dimension", 6200],
      ["y-dimension", 2900],
    ]);
    // back to the original roll profile for the following tests
    await t.admin.put(`/printers/${printerId}/roll`, { newRoll: { profileId: before.profile.id, label: "zurück", quantity: 500 } });
  });

  it("IPP-01 requested-attributes media-col-database lists the loaded roll", async () => {
    const { msg } = await ipp(Op.getPrinterAttributes, [A.kw("requested-attributes", ["media-col-database"])]);
    const db = printerAttr(msg, "media-col-database")!;
    expect(db.values.length).toBeGreaterThanOrEqual(1);
  });

  it("IPP-01 unknown operations, unsupported versions and bad requests are rejected", async () => {
    expect((await ipp(0x0030)).msg.code).toBe(Status.serverErrorOperationNotSupported);
    expect((await ipp(Op.getPrinterAttributes, [], { version: [3, 0] })).msg.code).toBe(Status.serverErrorVersionNotSupported);
    expect((await ipp(Op.getPrinterAttributes, [], { version: [1, 1] })).msg.version).toEqual({ major: 1, minor: 1 });
    expect((await ipp(Op.getPrinterAttributes, [], { path: "/ipp/print/gibtsnicht" })).http).toBe(404);
  });
});

describe.runIf(hasPoppler)("IPP printing (spec 9.5)", () => {
  it("IPP-03 IPP-04 Print-Job with a PDF becomes a normal hub job (source ipp, user, ledger)", async () => {
    const r = await ipp(Op.printJob, [A.name("job-name", "Etikett.pdf"), A.mime("document-format", "application/pdf")], {
      data: makePdf(1),
      job: [A.int("copies", 2)],
    });
    expect(r.msg.code).toBe(Status.ok);
    const ippJobId = jobAttr(r.msg, "job-id") as number;
    expect(ippJobId).toBeGreaterThan(0);
    expect(jobAttr(r.msg, "job-uri")).toBe(`ipp://127.0.0.1:${ippPort}/ipp/print/virtuell/${ippJobId}`);
    const id = await hubJobOf(ippJobId);
    const j = await jobState(t.admin, id, ["completed"]);
    expect(j).toMatchObject({ source: "ipp", title: "Etikett.pdf", labelCount: 2, labelsDone: 2 });
    expect(j.labels[0]).toBeDefined();
    const ga = await ipp(Op.getJobAttributes, [A.int("job-id", ippJobId)]);
    expect(jobAttr(ga.msg, "job-state")).toBe(9);
    expect(jobAttr(ga.msg, "job-originating-user-name")).toBe("anna");
    expect(jobAttr(ga.msg, "job-impressions-completed")).toBe(2);
  });

  it("IPP-04 a 40-page PDF is held with label_limit", async () => {
    const r = await ipp(Op.printJob, [A.mime("document-format", "application/octet-stream")], { data: makePdf(40) });
    const ippJobId = jobAttr(r.msg, "job-id") as number;
    const id = await hubJobOf(ippJobId);
    const j = await jobState(t.admin, id, ["held"], 20_000);
    expect(j.holdReason).toBe("label_limit");
    expect(j.holdDetails).toMatchObject({ labelCount: 40 });
    const ga = await ipp(Op.getJobAttributes, [A.int("job-id", ippJobId)]);
    expect(jobAttr(ga.msg, "job-state")).toBe(4);
    expect(jobAttr(ga.msg, "job-state-reasons")).toBe("job-hold-until-specified");
    // Cancel-Job by its owner
    expect((await ipp(Op.cancelJob, [A.int("job-id", ippJobId)])).msg.code).toBe(Status.ok);
    expect((await t.admin.get(`/jobs/${id}`)).data.state).toBe("canceled");
  });

  it("IPP-02 a page of another size is fitted onto the loaded label (queue default fit)", async () => {
    const r = await ipp(Op.printJob, [], { data: makePdf(1, 210, 297) });
    const id = await hubJobOf(jobAttr(r.msg, "job-id") as number);
    const j = await jobState(t.admin, id, ["completed"]);
    expect(j.labelCount).toBe(1);
  });

  it("IPP-03 Create-Job + Send-Document (gzip); a second document is refused", async () => {
    const c = await ipp(Op.createJob, [A.name("job-name", "zwei Schritte")]);
    expect(c.msg.code).toBe(Status.ok);
    const ippJobId = jobAttr(c.msg, "job-id") as number;
    const pend = await ipp(Op.getJobAttributes, [A.int("job-id", ippJobId)]);
    expect(jobAttr(pend.msg, "job-state-reasons")).toBe("job-incoming");
    const notLast = await ipp(Op.sendDocument, [A.int("job-id", ippJobId), { name: "last-document", values: [{ tag: Tag.boolean, value: false }] }], {
      data: makePdf(1),
    });
    expect(notLast.msg.code).toBe(Status.serverErrorMultipleDocumentJobsNotSupported);
    const s = await ipp(
      Op.sendDocument,
      [A.int("job-id", ippJobId), A.bool("last-document", true), A.kw("compression", "gzip"), A.mime("document-format", "application/pdf")],
      { data: gzipSync(makePdf(1)) },
    );
    expect(s.msg.code).toBe(Status.ok);
    const id = await hubJobOf(ippJobId);
    await jobState(t.admin, id, ["completed"]);
    const again = await ipp(Op.sendDocument, [A.int("job-id", ippJobId), A.bool("last-document", true)], { data: makePdf(1) });
    expect(again.msg.code).toBe(Status.serverErrorMultipleDocumentJobsNotSupported);
  });

  it("IPP-04 Get-Jobs lists completed and my jobs", async () => {
    const r = await ipp(Op.getJobs, [A.kw("which-jobs", "completed"), A.bool("my-jobs", true), A.kw("requested-attributes", ["job-id", "job-state"])]);
    const jobs = r.msg.groups.filter((g) => g.tag === Tag.job);
    expect(jobs.length).toBeGreaterThanOrEqual(2);
    expect(jobs[0]!.attributes.map((a) => a.name)).toEqual(["job-id", "job-state"]);
  });

  it("IPP-03 unsupported document formats and broken documents fail cleanly", async () => {
    const r = await ipp(Op.printJob, [A.mime("document-format", "application/postscript")], { data: Buffer.from("%!PS") });
    expect(r.msg.code).toBe(Status.clientErrorDocumentFormatNotSupported);
    const junk = await ipp(Op.printJob, [], { data: Buffer.from("das ist kein Dokument") });
    const id = await hubJobOf(jobAttr(junk.msg, "job-id") as number);
    const j = await jobState(t.admin, id, ["failed"]);
    expect(j.errorCode).toBe("document_format_not_supported");
  });

  // ipptool must run asynchronously: the hub serves from this process
  it.runIf(hasIpptool).each(["ipp-1.1.test", "ipp-2.0.test", "ipp-everywhere.test"])("IPP-01 ipptool: CUPS %s passes", async (file) => {
    const dir = mkdtempSync(join(tmpdir(), "ipptool-"));
    const pdf = join(dir, "label.pdf");
    writeFileSync(pdf, makePdf(1));
    const r = await promisify(execFile)("ipptool", ["-t", "-T", "15", "-f", pdf, `ipp://127.0.0.1:${ippPort}/ipp/print/${slug}`, join(IPPTOOL_TESTS, file)], {
      encoding: "utf8",
      timeout: 170_000,
    }).catch((e: { stdout?: string }) => ({ stdout: String(e.stdout ?? e) }));
    const failures = r.stdout.split("\n").filter((l) => /\[FAIL\]|EXPECTED|GOT:|status-code =/.test(l));
    expect(failures.join("\n")).toBe("");
    expect(r.stdout).toMatch(/\[PASS\]/);
  }, 180_000);
});

describe("IPP access (spec 9.6)", () => {
  it("IPP-01 lan admits private addresses only", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.0.206", "169.254.1.1", "::1", "fd00::1", "fe80::1", "::ffff:192.168.1.5"])
      expect(isPrivateAddress(ip), ip).toBe(true);
    for (const ip of ["8.8.8.8", "172.32.0.1", "2001:db8::1", "::ffff:1.2.3.4"]) expect(isPrivateAddress(ip), ip).toBe(false);
  });

  it("IPP-01 basic requires a Tagwerk user (role ≥ operator)", async () => {
    await t.admin.patch(`/printers/${printerId}`, { ippAccess: "basic" });
    expect((await ipp(Op.getPrinterAttributes)).http).toBe(401);
    expect((await ipp(Op.getPrinterAttributes, [], { auth: `Basic ${Buffer.from("admin:falsch").toString("base64")}` })).http).toBe(401);
    const { ADMIN } = await import("./helpers/harness.ts");
    const auth = `Basic ${Buffer.from(`${ADMIN.username}:${ADMIN.password}`).toString("base64")}`;
    const ok = await ipp(Op.getPrinterAttributes, [], { auth });
    expect(ok.msg.code).toBe(Status.ok);
    expect(printerAttr(ok.msg, "uri-authentication-supported")!.values[0]!.value).toBe("basic");
    await t.admin.patch(`/printers/${printerId}`, { ippAccess: "lan" });
  });

  it("IPP-01 a printer that is not shared is not reachable; disabled printers do not accept jobs", async () => {
    await t.admin.patch(`/printers/${printerId}`, { enabled: false });
    const r = await ipp(Op.printJob, [], { data: makePdf(1) });
    expect(r.msg.code).toBe(Status.serverErrorNotAcceptingJobs);
    await t.admin.patch(`/printers/${printerId}`, { enabled: true, ippEnabled: false });
    expect((await ipp(Op.getPrinterAttributes)).http).toBe(404);
    await t.admin.patch(`/printers/${printerId}`, { ippEnabled: true });
  });
});

describe("IPP discovery (spec 9.7)", () => {
  it("IPP-01 each shared printer is announced as _ipp._tcp with subtype _universal and the spec TXT keys", async () => {
    const { IppAnnouncer } = await import("../src/modules/ipp/mdns.ts");
    const published: { name: string; type: string; port: number; txt?: Record<string, string>; subtypes?: string[] }[] = [];
    let stopped = 0;
    const fake = {
      publish: (c: (typeof published)[number]) => (published.push(c), { stop: () => void stopped++ }),
      destroy: () => {},
    };
    const a = new IppAnnouncer(t.hub, t.hub.ipp!, fake as never);
    expect(a.published).toEqual([printerId]);
    expect(published).toHaveLength(1);
    const s = published[0]!;
    expect(s).toMatchObject({ name: "Testdrucker (Tagwerk)", type: "ipp", port: ippPort, subtypes: ["universal"] });
    expect(s.txt).toMatchObject({
      txtvers: "1",
      qtotal: "1",
      rp: "ipp/print/virtuell",
      pdl: "application/pdf,image/pwg-raster,image/urf,image/jpeg,image/png",
      URF: "V1.4,CP1,W8,RS203",
      Color: "F",
      Duplex: "F",
      kind: "label",
    });
    expect(s.txt!.UUID).toMatch(/^[0-9a-f-]{36}$/);
    // unchanged printer → no re-announcement; a roll change → withdrawn and announced again
    a.sync();
    expect(published).toHaveLength(1);
    const before = (await t.admin.get(`/printers/${printerId}`)).data.loadedRoll;
    await t.admin.put(`/printers/${printerId}/roll`, { newRoll: { profileId: before.profile.id, label: "neu", quantity: 10 } });
    const prof = await t.admin.post("/media-profiles", { name: "Kurz 50x20", widthMm: 50, lengthMm: 20, gapMm: 2, sensing: "gap", material: "direct_thermal" });
    await t.admin.put(`/printers/${printerId}/roll`, { newRoll: { profileId: prof.data.id, label: "kurz", quantity: 10 } });
    a.sync();
    expect(stopped).toBe(1);
    expect(published).toHaveLength(2);
    expect(published[1]!.txt!["x-media"]).toBe("om_kurz-50x20_50x20mm");
    // unsharing withdraws the service
    await t.admin.patch(`/printers/${printerId}`, { ippEnabled: false });
    a.sync();
    expect(a.published).toEqual([]);
    a.close();
    await t.admin.patch(`/printers/${printerId}`, { ippEnabled: true });
    await t.admin.put(`/printers/${printerId}/roll`, { newRoll: { profileId: before.profile.id, label: "zurück", quantity: 500 } });
  });
});

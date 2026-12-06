// IPP message encoding (spec 9.1, RFC 8010).
import { describe, expect, it } from "vitest";
import {
  A,
  decodeMessage,
  encodeMessage,
  first,
  group,
  IppIncomplete,
  Op,
  Tag,
  type IppMessage,
} from "../src/modules/ipp/codec.ts";

// Get-Printer-Attributes request written byte by byte (RFC 8010 §3.1.4 layout: tag, name-length, name, value-length, value)
const f = (tag: number, name: string, value: string) =>
  Buffer.concat([Buffer.from([tag, 0, name.length]), Buffer.from(name), Buffer.from([0, value.length]), Buffer.from(value)]);
const GET_PRINTER_ATTRS = Buffer.concat([
  Buffer.from([0x02, 0x00, 0x00, 0x0b, 0x00, 0x00, 0x00, 0x01, 0x01]),
  f(0x47, "attributes-charset", "utf-8"),
  f(0x48, "attributes-natural-language", "de"),
  f(0x45, "printer-uri", "ipp://h:8631/ipp/print/zebra1"),
  f(0x44, "requested-attributes", "all"),
  f(0x44, "", "media-col-database"),
  Buffer.from([0x03]),
]);

describe("IPP codec", () => {
  it("IPP-01 decodes a Get-Printer-Attributes request incl. additional values", () => {
    const { message, offset } = decodeMessage(GET_PRINTER_ATTRS);
    expect(offset).toBe(GET_PRINTER_ATTRS.length);
    expect(message.version).toEqual({ major: 2, minor: 0 });
    expect(message.code).toBe(Op.getPrinterAttributes);
    expect(message.requestId).toBe(1);
    const op = group(message, Tag.operation);
    expect(first(op, "printer-uri")).toBe("ipp://h:8631/ipp/print/zebra1");
    expect(op!.attributes.find((a) => a.name === "requested-attributes")!.values.map((v) => v.value)).toEqual([
      "all",
      "media-col-database",
    ]);
  });

  it("IPP-01 reports an incomplete header so the server can read more", () => {
    expect(() => decodeMessage(GET_PRINTER_ATTRS.subarray(0, 30))).toThrow(IppIncomplete);
  });

  it("IPP-01 round-trips every value type incl. nested collections and document data offset", () => {
    const m: IppMessage = {
      version: { major: 1, minor: 1 },
      code: 0,
      requestId: 42,
      groups: [
        {
          tag: Tag.operation,
          attributes: [A.str(Tag.charset, "attributes-charset", "utf-8"), A.text("status-message", "äöü ok")],
        },
        {
          tag: Tag.printer,
          attributes: [
            A.int("copies-default", 1),
            A.enum("operations-supported", [2, 4, 11]),
            A.bool("color-supported", false),
            A.res("printer-resolution-default", { x: 203, y: 203, units: 3 }),
            A.range("copies-supported", 1, 999),
            A.date("printer-current-time", new Date("2026-12-06T10:20:30.400Z")),
            A.col("media-col-default", [
              A.col("media-size", [A.int("x-dimension", 5000), A.int("y-dimension", 3000)]),
              A.kw("media-source", "main"),
            ]),
            A.col("media-col-database", [[A.kw("media-type", "labels")], [A.kw("media-type", "continuous")]]),
            { name: "printer-name", values: [{ tag: Tag.nameWithLanguage, value: "Zebra", lang: "de" }] },
            A.noValue("printer-location"),
          ],
        },
      ],
    };
    const doc = Buffer.from("%PDF-1.7 …");
    const bytes = Buffer.concat([encodeMessage(m), doc]);
    const { message, offset } = decodeMessage(bytes);
    expect(bytes.subarray(offset).toString()).toBe(doc.toString());
    expect(message).toEqual(m);
  });
});

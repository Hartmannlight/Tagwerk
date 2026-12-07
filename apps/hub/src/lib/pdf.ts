// Minimal PDF writer for `POST /render?format=pdf` (spec 6.3): one page per label in real size, each page a 1-bit
// image (Flate). No fonts, no text – the labels are already rendered bitmaps.
import { deflateSync } from "node:zlib";

export interface PdfLabel {
  widthDots: number;
  heightDots: number;
  dpi: number;
  /** packed rows, MSB first, 1 = black (MonoBitmap.data, spec 4.2) */
  data: Uint8Array;
}

export function labelsToPdf(labels: PdfLabel[], meta: { title?: string } = {}): Buffer {
  const parts: Buffer[] = [];
  const offsets: number[] = [];
  let size = 0;
  const push = (b: Buffer | string) => {
    const buf = typeof b === "string" ? Buffer.from(b, "latin1") : b;
    parts.push(buf);
    size += buf.length;
  };
  // object numbers: 1 catalog, 2 pages, 3 info, then per label: page, content, image
  const obj = (n: number, body: Buffer | string, stream?: Buffer) => {
    offsets[n] = size;
    push(`${n} 0 obj\n`);
    push(body);
    if (stream) {
      push("\nstream\n");
      push(stream);
      push("\nendstream");
    }
    push("\nendobj\n");
  };
  const pdfString = (s: string) => `(${s.replace(/[\\()]/g, (c) => `\\${c}`).replace(/[^\x20-\x7e]/g, "?")})`;

  push("%PDF-1.4\n%\xe2\xe3\xcf\xd3\n");
  const kids = labels.map((_, i) => `${4 + i * 3} 0 R`).join(" ");
  obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
  obj(2, `<< /Type /Pages /Kids [${kids}] /Count ${labels.length} >>`);
  obj(3, `<< /Producer (Tagwerk) ${meta.title ? `/Title ${pdfString(meta.title)}` : ""} >>`);
  labels.forEach((l, i) => {
    const page = 4 + i * 3;
    const w = (l.widthDots / l.dpi) * 72;
    const h = (l.heightDots / l.dpi) * 72;
    const content = Buffer.from(`q ${w.toFixed(3)} 0 0 ${h.toFixed(3)} 0 0 cm /Im0 Do Q`, "latin1");
    const img = deflateSync(l.data);
    obj(page, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w.toFixed(3)} ${h.toFixed(3)}] /Resources << /XObject << /Im0 ${page + 2} 0 R >> >> /Contents ${page + 1} 0 R >>`);
    obj(page + 1, `<< /Length ${content.length} >>`, content);
    obj(
      page + 2,
      `<< /Type /XObject /Subtype /Image /Width ${l.widthDots} /Height ${l.heightDots} /ColorSpace /DeviceGray /BitsPerComponent 1 /Decode [1 0] /Interpolate false /Filter /FlateDecode /Length ${img.length} >>`,
      img,
    );
  });
  const count = 4 + labels.length * 3;
  const xref = size;
  push(`xref\n0 ${count}\n0000000000 65535 f \n`);
  for (let n = 1; n < count; n++) push(`${String(offsets[n]).padStart(10, "0")} 00000 n \n`);
  push(`trailer\n<< /Size ${count} /Root 1 0 R /Info 3 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return Buffer.concat(parts);
}

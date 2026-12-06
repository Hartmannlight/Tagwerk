// Minimal PDF writer for tests: N pages of widthMm × heightMm, each with a black frame and a filled square.
export function makePdf(pages: number, widthMm = 50, heightMm = 30): Buffer {
  const w = (widthMm * 72) / 25.4;
  const h = (heightMm * 72) / 25.4;
  const objs: string[] = [];
  const kids: string[] = [];
  const content = `2 w 4 4 ${(w - 8).toFixed(2)} ${(h - 8).toFixed(2)} re S 10 10 20 20 re f`;
  objs[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objs[3] = `<< /Length ${content.length} >>\nstream\n${content}\nendstream`;
  for (let i = 0; i < pages; i++) {
    const id = 4 + i;
    kids.push(`${id} 0 R`);
    objs[id] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w.toFixed(2)} ${h.toFixed(2)}] /Contents 3 0 R /Resources << >> >>`;
  }
  objs[2] = `<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${pages} >>`;
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (let i = 1; i < objs.length; i++) {
    offsets[i] = Buffer.byteLength(out);
    out += `${i} 0 obj\n${objs[i]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objs.length}\n0000000000 65535 f \n`;
  for (let i = 1; i < objs.length; i++) out += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

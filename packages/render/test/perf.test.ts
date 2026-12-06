// Performance budget (spec 13.3): render 50×25 mm @ 300 dpi with a warm engine – 25 ms (+50 % tolerance).
import { describe, expect, it } from "vitest";
import { EXAMPLE_INVENTORY, getQuickFormat, sampleData } from "@tagwerk/label-format";
import { createNodeEngine } from "../src/node.ts";
import { previewContext } from "../src/context.ts";

describe("render budget", () => {
  it("QP-02 renders 50×25 @ 300 dpi within budget (p95, warm)", async () => {
    const { engine } = await createNodeEngine();
    for (const doc of [EXAMPLE_INVENTORY, getQuickFormat("qf-text")!.document]) {
      const ctx = previewContext(doc, { dpi: 300 });
      const data = sampleData(doc);
      await engine.preload(engine.requirements(doc, data, ctx));
      for (let i = 0; i < 5; i++) engine.renderMono(doc, { ...data, text: `warm ${i}` }, ctx);
      const times: number[] = [];
      for (let i = 0; i < 30; i++) {
        const t0 = performance.now();
        engine.renderMono(doc, { ...data, text: `Text ${i}`, name: `Name ${i}` }, ctx);
        times.push(performance.now() - t0);
      }
      times.sort((a, b) => a - b);
      const p95 = times[Math.floor(times.length * 0.95)]!;
      console.log(`${doc.meta?.name}: p95 ${p95.toFixed(1)} ms`);
      expect(p95).toBeLessThan(25 * 1.5);
    }
  });
});

import test from "node:test";
import assert from "node:assert/strict";
import PDFDocument from "pdfkit";

test("pinned PDFKit produces the text and multipage stream required by audit export", async () => {
  const doc = new PDFDocument({ margin: 40, size: "A4" });
  const chunks = [];
  const done = new Promise((resolve,reject) => {
    doc.on("data", chunk => chunks.push(Buffer.from(chunk)));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });
  doc.fontSize(18).text("HOCKER — Jurix Compliance Export", { align: "center" });
  doc.moveDown();
  doc.fontSize(10).text("Fixture de auditoría: ñ, acentos y texto.");
  doc.addPage();
  doc.fontSize(13).text("Audit logs", { underline: true });
  doc.text(JSON.stringify({ fixture: true }));
  doc.end();
  const pdf = await done;
  assert.ok(pdf.subarray(0,5).equals(Buffer.from("%PDF-")));
  assert.match(pdf.toString("latin1"), /\/Count\s+2\b/);
  assert.match(pdf.toString("latin1"), /%%EOF\s*$/);
});

import { readFileSync } from "fs";
import { join } from "path";
import { decodePDFRawStream, PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFPage, PDFRawStream } from "pdf-lib";
import { EasyPdf } from "../src/index";

function pageOperators(page: PDFPage): string[] {
  const contents = page.node.lookup(PDFName.of("Contents"), PDFArray);
  return contents
    .asArray()
    .map((reference) => {
      const stream = page.doc.context.lookup(reference);
      if (!(stream instanceof PDFRawStream)) throw new Error("Expected a saved page content stream");
      return Buffer.from(decodePDFRawStream(stream).decode()).toString("latin1");
    })
    .join("\n")
    .split("\n");
}

function paintedOpacity(page: PDFPage) {
  const resources = page.node.Resources()?.lookupMaybe(PDFName.of("ExtGState"), PDFDict);
  const stack: { stroke: number; fill: number }[] = [];
  const paints: { operator: string; stroke?: number; fill?: number }[] = [];
  let opacity = { stroke: 1, fill: 1 };

  for (const line of pageOperators(page)) {
    const operator = line.slice(line.lastIndexOf(" ") + 1);
    switch (operator) {
      case "q":
        stack.push(opacity);
        break;
      case "Q":
        opacity = stack.pop()!;
        break;
      case "gs": {
        const state = resources!.lookup(PDFName.of(line.slice(1, -3)), PDFDict);
        opacity = {
          stroke: state.lookupMaybe(PDFName.of("CA"), PDFNumber)?.asNumber() ?? opacity.stroke,
          fill: state.lookupMaybe(PDFName.of("ca"), PDFNumber)?.asNumber() ?? opacity.fill,
        };
        break;
      }
      case "S":
      case "s":
        paints.push({ operator, stroke: opacity.stroke });
        break;
      case "B":
      case "b":
      case "B*":
      case "b*":
        paints.push({ operator, ...opacity });
        break;
      case "f":
      case "f*":
      case "TJ":
      case "Do":
        paints.push({ operator, fill: opacity.fill });
        break;
    }
  }
  return paints;
}

describe("Drawing opacity", () => {
  test("defaults to opaque and rejects invalid opacity values", async () => {
    const pdf = await EasyPdf.create();
    pdf.newPage({ width: 200, height: 200 });

    for (const invalid of [-0.01, 1.01, NaN, Infinity]) {
      expect(() => (pdf.opacity = invalid)).toThrow();
      expect(() => (pdf.fillOpacity = invalid)).toThrow();
    }

    expect(pdf.opacity).toBe(1);
    expect(pdf.fillOpacity).toBeUndefined();
  });

  test("uses opacity for strokes and the fill override for nonstroking operations", async () => {
    const pdf = await EasyPdf.create();
    pdf.newPage({ width: 200, height: 200 });
    const image = await pdf.pdfDocument.embedPng(readFileSync(join(__dirname, "sample.png")));
    const rectangle = { width: 50, height: 20, fill: true };

    pdf.opacity = 0.6;
    pdf.fillOpacity = 0;
    pdf.moveTo(10, 10).rectangle(rectangle);
    pdf.moveTo(20, 50).circle(10, false, true);
    pdf.moveTo(10, 70).write("Draft");
    pdf.moveTo(10, 90).paintPicture(image, { width: 20 });
    pdf.moveTo(10, 120).barcode("101", { quietZone: false });
    pdf.moveTo(10, 160).qrCode([[true]], { quietZone: false });

    pdf.fillOpacity = undefined;
    pdf.moveTo(80, 10).rectangle(rectangle);
    pdf.moveTo(90, 50).circle(10, false, true);
    pdf.moveTo(80, 70).write("Final");
    pdf.moveTo(80, 90).paintPicture(image, { width: 20 });
    pdf.moveTo(80, 120).barcode("101", { quietZone: false });
    pdf.moveTo(80, 160).qrCode([[true]], { quietZone: false });

    pdf.opacity = 1;
    pdf.moveTo(140, 10).rectangle(rectangle);

    const doc = await PDFDocument.load(await pdf.save());
    expect(paintedOpacity(doc.getPage(0))).toEqual([
      { operator: "b", stroke: 0.6, fill: 0 },
      { operator: "f", fill: 0 },
      { operator: "TJ", fill: 0 },
      { operator: "Do", fill: 0 },
      { operator: "f", fill: 0 },
      { operator: "f", fill: 0 },
      { operator: "b", stroke: 0.6, fill: 0.6 },
      { operator: "f", fill: 0.6 },
      { operator: "TJ", fill: 0.6 },
      { operator: "Do", fill: 0.6 },
      { operator: "f", fill: 0.6 },
      { operator: "f", fill: 0.6 },
      { operator: "b", stroke: 1, fill: 1 },
    ]);
  });

  test("keeps drawing opacity active until it changes and reuses existing opacity resources", async () => {
    const pdf = await EasyPdf.create();
    pdf.newPage({ width: 200, height: 200 });
    const rectangle = { width: 50, height: 20, fill: true };

    pdf.opacity = 0.5;
    pdf.moveTo(10, 10).rectangle(rectangle);
    pdf.moveTo(10, 40).rectangle(rectangle);
    pdf.opacity = 1;
    pdf.moveTo(10, 70).rectangle(rectangle);
    pdf.opacity = 0.5;
    pdf.moveTo(10, 100).rectangle(rectangle);

    const doc = await PDFDocument.load(await pdf.save());
    const operators = pageOperators(doc.getPage(0));
    const opacityOperators = operators.filter((line) => line === "q" || line === "Q" || line.endsWith(" gs"));
    expect(opacityOperators).toHaveLength(3);
    expect(opacityOperators.every((line) => line.endsWith(" gs"))).toBe(true);
    expect(opacityOperators[1]).not.toBe(opacityOperators[0]);
    expect(opacityOperators[2]).toBe(opacityOperators[0]);
  });

  test("finishes pending lines at their old opacity and preserves opacity across pages and state restores", async () => {
    const pdf = await EasyPdf.create();
    const pageSize = { width: 200, height: 200 };
    const rectangle = { width: 50, height: 20, fill: true };
    pdf.opacity = 0.4;
    pdf.fillOpacity = 0.2;
    pdf.newPage(pageSize);
    const restore = pdf.saveState();

    pdf.moveTo(10, 10).lineTo(20, 0);
    pdf.opacity = 0;
    pdf.fillOpacity = 0.75;
    pdf.moveTo(10, 20).rectangle(rectangle);
    pdf.newPage(pageSize);
    pdf.moveTo(10, 10).rectangle(rectangle);
    restore();
    pdf.moveTo(10, 40).rectangle(rectangle);

    const doc = await PDFDocument.load(await pdf.save());
    expect(paintedOpacity(doc.getPage(0))).toEqual([
      { operator: "S", stroke: 0.4 },
      { operator: "b", stroke: 0, fill: 0.75 },
    ]);
    expect(paintedOpacity(doc.getPage(1))).toEqual([
      { operator: "b", stroke: 0, fill: 0.75 },
      { operator: "b", stroke: 0.4, fill: 0.2 },
    ]);
  });
});

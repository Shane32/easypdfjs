import { decodePDFRawStream, PDFArray, PDFDocument, PDFName, PDFPage, PDFRawStream, rgb } from "pdf-lib";
import { EasyPdf, ScaleMode } from "../src/index";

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

describe("Drawing clips", () => {
  const pageSize = { width: 300, height: 300 };
  const clipBounds = { x: 10, y: 10, width: 100, height: 100 };

  test("uses the pending path as the clip without painting it", async () => {
    const pdf = await EasyPdf.create();
    pdf.clip()();
    pdf.newPage(pageSize);
    pdf.clip()();

    pdf.moveTo(10, 20).lineTo(30, 0).bezierCurveTo({ x: 10, y: 5 }, { x: 10, y: 25 }, { x: 0, y: 40 });
    const restore = pdf.clip();
    expect(pdf.position).toEqual({ x: 40, y: 60 });
    pdf.moveTo(0, 25).lineTo(80, 0);
    restore();

    const document = await PDFDocument.load(await pdf.save());
    expect(pageOperators(document.getPage(0)).filter((line) => /(?:^| )(q|m|l|c|W|n|S|Q)$/.test(line))).toEqual([
      "q",
      "10 20 m",
      "40 20 l",
      "50 25 50 45 40 60 c",
      "W",
      "n",
      "0 25 m",
      "80 25 l",
      "S",
      "Q",
    ]);
  });

  test("clips to a rectangle relative to the margins in the current scale mode", async () => {
    const pdf = await EasyPdf.create({ scaleMode: ScaleMode.Inches });
    pdf.newPage({ width: 8.5, height: 11, leftMargin: 1, topMargin: 2 });
    pdf.moveTo(1, 1).lineTo(1, 0);
    pdf.clip({ x: 0.25, y: 0.5, width: 1, height: 2 })();
    expect(pdf.position).toEqual({ x: 2, y: 1 });

    const document = await PDFDocument.load(await pdf.save());
    expect(pageOperators(document.getPage(0)).filter((line) => /(?:^| )(cm|q|m|l|S|re|W|n|Q)$/.test(line))).toEqual([
      "1 0 0 -1 72 648 cm",
      "72 72 m",
      "144 72 l",
      "S",
      "q",
      "18 36 72 144 re",
      "W",
      "n",
      "Q",
    ]);
  });

  test("restoring an outer clip closes inner clips and flushes their pending drawing", async () => {
    const pdf = await EasyPdf.create();
    pdf.newPage(pageSize);
    const restoreOuter = pdf.clip(clipBounds);
    const restoreInner = pdf.clip(clipBounds);
    pdf.moveTo(0, 25).lineTo(120, 0);
    restoreOuter();

    const restoreNext = pdf.clip(clipBounds);
    pdf.moveTo(0, 40).lineTo(120, 0);
    restoreInner();
    restoreOuter();
    restoreNext();

    const document = await PDFDocument.load(await pdf.save());
    expect(pageOperators(document.getPage(0)).filter((line) => /^(q|W|S|Q)$/.test(line))).toEqual([
      "q",
      "W",
      "q",
      "W",
      "S",
      "Q",
      "Q",
      "q",
      "W",
      "S",
      "Q",
    ]);
  });

  test("changing pages and saving close active clips on their own pages", async () => {
    const pdf = await EasyPdf.create();
    pdf.newPage(pageSize);
    const restoreFirstPage = pdf.clip(clipBounds);
    pdf.moveTo(0, 25).lineTo(120, 0);

    pdf.newPage(pageSize);
    const restoreSecondPage = pdf.clip(clipBounds);
    restoreFirstPage();
    pdf.moveTo(0, 25).lineTo(120, 0);
    const document = await PDFDocument.load(await pdf.save());
    restoreSecondPage();

    for (const page of document.getPages()) {
      expect(pageOperators(page).filter((line) => /^(q|W|S|Q)$/.test(line))).toEqual(["q", "W", "S", "Q"]);
    }
  });

  test("keeps the drawing style and margins changed inside a clip", async () => {
    const pdf = await EasyPdf.create();
    pdf.newPage(pageSize);
    pdf.opacity = 0.75;
    pdf.rectangle({ width: 50, height: 25, fill: true });

    const restore = pdf.clip(clipBounds);
    pdf.lineStyle.width = 2;
    pdf.opacity = 0.5;
    pdf.fillOpacity = 0.25;
    pdf.foreColor = rgb(1, 0, 0);
    pdf.fillColor = rgb(0, 0, 1);
    pdf.offsetMargins(7, 11);
    pdf.rectangle({ width: 50, height: 25, fill: true });
    restore();
    pdf.rectangle({ width: 50, height: 25, fill: true });

    const document = await PDFDocument.load(await pdf.save());
    const operators = pageOperators(document.getPage(0));
    const beforeRestore = operators.slice(operators.indexOf("q"), operators.indexOf("Q"));
    const afterRestore = operators.slice(operators.indexOf("Q") + 1, operators.lastIndexOf("b"));
    expect(afterRestore).toEqual(expect.arrayContaining(["2 w", "1 0 0 RG", "0 0 1 rg", "1 0 0 1 7 11 cm"]));
    const opacityOperators = beforeRestore.filter((line) => line.endsWith(" gs"));
    expect(opacityOperators).not.toHaveLength(0);
    expect(afterRestore).toContain(opacityOperators[opacityOperators.length - 1]);
  });
});

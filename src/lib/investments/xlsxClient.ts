// src/lib/investments/xlsxClient.ts
// ─────────────────────────────────────────────────────────────────────────────
// Minimal .xlsx reader for the browser. Rows of strings, nothing more.
//
// ── Why not a library ────────────────────────────────────────────────────
// SheetJS and friends are large, and this project holds a standing ₹0/month
// and minimal-supply-chain position (indmoneyMcp.ts makes the same argument
// for hand-rolling MCP over adding an SDK). An .xlsx is a ZIP of XML, and the
// platform already ships the two hard parts: DecompressionStream for inflate
// and DOMParser for the XML. What remains is ~60 lines of ZIP directory
// walking.
//
// Deliberately partial: it reads the first worksheet's cell TEXT and nothing
// else. No formulas, no styles, no dates-as-serial-numbers — Groww writes its
// dates as strings ("12 Aug 2026"), which is all this needs to handle.
// ─────────────────────────────────────────────────────────────────────────────

export class XlsxReadError extends Error {}

interface ZipEntry {
  name: string;
  data: Uint8Array;
}

/** Reads the ZIP central directory and inflates the entries we need. */
async function readZip(buf: ArrayBuffer, wanted: (name: string) => boolean): Promise<ZipEntry[]> {
  const view = new DataView(buf);
  const bytes = new Uint8Array(buf);

  // End-of-central-directory record, scanned backwards (it has a variable
  // trailing comment, so its position isn't fixed).
  let eocd = -1;
  for (let i = bytes.length - 22; i >= 0 && i > bytes.length - 65_558; i--) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new XlsxReadError('That file is not a readable .xlsx (no ZIP directory found).');

  const count = view.getUint16(eocd + 10, true);
  let p = view.getUint32(eocd + 16, true);
  const out: ZipEntry[] = [];

  for (let i = 0; i < count; i++) {
    if (view.getUint32(p, true) !== 0x02014b50) break;
    const method = view.getUint16(p + 10, true);
    const compSize = view.getUint32(p + 20, true);
    const nameLen = view.getUint16(p + 28, true);
    const extraLen = view.getUint16(p + 30, true);
    const commentLen = view.getUint16(p + 32, true);
    const localOff = view.getUint32(p + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen + extraLen + commentLen;

    if (!wanted(name)) continue;

    // The local header repeats the name/extra with its own lengths.
    const lNameLen = view.getUint16(localOff + 26, true);
    const lExtraLen = view.getUint16(localOff + 28, true);
    const start = localOff + 30 + lNameLen + lExtraLen;
    const raw = bytes.subarray(start, start + compSize);

    if (method === 0) {
      out.push({ name, data: raw });
    } else if (method === 8) {
      const ds = new DecompressionStream('deflate-raw');
      const stream = new Blob([raw]).stream().pipeThrough(ds);
      out.push({ name, data: new Uint8Array(await new Response(stream).arrayBuffer()) });
    } else {
      throw new XlsxReadError('That .xlsx uses an unsupported compression method.');
    }
  }
  return out;
}

/**
 * Returns the first worksheet as rows of plain strings.
 *
 * Empty cells are preserved as '' so column positions stay aligned — a row
 * that silently loses a blank cell shifts every column after it.
 */
export async function readXlsxRows(file: File): Promise<string[][]> {
  if (typeof DecompressionStream === 'undefined') {
    throw new XlsxReadError('This browser cannot read .xlsx files. Please use a CAS or ELSS PDF instead.');
  }

  const entries = await readZip(
    await file.arrayBuffer(),
    (n) => n === 'xl/sharedStrings.xml' || n === 'xl/worksheets/sheet1.xml',
  );

  const sheetXml = entries.find((e) => e.name === 'xl/worksheets/sheet1.xml');
  if (!sheetXml) throw new XlsxReadError('No worksheet found in that file.');

  const decode = (d: Uint8Array) => new TextDecoder().decode(d);
  const parser = new DOMParser();

  const sharedXml = entries.find((e) => e.name === 'xl/sharedStrings.xml');
  const shared: string[] = [];
  if (sharedXml) {
    const doc = parser.parseFromString(decode(sharedXml.data), 'application/xml');
    for (const si of Array.from(doc.getElementsByTagName('si'))) {
      // A cell's text can be split across several <t> runs.
      shared.push(Array.from(si.getElementsByTagName('t')).map((t) => t.textContent ?? '').join(''));
    }
  }

  const doc = parser.parseFromString(decode(sheetXml.data), 'application/xml');
  const rows: string[][] = [];
  for (const row of Array.from(doc.getElementsByTagName('row'))) {
    const cells: string[] = [];
    for (const c of Array.from(row.getElementsByTagName('c'))) {
      const v = c.getElementsByTagName('v')[0];
      let text = v?.textContent ?? '';
      if (c.getAttribute('t') === 's' && text) text = shared[Number(text)] ?? '';
      if (c.getAttribute('t') === 'inlineStr') {
        text = Array.from(c.getElementsByTagName('t')).map((t) => t.textContent ?? '').join('');
      }
      cells.push(text);
    }
    rows.push(cells);
  }
  return rows;
}

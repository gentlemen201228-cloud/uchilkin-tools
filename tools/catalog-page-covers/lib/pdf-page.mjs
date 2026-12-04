import { inflateSync, unzlibSync, zlibSync } from './fflate.mjs';
import { decodeCcittFax, decodeJbig2Embedded } from './pdf-codec.mjs';

/* Страница учебника как картинка — без рендера PDF.
   Приватный PDF каталога лежит в HF за Worker'ом; Worker отдаёт Range.
   В сканах страница — один JPEG в потоке /DCTDecode, иногда сжат zlib.
   Поэтому тянем только хвост (xref), оглавление страниц и сам поток картинки,
   а не весь PDF: книги бывают и по 600 МБ, а на телефоне/в воркере столько не надо. */

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function encodeBase64(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const triple = (a << 16) | (b << 8) | c;
    out += B64[(triple >> 18) & 63] + B64[(triple >> 12) & 63];
    out += i + 1 < bytes.length ? B64[(triple >> 6) & 63] : '=';
    out += i + 2 < bytes.length ? B64[triple & 63] : '=';
  }
  return out;
}

const decoder = new TextDecoder('latin1');
const latin1 = (bytes) => decoder.decode(bytes);

function decompress(raw) {
  try {
    return unzlibSync(raw);
  } catch {
    return inflateSync(raw);
  }
}

/** Настоящая страница — крупный JPEG, а не маска/логотип на 8 байт. */
function isPageJpeg(jpeg) {  if (!jpeg || jpeg.length < 2048) return false;
  if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return false;
  const tail = jpeg.subarray(Math.max(0, jpeg.length - 16));
  let eoi = false;
  for (let i = 0; i + 1 < tail.length; i += 1) {
    if (tail[i] === 0xff && tail[i + 1] === 0xd9) {
      eoi = true;
      break;
    }
  }
  if (!eoi) return false;
  for (let i = 2; i + 9 < jpeg.length; i += 1) {
    if (jpeg[i] !== 0xff) continue;
    const marker = jpeg[i + 1];
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      const height = (jpeg[i + 5] << 8) | jpeg[i + 6];
      const width = (jpeg[i + 7] << 8) | jpeg[i + 8];
      return width >= 200 && height >= 200;
    }
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    const seg = (jpeg[i + 2] << 8) | jpeg[i + 3];
    if (seg < 2) return false;
    i += seg + 1;
  }
  return false;
}

/* --- PNG из битовой картинки: vision-модель принимает PNG так же, как JPEG. --- */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function concatBytes(parts) {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const part of parts) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
}

function pngChunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

function encodePng(width, height, bitDepth, colorType, rows) {
  if (!width || !height || !rows.length) return null;
  const rowBytes = rows[0].length;
  const raw = new Uint8Array((rowBytes + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (rowBytes + 1)] = 0;
    raw.set(rows[y] || new Uint8Array(rowBytes), y * (rowBytes + 1) + 1);
  }
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr[8] = bitDepth;
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const idat = zlibSync(raw, { level: 6 });
  return concatBytes([
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', new Uint8Array(0)),
  ]);
}

function packedRows(bytes, rows, rowBytes) {
  const out = [];
  for (let y = 0; y < rows; y += 1) {
    const row = new Uint8Array(rowBytes);
    const start = y * rowBytes;
    if (start < bytes.length) row.set(bytes.subarray(start, Math.min(bytes.length, start + rowBytes)));
    out.push(row);
  }
  return out;
}

/** В PNG единица = белый. В CCITT/JBIG2 единица обычно = чёрный. */
function pngBilevel(rows, width, height, invert) {
  const rowBytes = Math.ceil(width / 8);
  const out = [];
  for (let y = 0; y < height; y += 1) {
    const source = rows[y] || new Uint8Array(rowBytes);
    const row = new Uint8Array(rowBytes);
    for (let i = 0; i < rowBytes; i += 1) row[i] = invert ? ~source[i] & 0xff : source[i];
    out.push(row);
  }
  return encodePng(width, height, 1, 0, out);
}

function parseBool(dict, key) {
  const m = dict.match(new RegExp(`/${key}(?![A-Za-z0-9])\\s+(true|false)`));
  return m ? m[1] === 'true' : false;
}

function parseSigned(dict, key) {
  const m = dict.match(new RegExp(`/${key}(?![A-Za-z0-9])\\s*(-?\\d+)`));
  return m ? Number(m[1]) : null;
}

function filterTypes(dict) {
  const m = dict.match(/\/Filter\s*(\[[^\]]*\]|\/[A-Za-z0-9]+)/);
  if (!m) return [];
  return [...m[1].matchAll(/\/([A-Za-z0-9]+)/g)].map((x) => x[1]);
}

function decodeReversed(dict) {
  return /\/Decode\s*\[\s*1\s+0\s*\]/.test(dict);
}

function applyTiffPredictor(data, rowBytes, height, channels) {
  for (let y = 0; y < height; y += 1) {
    const start = y * rowBytes;
    for (let i = channels; i < rowBytes; i += 1) {
      const at = start + i;
      if (at < data.length) data[at] = (data[at] + data[at - channels]) & 0xff;
    }
  }
  return data;
}

async function readBody(res) {
  if (typeof res.arrayBuffer === 'function') return new Uint8Array(await res.arrayBuffer());
  const chunks = [];
  let total = 0;
  for await (const chunk of res.body) {
    const view = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    chunks.push(view);
    total += view.byteLength;
  }
  const out = new Uint8Array(total);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return out;
}

async function range(url, start, end) {
  const headers = { Range: end == null ? `bytes=${start}-` : `bytes=${start}-${end}` };
  const res = await fetch(url, {
    headers,
    redirect: 'follow',
    signal: AbortSignal.timeout(90_000),
  });
  return { status: res.status, bytes: await readBody(res), headers: res.headers };
}

function parseNum(dict, key) {
  const m = dict.match(new RegExp(`/${key}(?![A-Za-z0-9])\\s+(\\d+)`));
  return m ? Number(m[1]) : null;
}
function parseRef(dict, key) {
  const m = dict.match(new RegExp(`/${key}(?![A-Za-z0-9])\\s+(\\d+)\\s+(\\d+)\\s+R`));
  return m ? { num: Number(m[1]), gen: Number(m[2]) } : null;
}
function parseArray(dict, key) {
  const m = dict.match(new RegExp(`/${key}(?![A-Za-z0-9])\\s*\\[([^\\]]*)\\]`));
  return m ? m[1] : null;
}

function applyPredictor(data, predictor, columns) {
  if (!predictor || predictor < 10) return data;
  const rowLen = columns + 1;
  const rows = Math.floor(data.length / rowLen);
  const out = new Uint8Array(rows * columns);
  let prev = new Uint8Array(columns);
  for (let r = 0; r < rows; r += 1) {
    const filter = data[r * rowLen];
    const row = data.subarray(r * rowLen + 1, (r + 1) * rowLen);
    const cur = new Uint8Array(columns);
    for (let i = 0; i < columns; i += 1) {
      const left = i > 0 ? cur[i - 1] : 0;
      const up = prev[i];
      const upLeft = i > 0 ? prev[i - 1] : 0;
      let value = row[i];
      if (filter === 1) value += left;
      else if (filter === 2) value += up;
      else if (filter === 3) value += Math.floor((left + up) / 2);
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        value += pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      }
      cur[i] = value & 0xff;
    }
    out.set(cur, r * columns);
    prev = cur;
  }
  return out;
}

function readUint(bytes, pos, width) {
  let value = 0;
  for (let i = 0; i < width; i += 1) value = value * 256 + bytes[pos + i];
  return value;
}

class PdfFile {
  constructor(url, size, tailBytes, tailStart) {
    this.url = url;
    this.size = size;
    this.tail = tailBytes;
    this.tailStart = tailStart;
    this.xref = new Map();
    this.cache = new Map();
    this.objstm = new Map();
    this.root = null;
    this.encrypt = false;
    this.pages = null;
  }

  async fetchRange(start, end) {
    if (start >= this.tailStart && (end == null || end < this.tailStart + this.tail.length)) {
      const realEnd = end == null ? this.size - 1 : end;
      return this.tail.subarray(start - this.tailStart, realEnd - this.tailStart + 1);
    }
    const res = await range(this.url, start, end);
    return res.bytes;
  }

  async loadXref() {
    const text = latin1(this.tail);
    const matches = [...text.matchAll(/startxref\s+(\d+)/g)];
    if (!matches.length) throw new Error('no startxref');
    let offset = Number(matches[matches.length - 1][1]);
    let guard = 0;
    while (offset != null && offset >= 0 && guard < 20) {
      guard += 1;
      const bytes = await this.fetchRange(offset, null);
      const chunk = latin1(bytes);
      if (/^\s*xref\b/.test(chunk)) {
        const end = chunk.indexOf('trailer');
        const section = end >= 0 ? chunk.slice(0, end) : chunk;
        const lines = section.split(/\r?\n/);
        let i = 0;
        while (i < lines.length) {
          const header = lines[i].trim();
          const m = header.match(/^(\d+)\s+(\d+)$/);
          i += 1;
          if (!m) continue;
          const start = Number(m[1]);
          const count = Number(m[2]);
          for (let k = 0; k < count && i < lines.length; k += 1, i += 1) {
            const em = lines[i].match(/^(\d{1,10})\s+(\d{1,5})\s+([nf])/);
            if (!em) continue;
            const num = start + k;
            if (em[3] === 'n' && !this.xref.has(num)) {
              this.xref.set(num, { kind: 1, offset: Number(em[1]) });
            }
          }
        }
        const trailer = end >= 0 ? chunk.slice(end + 7) : '';
        const rootRef = parseRef(trailer, 'Root');
        if (rootRef) this.root = rootRef;
        if (/\/Encrypt\b/.test(trailer)) this.encrypt = true;
        const prev = trailer.match(/\/Prev\s+(\d+)/);
        offset = prev ? Number(prev[1]) : null;
        continue;
      }
      const data = await this.parseXrefStream(bytes);
      if (data.root) this.root = data.root;
      if (data.encrypt) this.encrypt = true;
      if (data.xrefStm != null) {
        const stmBytes = await this.fetchRange(data.xrefStm, null);
        await this.parseXrefStream(stmBytes);
      }
      offset = data.prev;
    }
    if (this.encrypt) throw new Error('encrypted');
  }

  async parseXrefStream(bytes) {
    const chunk = latin1(bytes);
    const streamPos = chunk.indexOf('stream');
    if (streamPos < 0) throw new Error('bad xref stream');
    let dict = chunk.slice(0, streamPos);
    const objPos = dict.indexOf('obj');
    if (objPos >= 0) dict = dict.slice(objPos + 3);
    const rootRef = parseRef(dict, 'Root');
    if (rootRef) this.root = rootRef;
    if (/\/Encrypt\b/.test(dict)) this.encrypt = true;
    const widths = (parseArray(dict, 'W') || '1 4 2').trim().split(/\s+/).map(Number);
    const size = parseNum(dict, 'Size') || 0;
    const index = (parseArray(dict, 'Index') || `0 ${size}`).trim().split(/\s+/).map(Number);
    const length = parseNum(dict, 'Length') || 0;
    let dataStart = streamPos + 6;
    if (chunk[dataStart] === '\r' && chunk[dataStart + 1] === '\n') dataStart += 2;
    else if (chunk[dataStart] === '\n' || chunk[dataStart] === '\r') dataStart += 1;
    let data = bytes.subarray(dataStart, dataStart + length);
    if (/\/FlateDecode\b/.test(dict)) data = decompress(data);
    const predictor = parseNum(dict, 'Predictor') || 0;
    const columns = parseNum(dict, 'Columns') || widths.reduce((a, b) => a + b, 0);
    data = applyPredictor(data, predictor, columns);
    const rowLen = widths.reduce((a, b) => a + b, 0);
    let pos = 0;
    for (let s = 0; s < index.length; s += 2) {
      const start = index[s];
      const count = index[s + 1];
      for (let k = 0; k < count && pos + rowLen <= data.length; k += 1) {
        let field = 0;
        const vals = [];
        for (const w of widths) {
          vals.push(w ? readUint(data, pos + field, w) : null);
          field += w;
        }
        pos += rowLen;
        const type = widths[0] === 0 ? 1 : vals[0];
        const num = start + k;
        if (type === 0 || this.xref.has(num)) continue;
        if (type === 1) this.xref.set(num, { kind: 1, offset: vals[1] || 0 });
        else if (type === 2) this.xref.set(num, { kind: 2, stm: vals[1] || 0, idx: vals[2] || 0 });
      }
    }
    return {
      prev: parseNum(dict, 'Prev'),
      xrefStm: parseNum(dict, 'XRefStm'),
    };
  }

  async rawObject(offset) {
    const bytes = await this.fetchRange(offset, Math.min(this.size - 1, offset + 16383));
    const text = latin1(bytes);
    const objPos = text.indexOf('obj');
    if (objPos < 0) return { text: '', bytes, bodyStart: 0 };
    const body = text.slice(objPos + 3);
    const streamAt = body.search(/\bstream\b/);
    const endAt = body.indexOf('endobj');
    let dict = body;
    if (streamAt >= 0 && (endAt < 0 || streamAt < endAt)) dict = body.slice(0, streamAt);
    else if (endAt >= 0) dict = body.slice(0, endAt);
    return { text: dict, bytes, bodyStart: objPos + 3 };
  }

  async objStm(num) {
    if (this.objstm.has(num)) return this.objstm.get(num);
    const entry = this.xref.get(num);
    if (!entry || entry.kind !== 1) return null;
    const raw = await this.rawObject(entry.offset);
    const text = raw.text;
    let length = null;
    const lref = parseRef(text, 'Length');
    if (lref) {
      const ltext = await this.resolveDict(lref);
      if (ltext) length = Number((ltext.match(/\d+/) || [0])[0]);
    } else {
      length = parseNum(text, 'Length');
    }
    const n = parseNum(text, 'N');
    const first = parseNum(text, 'First');
    if (length == null || n == null || first == null) return null;
    const chunkText = latin1(raw.bytes);
    const streamAt = chunkText.indexOf('stream', raw.bodyStart);
    if (streamAt < 0) return null;
    let start = streamAt + 6;
    if (raw.bytes[start] === 13 && raw.bytes[start + 1] === 10) start += 2;
    else if (raw.bytes[start] === 10 || raw.bytes[start] === 13) start += 1;
    const rawStream = await this.fetchRange(entry.offset + start, entry.offset + start + length - 1);
    let decoded = rawStream;
    if (/\/FlateDecode\b/.test(text)) decoded = decompress(rawStream);
    const header = latin1(decoded.subarray(0, first));
    const pairs = header.trim().split(/\s+/).map(Number);
    const offsets = new Map();
    for (let i = 0; i + 1 < pairs.length; i += 2) offsets.set(pairs[i], pairs[i + 1]);
    const result = { data: decoded, first, offsets };
    this.objstm.set(num, result);
    return result;
  }

  async resolveDict(ref) {
    if (!ref) return null;
    const key = `${ref.num}`;
    if (this.cache.has(key)) return this.cache.get(key);
    const entry = this.xref.get(ref.num);
    if (!entry) return null;
    let text = '';
    if (entry.kind === 1) {
      text = (await this.rawObject(entry.offset)).text;
    } else if (entry.kind === 2) {
      const stm = await this.objStm(entry.stm);
      if (!stm) return null;
      const offset = stm.offsets.get(ref.num);
      if (offset == null) return null;
      const start = stm.first + offset;
      const next = [...stm.offsets.values()].filter((v) => v > offset).sort((a, b) => a - b)[0];
      const end = next == null ? stm.data.length : stm.first + next;
      text = latin1(stm.data.subarray(start, end));
    } else {
      return null;
    }
    this.cache.set(key, text);
    return text;
  }

  async walkPages(ref, out, depth) {
    if (depth > 12) return;
    const dict = await this.resolveDict(ref);
    if (!dict) return;
    const kidsText = parseArray(dict, 'Kids');
    if (!kidsText) {
      out.push({ ref, dict });
      return;
    }
    const kids = [...kidsText.matchAll(/(\d+)\s+(\d+)\s+R/g)].map((m) => ({
      num: Number(m[1]),
      gen: Number(m[2]),
    }));
    const count = parseNum(dict, 'Count');
    // /Count = число детей: все дети — страницы, их словари не трогаем,
    // иначе книга на 300 страниц = 300 лишних запросов Range.
    if (count != null && count === kids.length) {
      for (const kid of kids) out.push({ ref: kid, dict: null });
      return;
    }
    for (const kid of kids) await this.walkPages(kid, out, depth + 1);
  }

  async pagesList() {
    if (this.pages) return this.pages;
    if (!this.root) return [];
    const catalog = await this.resolveDict(this.root);
    if (!catalog) return [];
    const pagesRef = parseRef(catalog, 'Pages');
    if (!pagesRef) return [];
    const out = [];
    await this.walkPages(pagesRef, out, 0);
    this.pages = out;
    return out;
  }

  async collectImagesFromResources(res, out, seen, depth) {
    if (!res || depth > 8 || out.length >= 8) return;
    const xobject = parseRef(res, 'XObject');
    let source = '';
    if (xobject) {
      source = (await this.resolveDict(xobject)) || '';
    } else {
      const idx = res.search(/\/XObject\b/);
      if (idx >= 0) source = res.slice(idx, idx + 1200);
    }
    if (!source) return;
    for (const m of source.matchAll(/(\d+)\s+(\d+)\s+R/g)) {
      const ref = { num: Number(m[1]), gen: Number(m[2]) };
      if (seen.has(ref.num)) continue;
      seen.add(ref.num);
      const dict = await this.resolveDict(ref);
      if (!dict) continue;
      if (/\/Subtype\s*\/Image\b/.test(dict)) {
        out.push(ref);
        if (out.length >= 8) return;
        continue;
      }
      // Картинка может лежать внутри Form XObject (обложка, врезка, скан).
      if (/\/Subtype\s*\/Form\b/.test(dict) || /\/XObject\b/.test(dict)) {
        const subRef = parseRef(dict, 'Resources');
        const sub = subRef ? await this.resolveDict(subRef) : dict;
        await this.collectImagesFromResources(sub, out, seen, depth + 1);
      }
    }
  }

  async pageImageRefs(pageIndex) {
    const key = `refs:${pageIndex}`;
    if (this.cache.has(key)) return this.cache.get(key);
    const pages = await this.pagesList();
    const page = pages[pageIndex - 1];
    if (!page) return [];
    let node = page.dict || (await this.resolveDict(page.ref));
    if (!node) return [];
    for (let depth = 0; depth < 10; depth += 1) {
      const resRef = parseRef(node, 'Resources');
      let res = node;
      if (resRef) {
        const resolved = await this.resolveDict(resRef);
        if (resolved) res = resolved;
      }
      const refs = [];
      await this.collectImagesFromResources(res, refs, new Set(), 0);
      if (refs.length) {
        this.cache.set(key, refs);
        return refs;
      }
      const parent = parseRef(node, 'Parent');
      if (!parent) break;
      node = await this.resolveDict(parent);
      if (!node) break;
    }
    this.cache.set(key, []);
    return [];
  }

  async imageStream(ref) {
    const entry = this.xref.get(ref.num);
    if (!entry || entry.kind !== 1) return null;
    const bytes = await this.fetchRange(entry.offset, Math.min(this.size - 1, entry.offset + 8191));
    const text = latin1(bytes);
    const objPos = text.indexOf('obj');
    if (objPos < 0) return null;
    const body = text.slice(objPos + 3);
    const streamAt = body.search(/\bstream\b/);
    if (streamAt < 0) return null;
    const dict = body.slice(0, streamAt);
    let length = null;
    const lref = parseRef(dict, 'Length');
    if (lref) {
      const ltext = await this.resolveDict(lref);
      if (ltext) length = Number((ltext.match(/\d+/) || [0])[0]);
    } else {
      length = parseNum(dict, 'Length');
    }
    if (!length) return null;
    let dataStart = entry.offset + objPos + 3 + streamAt + 6;
    const first = bytes[objPos + 3 + streamAt + 6];
    const second = bytes[objPos + 3 + streamAt + 7];
    if (first === 13 && second === 10) dataStart += 2;
    else if (first === 10 || first === 13) dataStart += 1;
    if (length > this.size - dataStart) length = this.size - dataStart;
    const raw = await this.fetchRange(dataStart, dataStart + length - 1);
    return { dict, raw };
  }

  ccittPng(dict, raw) {
    const width = parseNum(dict, 'Width') || 0;
    const height = parseNum(dict, 'Height') || 0;
    const columns = parseNum(dict, 'Columns') || width;
    const k = parseSigned(dict, 'K');
    const out = decodeCcittFax(raw, {
      columns,
      rows: height || 0,
      k: k == null ? 0 : k,
      blackIs1: parseBool(dict, 'BlackIs1'),
      encodedByteAlign: parseBool(dict, 'EncodedByteAlign'),
    });
    if (!out.columns || !out.rows) return null;
    const rowBytes = Math.ceil(out.columns / 8);
    const rows = packedRows(out.bytes, out.rows, rowBytes);
    // decodeCcittFax отдаёт 1 = белый (проверено на сканах), как и PNG.
    const invert = decodeReversed(dict);
    return pngBilevel(rows, out.columns, out.rows, invert);
  }

  async jbig2Png(dict, raw) {
    const width = parseNum(dict, 'Width') || 0;
    const height = parseNum(dict, 'Height') || 0;
    let globals;
    const gref = parseRef(dict, 'JBIG2Globals');
    if (gref) {
      const g = await this.imageStream(gref);
      if (g) globals = g.raw;
    }
    const img = decodeJbig2Embedded(raw, { globals, width, height });
    if (!img.width || !img.height) return null;
    const rowBytes = Math.ceil(img.width / 8);
    const rows = packedRows(img.bytes, img.height, rowBytes);
    // JBIG2 рисует чёрное единицей, а в PNG единица — белая.
    const invert = !parseBool(dict, 'BlackIs1');
    return pngBilevel(rows, img.width, img.height, invert);
  }

  flatePng(dict, source) {
    const width = parseNum(dict, 'Width') || 0;
    const height = parseNum(dict, 'Height') || 0;
    if (!width || !height) return null;
    const bpc = parseNum(dict, 'BitsPerComponent') ?? 8;
    const csMatch = dict.match(/\/ColorSpace\s*\/([A-Za-z0-9]+)/);
    const cs = csMatch ? csMatch[1] : 'DeviceGray';
    const channels = cs === 'DeviceRGB' || cs === 'CalRGB' ? 3 : cs === 'DeviceGray' || cs === 'CalGray' ? 1 : 0;
    if (!channels) return null;
    const predictor = parseNum(dict, 'Predictor') || 1;
    let data = source;
    if (bpc === 1) {
      const rowBytes = Math.ceil(width / 8);
      if (predictor >= 10) data = applyPredictor(data, predictor, rowBytes);
      const rows = packedRows(data, height, rowBytes);
      return pngBilevel(rows, width, height, decodeReversed(dict));
    }
    // 2 и 4 бита на пиксель (старые серые сканы): растягиваем в 8 бит.
    if ((bpc === 2 || bpc === 4) && channels === 1) {
      const rowBytes = Math.ceil((width * bpc) / 8);
      if (predictor >= 10) data = applyPredictor(data, predictor, rowBytes);
      const rows = [];
      const max = (1 << bpc) - 1;
      for (let y = 0; y < height; y += 1) {
        const row = new Uint8Array(width);
        for (let x = 0; x < width; x += 1) {
          const bit = x * bpc;
          const at = y * rowBytes + (bit >> 3);
          const shift = 8 - bpc - (bit & 7);
          const value = at < data.length ? (data[at] >> shift) & max : 0;
          row[x] = Math.round((value * 255) / max);
        }
        rows.push(row);
      }
      return encodePng(width, height, 8, 0, rows);
    }
    if (bpc === 8) {
      const rowBytes = width * channels;
      if (predictor === 2) data = applyTiffPredictor(data, rowBytes, height, channels);
      else if (predictor >= 10) data = applyPredictor(data, predictor, rowBytes);
      const rows = [];
      for (let y = 0; y < height; y += 1) {
        const row = new Uint8Array(rowBytes);
        const start = y * rowBytes;
        if (start < data.length) row.set(data.subarray(start, Math.min(data.length, start + rowBytes)));
        if (decodeReversed(dict)) {
          for (let i = 0; i < row.length; i += 1) row[i] = 255 - row[i];
        }
        rows.push(row);
      }
      return encodePng(width, height, 8, channels === 3 ? 2 : 0, rows);
    }
    if (bpc === 16) {
      const rowBytes = width * channels;
      const rows = [];
      for (let y = 0; y < height; y += 1) {
        const row = new Uint8Array(rowBytes);
        for (let x = 0; x < rowBytes; x += 1) {
          const at = y * rowBytes * 2 + x * 2;
          row[x] = at < data.length ? data[at] : 0;
        }
        rows.push(row);
      }
      return encodePng(width, height, 8, channels === 3 ? 2 : 0, rows);
    }
    return null;
  }

  async imageDataUrl(ref) {
    const stream = await this.imageStream(ref);
    if (!stream) return null;
    const { dict, raw } = stream;
    const filters = filterTypes(dict);
    // JPEG 2000 (JPX) браузер и Telegram не понимают, но Pillow в Actions
    // декодирует его в обычный JPEG. Отдаём сырые байты, решение — за вызывающим.
    if (filters.includes('JPXDecode')) {
      const jpx = filters.includes('FlateDecode') ? decompress(raw) : raw;
      return `data:image/jp2;base64,${encodeBase64(jpx)}`;
    }
    if (filters.includes('DCTDecode')) {
      const jpeg = filters.includes('FlateDecode') ? decompress(raw) : raw;
      if (!isPageJpeg(jpeg)) return null;
      return `data:image/jpeg;base64,${encodeBase64(jpeg)}`;
    }
    if (filters.includes('CCITTFaxDecode')) {
      const png = this.ccittPng(dict, raw);
      if (png && png.length > 2048) return `data:image/png;base64,${encodeBase64(png)}`;
      return null;
    }
    if (filters.includes('JBIG2Decode')) {
      const png = await this.jbig2Png(dict, raw);
      if (png && png.length > 2048) return `data:image/png;base64,${encodeBase64(png)}`;
      return null;
    }
    if (filters.includes('FlateDecode')) {
      const data = decompress(raw);
      const png = this.flatePng(dict, data);
      if (png && png.length > 2048) return `data:image/png;base64,${encodeBase64(png)}`;
      return null;
    }
    return null;
  }

  async pageDataUrl(pageIndex) {
    const refs = await this.pageImageRefs(pageIndex);
    for (const ref of refs) {
      try {
        const url = await this.imageDataUrl(ref);
        if (url) return url;
      } catch {
        // пробуем следующий XObject страницы
      }
    }
    return null;
  }
}

export async function fetchPdfFile(url) {
  const head = await range(url, 0, 0);
  const cr = head.headers.get('content-range') || '';
  const total = Number(cr.split('/')[1]);
  if (!total) return null;
  const tailSize = Math.min(total, 262144);
  const tail = await range(url, total - tailSize, total - 1);
  if (!(tail.status === 206 || tail.status === 200)) return null;
  const file = new PdfFile(url, total, tail.bytes, total - tailSize);
  await file.loadXref();
  return file;
}

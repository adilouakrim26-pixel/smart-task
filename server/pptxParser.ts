import JSZip from 'jszip';
import { XMLParser } from 'fast-xml-parser';
import { execFile } from 'child_process';

export interface PptxSlideImage {
  slideNumber: number;
  mimeType: string;
  base64: string;
  byteLength: number;
  name: string;
}

export interface ParsedPptxSlide {
  slideNumber: number;
  title: string;
  isHidden: boolean;
  markdown: string;
  textChars: number;
  images: PptxSlideImage[];
  sharedImageNotes: string[];
}

export interface PptxParseStats {
  slideCount: number;
  totalChars: number;
  totalWords: number;
  tableCount: number;
  notesCount: number;
  chartCount: number;
  smartArtCount: number;
  commentCount: number;
  totalImagesFound: number;
  extractedImages: number;
  resizedImages: number;
  convertedImages: number;
  skippedImages: number;
}

export interface ParsedPptxContent {
  slideCount: number;
  slides: ParsedPptxSlide[];
  structuredMarkdown: string;
  images: PptxSlideImage[];
  stats: PptxParseStats;
}

type OrderedNode = Record<string, unknown>;

// Preserves exact document order so mixed a:r, a:br, a:fld, and m:oMath stay intact
const orderedXmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  preserveOrder: true,
  trimValues: false,
  parseTagValue: false,
  parseAttributeValue: false,
  processEntities: true,
  htmlEntities: true,
});

// Flat parser used for simple .rels / presentation.xml lookups
const flatXmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  preserveOrder: false,
  trimValues: false,
  parseTagValue: false,
  parseAttributeValue: false,
});

function asArray<T>(val: T | T[] | undefined | null): T[] {
  if (val === undefined || val === null) return [];
  return Array.isArray(val) ? val : [val];
}

function getTagName(node: OrderedNode): string | null {
  for (const key of Object.keys(node)) {
    if (key !== ':@' && key !== '#text' && !key.startsWith('?')) {
      return key;
    }
  }
  return null;
}

function localName(tag: string): string {
  const idx = tag.indexOf(':');
  return idx >= 0 ? tag.slice(idx + 1) : tag;
}

function getChildren(node: OrderedNode, tag: string): OrderedNode[] {
  const val = node[tag];
  return Array.isArray(val) ? (val as OrderedNode[]) : [];
}

function getAttrs(node: OrderedNode): Record<string, string> {
  const raw = node[':@'];
  return raw && typeof raw === 'object' ? (raw as Record<string, string>) : {};
}

function extractRawText(nodes: OrderedNode[]): string {
  let out = '';
  for (const n of nodes) {
    if ('#text' in n && n['#text'] !== undefined && n['#text'] !== null) {
      out += String(n['#text']);
    }
    const tag = getTagName(n);
    if (tag) {
      out += extractRawText(getChildren(n, tag));
    }
  }
  return out;
}

/**
 * Extracts readable mathematical expression text from Office Math (OMML) nodes
 * such as fractions (m:f), superscripts (m:sSup), subscripts (m:sSub), radicals (m:rad).
 */
function extractMathText(nodes: OrderedNode[]): string {
  const parts: string[] = [];
  for (const n of nodes) {
    if ('#text' in n && n['#text'] !== undefined) {
      parts.push(String(n['#text']));
      continue;
    }
    const tag = getTagName(n);
    if (!tag) continue;
    const ln = localName(tag);
    const children = getChildren(n, tag);

    if (ln === 't') {
      parts.push(extractRawText(children));
    } else if (ln === 'f') {
      // Fraction: m:num / m:den
      let num = '';
      let den = '';
      for (const ch of children) {
        const ct = getTagName(ch);
        if (!ct) continue;
        const cln = localName(ct);
        if (cln === 'num') num = extractMathText(getChildren(ch, ct)).trim();
        else if (cln === 'den') den = extractMathText(getChildren(ch, ct)).trim();
      }
      if (num || den) parts.push(`(${num}/${den})`);
    } else if (ln === 'sSup') {
      let base = '';
      let sup = '';
      for (const ch of children) {
        const ct = getTagName(ch);
        if (!ct) continue;
        const cln = localName(ct);
        if (cln === 'e') base = extractMathText(getChildren(ch, ct)).trim();
        else if (cln === 'sup') sup = extractMathText(getChildren(ch, ct)).trim();
      }
      parts.push(sup ? `${base}^${sup}` : base);
    } else if (ln === 'sSub') {
      let base = '';
      let sub = '';
      for (const ch of children) {
        const ct = getTagName(ch);
        if (!ct) continue;
        const cln = localName(ct);
        if (cln === 'e') base = extractMathText(getChildren(ch, ct)).trim();
        else if (cln === 'sub') sub = extractMathText(getChildren(ch, ct)).trim();
      }
      parts.push(sub ? `${base}_${sub}` : base);
    } else if (ln === 'sSubSup') {
      let base = '';
      let sub = '';
      let sup = '';
      for (const ch of children) {
        const ct = getTagName(ch);
        if (!ct) continue;
        const cln = localName(ct);
        if (cln === 'e') base = extractMathText(getChildren(ch, ct)).trim();
        else if (cln === 'sub') sub = extractMathText(getChildren(ch, ct)).trim();
        else if (cln === 'sup') sup = extractMathText(getChildren(ch, ct)).trim();
      }
      parts.push(`${base}${sub ? `_${sub}` : ''}${sup ? `^${sup}` : ''}`);
    } else if (ln === 'rad') {
      let deg = '';
      let expr = '';
      for (const ch of children) {
        const ct = getTagName(ch);
        if (!ct) continue;
        const cln = localName(ct);
        if (cln === 'deg') deg = extractMathText(getChildren(ch, ct)).trim();
        else if (cln === 'e') expr = extractMathText(getChildren(ch, ct)).trim();
      }
      parts.push(deg ? `${deg}√(${expr})` : `√(${expr})`);
    } else if (ln === 'rPr' || ln === 'ctrlPr' || ln === 'fPr' || ln === 'radPr') {
      // Skip formatting properties
    } else {
      parts.push(extractMathText(children));
    }
  }
  return parts.join('');
}

/**
 * Extracts lines from a single `<a:p>` paragraph in exact inline order.
 * Splits on `<a:br/>` soft line breaks so multi-line bullets don't glue together.
 */
function extractParagraphLines(pChildren: OrderedNode[]): string[] {
  let lvl = 0;
  let bulletChar = '';
  let isAutoNum = false;
  let current = '';
  const subLines: string[] = [];

  const flushSub = () => {
    const cleaned = current.replace(/[ \t\u00A0]+/g, ' ').trim();
    if (cleaned) subLines.push(cleaned);
    current = '';
  };

  const walkInline = (nodes: OrderedNode[]) => {
    for (const n of nodes) {
      const tag = getTagName(n);
      if (!tag) continue;
      const ln = localName(tag);
      const children = getChildren(n, tag);
      const attrs = getAttrs(n);

      if (ln === 'pPr') {
        if (attrs['@_lvl']) {
          const parsedLvl = Number(attrs['@_lvl']);
          if (Number.isFinite(parsedLvl) && parsedLvl >= 0) lvl = parsedLvl;
        }
        for (const pChild of children) {
          const pt = getTagName(pChild);
          if (!pt) continue;
          const pln = localName(pt);
          const pattrs = getAttrs(pChild);
          if (pln === 'buChar' && pattrs['@_char']) {
            bulletChar = pattrs['@_char'];
          } else if (pln === 'buAutoNum') {
            isAutoNum = true;
          }
        }
      } else if (ln === 'r') {
        for (const rChild of children) {
          const rt = getTagName(rChild);
          if (!rt) continue;
          const rln = localName(rt);
          if (rln === 't') {
            current += extractRawText(getChildren(rChild, rt));
          } else if (rln === 'br') {
            flushSub();
          } else if (rln === 'tab') {
            current += ' ';
          }
        }
      } else if (ln === 'br') {
        flushSub();
      } else if (ln === 'tab') {
        current += ' ';
      } else if (ln === 'fld') {
        // Ignore bare slide number fields (<a:fld type="slidenum">)
        if ((attrs['@_type'] || '').toLowerCase() === 'slidenum') continue;
        for (const fChild of children) {
          const ft = getTagName(fChild);
          if (ft && localName(ft) === 't') {
            current += extractRawText(getChildren(fChild, ft));
          }
        }
      } else if (ln === 't') {
        current += extractRawText(children);
      } else if (ln === 'oMath' || ln === 'oMathPara' || ln === 'm') {
        const math = extractMathText(children).replace(/\s+/g, ' ').trim();
        if (math) {
          if (current && !current.endsWith(' ')) current += ' ';
          current += math;
        }
      } else if (ln === 'AlternateContent') {
        // Prefer mc:Choice if it yields text, else mc:Fallback (avoids duplicate text!)
        const beforeLen = current.length + subLines.length;
        const choiceNode = children.find((c) => {
          const ct = getTagName(c);
          return ct && localName(ct) === 'Choice';
        });
        if (choiceNode) {
          const ct = getTagName(choiceNode)!;
          walkInline(getChildren(choiceNode, ct));
        }
        if (current.length + subLines.length === beforeLen) {
          const fbNode = children.find((c) => {
            const ct = getTagName(c);
            return ct && localName(ct) === 'Fallback';
          });
          if (fbNode) {
            const ft = getTagName(fbNode)!;
            walkInline(getChildren(fbNode, ft));
          }
        }
      } else if (ln !== 'endParaRPr' && ln !== 'rPr') {
        walkInline(children);
      }
    }
  };

  walkInline(pChildren);
  flushSub();

  if (subLines.length === 0) return [];
  const indent = lvl > 0 ? '  '.repeat(Math.min(lvl, 5)) : '';
  const prefix =
    lvl > 0
      ? `${indent}- `
      : bulletChar && !/^[•\-–—*▸►▪▫○●]$/.test(subLines[0][0] || '')
      ? '- '
      : isAutoNum
      ? '- '
      : '';

  return subLines.map((line, i) => (i === 0 ? `${prefix}${line}` : `${indent}${line}`));
}

/**
 * Recursively collects all paragraph lines from any ordered XML subtree,
 * respecting AlternateContent (Choice vs Fallback) without double-counting.
 */
function collectOrderedParagraphs(nodes: OrderedNode[], out: string[], skipTables = false): void {
  for (const n of nodes) {
    const tag = getTagName(n);
    if (!tag) continue;
    const ln = localName(tag);
    const children = getChildren(n, tag);

    if (skipTables && ln === 'tbl') continue;

    if (ln === 'p') {
      const lines = extractParagraphLines(children);
      if (lines.length > 0) out.push(...lines);
      continue;
    }

    if (ln === 'AlternateContent') {
      const before = out.length;
      const choiceNode = children.find((c) => {
        const ct = getTagName(c);
        return ct && localName(ct) === 'Choice';
      });
      if (choiceNode) {
        const ct = getTagName(choiceNode)!;
        collectOrderedParagraphs(getChildren(choiceNode, ct), out, skipTables);
      }
      if (out.length === before) {
        const fbNode = children.find((c) => {
          const ct = getTagName(c);
          return ct && localName(ct) === 'Fallback';
        });
        if (fbNode) {
          const ft = getTagName(fbNode)!;
          collectOrderedParagraphs(getChildren(fbNode, ft), out, skipTables);
        }
      }
      continue;
    }

    // Handle bare OMML math outside <a:p>
    if (ln === 'oMathPara' || ln === 'oMath') {
      const math = extractMathText(children).replace(/\s+/g, ' ').trim();
      if (math) out.push(math);
      continue;
    }

    collectOrderedParagraphs(children, out, skipTables);
  }
}

/**
 * Extracts Markdown tables from any `<a:tbl>` nodes in exact row/cell order.
 */
function extractOrderedTables(nodes: OrderedNode[], tables: string[]): void {
  for (const n of nodes) {
    const tag = getTagName(n);
    if (!tag) continue;
    const ln = localName(tag);
    const children = getChildren(n, tag);

    if (ln === 'tbl') {
      const rowStrings: string[] = [];
      let maxCols = 1;
      const parsedRows: string[][] = [];

      for (const ch of children) {
        const ct = getTagName(ch);
        if (!ct || localName(ct) !== 'tr') continue;
        const cells: string[] = [];
        for (const trCh of getChildren(ch, ct)) {
          const cellTag = getTagName(trCh);
          if (!cellTag || localName(cellTag) !== 'tc') continue;
          const cellAttrs = getAttrs(trCh);
          // Skip horizontal/vertical merge continuation phantom cells if empty
          const cellLines: string[] = [];
          collectOrderedParagraphs(getChildren(trCh, cellTag), cellLines, true);
          const joined = cellLines.join(' ; ').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();
          if ((cellAttrs['@_hMerge'] === '1' || cellAttrs['@_vMerge'] === '1') && !joined) {
            cells.push('″');
          } else {
            cells.push(joined);
          }
        }
        if (cells.some((c) => c && c !== '″')) {
          parsedRows.push(cells);
          if (cells.length > maxCols) maxCols = cells.length;
        }
      }

      for (const row of parsedRows) {
        while (row.length < maxCols) row.push('');
        rowStrings.push(`| ${row.join(' | ')} |`);
      }

      if (rowStrings.length > 0) {
        const headerSep = `| ${Array(maxCols).fill('---').join(' | ')} |`;
        if (rowStrings.length > 1) {
          tables.push([rowStrings[0], headerSep, ...rowStrings.slice(1)].join('\n'));
        } else {
          tables.push(rowStrings[0]);
        }
      }
      continue;
    }

    if (ln === 'AlternateContent') {
      const before = tables.length;
      const choiceNode = children.find((c) => {
        const ct = getTagName(c);
        return ct && localName(ct) === 'Choice';
      });
      if (choiceNode) {
        const ct = getTagName(choiceNode)!;
        extractOrderedTables(getChildren(choiceNode, ct), tables);
      }
      if (tables.length === before) {
        const fbNode = children.find((c) => {
          const ct = getTagName(c);
          return ct && localName(ct) === 'Fallback';
        });
        if (fbNode) {
          const ft = getTagName(fbNode)!;
          extractOrderedTables(getChildren(fbNode, ft), tables);
        }
      }
      continue;
    }

    extractOrderedTables(children, tables);
  }
}

/**
 * Finds placeholder type (title, ctrTitle, subTitle, sldNum, ftr, dt, etc.) inside a `p:sp` shape.
 */
function getShapePlaceholderType(spChildren: OrderedNode[]): string {
  for (const ch of spChildren) {
    const tag = getTagName(ch);
    if (!tag || localName(tag) !== 'nvSpPr') continue;
    for (const nv of getChildren(ch, tag)) {
      const nvt = getTagName(nv);
      if (!nvt || localName(nvt) !== 'nvPr') continue;
      for (const pr of getChildren(nv, nvt)) {
        const prt = getTagName(pr);
        if (prt && localName(prt) === 'ph') {
          return (getAttrs(pr)['@_type'] || '').toLowerCase();
        }
      }
    }
  }
  return '';
}

/**
 * Extracts human-readable chart titles, series names, category labels, and values from ppt/charts/chart*.xml.
 */
function extractChartSummary(chartXmlStr: string): string {
  try {
    const parsed = orderedXmlParser.parse(chartXmlStr) as OrderedNode[];
    const lines: string[] = [];

    const findCharts = (nodes: OrderedNode[]) => {
      for (const n of nodes) {
        const tag = getTagName(n);
        if (!tag) continue;
        const ln = localName(tag);
        const children = getChildren(n, tag);

        if (ln === 'title') {
          const tLines: string[] = [];
          collectOrderedParagraphs(children, tLines);
          if (tLines.length > 0) lines.push(`Titre graphique : ${tLines.join(' ')}`);
        } else if (ln === 'ser') {
          let seriesName = '';
          const cats: string[] = [];
          const vals: string[] = [];

          const walkSer = (sNodes: OrderedNode[]) => {
            for (const sn of sNodes) {
              const st = getTagName(sn);
              if (!st) continue;
              const sln = localName(st);
              const sCh = getChildren(sn, st);
              if (sln === 'tx') {
                const txt = extractChartValues(sCh);
                if (txt.length > 0) seriesName = txt.join(' ');
              } else if (sln === 'cat' || sln === 'xVal') {
                cats.push(...extractChartValues(sCh));
              } else if (sln === 'val' || sln === 'yVal') {
                vals.push(...extractChartValues(sCh));
              }
            }
          };
          walkSer(children);

          if (vals.length > 0 || cats.length > 0) {
            const count = Math.max(cats.length, vals.length);
            const pairs: string[] = [];
            for (let i = 0; i < Math.min(count, 40); i++) {
              const c = cats[i] ?? `#${i + 1}`;
              const v = vals[i] ?? '';
              pairs.push(v ? `${c}: ${v}` : c);
            }
            lines.push(`- ${seriesName || 'Série'} : ${pairs.join(' | ')}`);
          }
        } else {
          findCharts(children);
        }
      }
    };

    findCharts(parsed);
    return lines.join('\n').trim();
  } catch {
    return '';
  }
}

function extractChartValues(nodes: OrderedNode[]): string[] {
  const vals: string[] = [];
  const walk = (ns: OrderedNode[]) => {
    for (const n of ns) {
      const tag = getTagName(n);
      if (!tag) continue;
      const ln = localName(tag);
      const ch = getChildren(n, tag);
      if (ln === 'v') {
        const txt = extractRawText(ch).trim();
        if (txt) vals.push(txt);
      } else if (ln !== 'f') {
        // skip Excel formula reference string (c:f like Sheet1!$A$2:$A$5)
        walk(ch);
      }
    }
  };
  walk(nodes);
  return vals;
}

/**
 * Extracts slide comments from ppt/comments/comment*.xml.
 */
function extractComments(commentXmlStr: string): string[] {
  try {
    const parsed = orderedXmlParser.parse(commentXmlStr) as OrderedNode[];
    const comments: string[] = [];
    const walk = (nodes: OrderedNode[]) => {
      for (const n of nodes) {
        const tag = getTagName(n);
        if (!tag) continue;
        const ln = localName(tag);
        const ch = getChildren(n, tag);
        if (ln === 'text') {
          const txt = extractRawText(ch).replace(/\s+/g, ' ').trim();
          if (txt) comments.push(txt);
        } else {
          walk(ch);
        }
      }
    };
    walk(parsed);
    return comments;
  } catch {
    return [];
  }
}

function getDirectGeminiMime(ext: string): string | null {
  switch (ext.toLowerCase()) {
    case 'png':
      return 'image/png';
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'webp':
      return 'image/webp';
    case 'gif':
      return 'image/gif';
    default:
      return null;
  }
}

function getConvertibleInputFormat(ext: string): string | null {
  switch (ext.toLowerCase()) {
    case 'png':
      return 'png';
    case 'jpg':
    case 'jpeg':
      return 'jpeg';
    case 'webp':
      return 'webp';
    case 'gif':
      return 'gif';
    case 'bmp':
    case 'dib':
      return 'bmp';
    case 'tif':
    case 'tiff':
      return 'tiff';
    case 'emf':
      return 'emf';
    case 'wmf':
      return 'wmf';
    case 'heic':
      return 'heic';
    case 'avif':
      return 'avif';
    default:
      return null;
  }
}

function runImageMagickConvert(inputBuf: Buffer, inputFormat: string): Promise<Buffer | null> {
  const inputSpec = inputFormat === 'emf' || inputFormat === 'wmf' ? `${inputFormat}:-[0]` : '-[0]';
  return new Promise((resolve) => {
    const child = execFile(
      'convert',
      [
        inputSpec,
        '-auto-orient',
        '-background',
        'white',
        '-alpha',
        'remove',
        '-alpha',
        'off',
        '-resize',
        '1600x1600>',
        '-strip',
        '-quality',
        '84',
        'jpeg:-',
      ],
      {
        encoding: 'buffer',
        timeout: 6000,
        maxBuffer: 8 * 1024 * 1024,
      },
      (err, stdout) => {
        if (err || !stdout || stdout.length < 512) {
          resolve(null);
          return;
        }
        resolve(stdout);
      }
    );
    child.stdin?.on('error', () => {
      // Ignore EPIPE if ImageMagick rejects unsupported format early
    });
    child.stdin?.end(inputBuf);
  });
}

/**
 * Properly resolves OOXML relationship targets against ZIP root:
 * - Leading `/` targets (used by Canva, WPS, Keynote, Google Slides, Android PowerPoint)
 *   are ROOT-RELATIVE (e.g. `/ppt/media/image1.png` -> `ppt/media/image1.png`), NOT appended to baseFolder!
 * - Relative targets (`../media/image1.png`) are resolved against `baseFolder`.
 */
function resolveZipTarget(baseFolder: string, rawTarget: string): string {
  let target = rawTarget.trim().replace(/\\/g, '/');
  try {
    target = decodeURIComponent(target);
  } catch {
    // Keep original if malformed percent sequence
  }
  const isRootRelative = target.startsWith('/');
  const clean = target.replace(/^\/+/, '');
  const baseParts = isRootRelative || !baseFolder ? [] : baseFolder.split('/').filter(Boolean);
  const parts = baseParts.concat(clean.split('/'));
  const resolved: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') resolved.pop();
    else resolved.push(part);
  }
  return resolved.join('/');
}

/**
 * Deduplicates consecutive/exact repeated lines (e.g. SmartArt drawing fallback repeating diagramData).
 */
function dedupeLines(lines: string[], against?: Set<string>): string[] {
  const seen = against ?? new Set<string>();
  const out: string[] = [];
  for (const raw of lines) {
    const key = raw.replace(/^[\s\-•]+/, '').replace(/\s+/g, ' ').trim().toLowerCase();
    if (!key) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(raw);
  }
  return out;
}

export async function parsePptxRich(buffer: Buffer): Promise<ParsedPptxContent> {
  // Detect legacy Office 97-2003 binary .ppt (OLE compound document) renamed to .pptx
  if (
    buffer.length >= 8 &&
    buffer[0] === 0xd0 &&
    buffer[1] === 0xcf &&
    buffer[2] === 0x11 &&
    buffer[3] === 0xe0
  ) {
    throw new Error(
      'هاد الملف بصيغة PowerPoint قديمة (.ppt) ماشي .pptx حقيقية. افتحو فـ PowerPoint أو Google Slides ودير Enregistrer sous (.pptx أو .pdf) وعاود رفعو.'
    );
  }

  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(buffer);
  } catch {
    throw new Error(
      'تعذر فتح ملف PPTX (الملف تالف أو محمي بكلمة سر أو ماشي بصيغة .pptx). جرب تحفظو كـ PDF أو تعاود تصديرو كـ .pptx.'
    );
  }

  // Case-insensitive ZIP lookup table (handles Image1.PNG vs image1.png across exporters)
  const zipIndex = new Map<string, JSZip.JSZipObject>();
  for (const [entryPath, entryObj] of Object.entries(zip.files)) {
    if (!entryObj.dir) {
      zipIndex.set(entryPath.toLowerCase(), entryObj);
    }
  }
  const getZipFile = (targetPath: string): JSZip.JSZipObject | null => {
    return zip.file(targetPath) || zipIndex.get(targetPath.toLowerCase()) || null;
  };

  // Determine exact slide order via presentation.xml + presentation.xml.rels
  let orderedSlidePaths: string[] = [];
  const presFile = getZipFile('ppt/presentation.xml');
  const presRelsFile = getZipFile('ppt/_rels/presentation.xml.rels');

  if (presFile && presRelsFile) {
    try {
      const presXml = flatXmlParser.parse(await presFile.async('text'));
      const relsXml = flatXmlParser.parse(await presRelsFile.async('text'));
      const relMap = new Map<string, string>();
      for (const rel of asArray(relsXml?.Relationships?.Relationship)) {
        const r = rel as Record<string, string>;
        if (r['@_Id'] && r['@_Target']) {
          relMap.set(r['@_Id'], resolveZipTarget('ppt', r['@_Target']));
        }
      }
      const sldIds = asArray(presXml?.['p:presentation']?.['p:sldIdLst']?.['p:sldId']);
      for (const sld of sldIds) {
        const sRec = sld as Record<string, string>;
        const rId = sRec['@_r:id'] || sRec['@_id'];
        const target = rId ? relMap.get(rId) : undefined;
        const found = target ? getZipFile(target) : null;
        if (found) {
          orderedSlidePaths.push(found.name);
        }
      }
    } catch {
      orderedSlidePaths = [];
    }
  }

  // Sweep all ppt/slides/slide*.xml files so no valid slide is ever missed
  const allSlideFiles = Object.keys(zip.files)
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
    .sort((a, b) => {
      const na = Number(a.match(/slide(\d+)\.xml/i)?.[1] ?? 0);
      const nb = Number(b.match(/slide(\d+)\.xml/i)?.[1] ?? 0);
      return na - nb;
    });

  if (orderedSlidePaths.length === 0) {
    orderedSlidePaths = allSlideFiles;
  } else {
    const includedLower = new Set(orderedSlidePaths.map((p) => p.toLowerCase()));
    for (const extra of allSlideFiles) {
      if (!includedLower.has(extra.toLowerCase())) {
        orderedSlidePaths.push(extra);
        includedLower.add(extra.toLowerCase());
      }
    }
  }

  if (orderedSlidePaths.length === 0) {
    throw new Error(
      'ملف PPTX فارغ أو ما فيهش شرائح قابلة للقراءة. تأكد من الملف أو حولو لـ PDF وعاود جرب.'
    );
  }

  const MAX_IMAGES = 90;
  const MAX_TOTAL_IMAGE_BYTES = 28 * 1024 * 1024;
  const RESIZE_THRESHOLD_BYTES = 950 * 1024; // Compress single images > 950KB so later slides never lose diagrams
  const MIN_IMAGE_BYTES = 1200; // Keep small formula/label PNGs while ignoring 1px spacers

  let totalImageBytes = 0;
  let totalImagesFound = 0;
  let resizedImages = 0;
  let convertedImages = 0;
  let skippedImages = 0;
  let tableCount = 0;
  let notesCount = 0;
  let chartCount = 0;
  let smartArtCount = 0;
  let commentCount = 0;

  // Map canonical lowercase media path -> first slideNumber where image was extracted
  const extractedMediaSlide = new Map<string, { slideNum: number; name: string }>();
  const allImages: PptxSlideImage[] = [];
  const parsedSlides: ParsedPptxSlide[] = [];

  const maybeExtractImage = async (
    resolvedPath: string,
    slideNum: number,
    slideImages: PptxSlideImage[],
    sharedImageNotes: string[]
  ) => {
    const imgFile = getZipFile(resolvedPath);
    if (!imgFile) return;

    const key = imgFile.name.toLowerCase();
    const prev = extractedMediaSlide.get(key);
    if (prev) {
      if (prev.slideNum !== slideNum) {
        sharedImageNotes.push(prev.name);
      }
      return;
    }

    totalImagesFound += 1;

    if (allImages.length >= MAX_IMAGES) {
      skippedImages += 1;
      return;
    }

    const ext = (imgFile.name.split('.').pop() ?? '').toLowerCase();
    const directMime = getDirectGeminiMime(ext);
    const convertibleFmt = getConvertibleInputFormat(ext);

    if (!directMime && !convertibleFmt) {
      skippedImages += 1;
      return;
    }

    const rawBuf = await imgFile.async('nodebuffer');
    if (rawBuf.byteLength < MIN_IMAGE_BYTES) {
      // Tiny spacer / bullet icon
      return;
    }

    let finalBuf: Buffer = rawBuf;
    let finalMime = directMime || 'image/jpeg';

    if (!directMime && convertibleFmt) {
      // Convert BMP / TIFF / EMF / WMF to JPEG so Gemini can read schemas inside old Office PPTX decks
      const converted = await runImageMagickConvert(rawBuf, convertibleFmt);
      if (!converted) {
        skippedImages += 1;
        return;
      }
      finalBuf = converted;
      finalMime = 'image/jpeg';
      convertedImages += 1;
    } else if (rawBuf.byteLength > RESIZE_THRESHOLD_BYTES && convertibleFmt) {
      // Gently downscale oversized images (>950KB) to keep every diagram across 50-100 slides under budget
      const resized = await runImageMagickConvert(rawBuf, convertibleFmt);
      if (resized && resized.byteLength < rawBuf.byteLength * 0.85) {
        finalBuf = resized;
        finalMime = 'image/jpeg';
        resizedImages += 1;
      }
    }

    if (totalImageBytes + finalBuf.byteLength > MAX_TOTAL_IMAGE_BYTES) {
      skippedImages += 1;
      return;
    }

    const fileName = imgFile.name.split('/').pop() ?? `slide_${slideNum}_img`;
    const imgObj: PptxSlideImage = {
      slideNumber: slideNum,
      mimeType: finalMime,
      base64: finalBuf.toString('base64'),
      byteLength: finalBuf.byteLength,
      name: fileName,
    };

    extractedMediaSlide.set(key, { slideNum, name: fileName });
    totalImageBytes += finalBuf.byteLength;
    slideImages.push(imgObj);
    allImages.push(imgObj);
  };

  for (let idx = 0; idx < orderedSlidePaths.length; idx++) {
    const slidePath = orderedSlidePaths[idx];
    const slideNum = idx + 1;
    const slideFile = getZipFile(slidePath);
    if (!slideFile) continue;

    const slideXmlStr = await slideFile.async('text');
    const slideOrdered = orderedXmlParser.parse(slideXmlStr) as OrderedNode[];

    let isHidden = false;
    const sldNode = slideOrdered.find((n) => {
      const t = getTagName(n);
      return t && localName(t) === 'sld';
    });
    if (sldNode) {
      const attrs = getAttrs(sldNode);
      if (attrs['@_show'] === '0' || attrs['@_show'] === 'false') {
        isHidden = true;
      }
    }

    const titleLines: string[] = [];
    const subtitleLines: string[] = [];
    const bodyLines: string[] = [];
    const tableBlocks: string[] = [];

    // Locate p:spTree inside p:sld -> p:cSld
    let spTreeChildren: OrderedNode[] = [];
    if (sldNode) {
      const sldTag = getTagName(sldNode)!;
      for (const ch of getChildren(sldNode, sldTag)) {
        const ct = getTagName(ch);
        if (ct && localName(ct) === 'cSld') {
          for (const cCh of getChildren(ch, ct)) {
            const cct = getTagName(cCh);
            if (cct && localName(cct) === 'spTree') {
              spTreeChildren = getChildren(cCh, cct);
            }
          }
        }
      }
    }

    const walkShapeTree = (nodes: OrderedNode[]) => {
      for (const n of nodes) {
        const tag = getTagName(n);
        if (!tag) continue;
        const ln = localName(tag);
        const children = getChildren(n, tag);

        if (ln === 'sp') {
          const phType = getShapePlaceholderType(children);
          // Skip bare slide number placeholders
          if (phType === 'sldnum') continue;
          const lines: string[] = [];
          collectOrderedParagraphs(children, lines, true);
          if (lines.length === 0) continue;

          if (phType === 'title' || phType === 'ctrtitle') {
            titleLines.push(...lines);
          } else if (phType === 'subtitle') {
            subtitleLines.push(...lines);
          } else if (phType === 'ftr' || phType === 'dt') {
            // Keep footer/date only if substantive (> 4 chars)
            const substantive = lines.filter((l) => l.length > 4);
            if (substantive.length > 0) bodyLines.push(...substantive);
          } else {
            bodyLines.push(...lines);
          }
        } else if (ln === 'grpSp' || ln === 'spTree') {
          walkShapeTree(children);
        } else if (ln === 'cxnSp') {
          // Connector arrow labels (often used in medical/bio pathways)
          const lines: string[] = [];
          collectOrderedParagraphs(children, lines, true);
          if (lines.length > 0) bodyLines.push(...lines);
        } else if (ln === 'graphicFrame') {
          extractOrderedTables(children, tableBlocks);
          // Also capture any non-table inline paragraphs inside graphicFrame
          const extraLines: string[] = [];
          collectOrderedParagraphs(children, extraLines, true);
          if (extraLines.length > 0) bodyLines.push(...extraLines);
        } else if (ln === 'AlternateContent') {
          const beforeTotal = titleLines.length + bodyLines.length + tableBlocks.length;
          const choiceNode = children.find((c) => {
            const ct = getTagName(c);
            return ct && localName(ct) === 'Choice';
          });
          if (choiceNode) {
            const ct = getTagName(choiceNode)!;
            walkShapeTree(getChildren(choiceNode, ct));
          }
          if (titleLines.length + bodyLines.length + tableBlocks.length === beforeTotal) {
            const fbNode = children.find((c) => {
              const ct = getTagName(c);
              return ct && localName(ct) === 'Fallback';
            });
            if (fbNode) {
              const ft = getTagName(fbNode)!;
              walkShapeTree(getChildren(fbNode, ft));
            }
          }
        } else if (ln !== 'nvGrpSpPr' && ln !== 'grpSpPr' && ln !== 'pic') {
          // Catch any custom container shapes (e.g. wps:wsp, a14:m math containers)
          const extraLines: string[] = [];
          collectOrderedParagraphs(children, extraLines, true);
          if (extraLines.length > 0) bodyLines.push(...extraLines);
        }
      }
    };

    if (spTreeChildren.length > 0) {
      walkShapeTree(spTreeChildren);
    } else {
      // Fallback sweep across entire slide XML if non-standard structure
      collectOrderedParagraphs(slideOrdered, bodyLines, true);
      extractOrderedTables(slideOrdered, tableBlocks);
    }

    tableCount += tableBlocks.length;

    // Inspect slide relationships: speaker notes, SmartArt (data + drawing + SmartArt images), charts, comments, images
    const slideDir = slidePath.includes('/') ? slidePath.slice(0, slidePath.lastIndexOf('/')) : 'ppt/slides';
    const slideFileName = slidePath.split('/').pop()!;
    const slideRelsPath = `${slideDir}/_rels/${slideFileName}.rels`;

    const notesLines: string[] = [];
    const diagramLines: string[] = [];
    const diagramSeen = new Set<string>();
    const chartBlocks: string[] = [];
    const commentLines: string[] = [];
    const slideImages: PptxSlideImage[] = [];
    const sharedImageNotes: string[] = [];

    const relsZipFile = getZipFile(slideRelsPath);
    if (relsZipFile) {
      try {
        const relsObj = flatXmlParser.parse(await relsZipFile.async('text'));
        for (const rel of asArray(relsObj?.Relationships?.Relationship)) {
          const r = rel as Record<string, string>;
          const type = (r['@_Type'] ?? '').toLowerCase();
          const target = r['@_Target'] ?? '';
          const targetMode = (r['@_TargetMode'] ?? '').toLowerCase();
          if (!target || targetMode === 'external') continue;

          const resolvedPath = resolveZipTarget(slideDir, target);

          if (type.includes('/notesslide')) {
            const notesFile = getZipFile(resolvedPath);
            if (notesFile) {
              const notesOrdered = orderedXmlParser.parse(await notesFile.async('text')) as OrderedNode[];
              const rawNotes: string[] = [];
              collectOrderedParagraphs(notesOrdered, rawNotes);
              const cleanedNotes = rawNotes.filter((l) => l.trim() !== String(slideNum));
              if (cleanedNotes.length > 0) {
                notesLines.push(...cleanedNotes);
                notesCount += 1;
              }
            }
          } else if (type.includes('/diagramdata') || type.includes('/diagramdrawing')) {
            const diagFile = getZipFile(resolvedPath);
            if (diagFile) {
              const diagOrdered = orderedXmlParser.parse(await diagFile.async('text')) as OrderedNode[];
              const rawDiag: string[] = [];
              collectOrderedParagraphs(diagOrdered, rawDiag);
              const uniqueDiag = dedupeLines(rawDiag, diagramSeen);
              if (uniqueDiag.length > 0) {
                if (diagramLines.length === 0) smartArtCount += 1;
                diagramLines.push(...uniqueDiag);
              }
              // Check for images embedded inside SmartArt (e.g. anatomy photos inside SmartArt boxes!)
              const diagDir = diagFile.name.includes('/')
                ? diagFile.name.slice(0, diagFile.name.lastIndexOf('/'))
                : 'ppt/diagrams';
              const diagFileName = diagFile.name.split('/').pop()!;
              const diagRels = getZipFile(`${diagDir}/_rels/${diagFileName}.rels`);
              if (diagRels) {
                try {
                  const dRelsObj = flatXmlParser.parse(await diagRels.async('text'));
                  for (const dr of asArray(dRelsObj?.Relationships?.Relationship)) {
                    const drRec = dr as Record<string, string>;
                    if (
                      (drRec['@_Type'] ?? '').toLowerCase().includes('/image') &&
                      drRec['@_Target'] &&
                      (drRec['@_TargetMode'] ?? '').toLowerCase() !== 'external'
                    ) {
                      const dImgPath = resolveZipTarget(diagDir, drRec['@_Target']);
                      await maybeExtractImage(dImgPath, slideNum, slideImages, sharedImageNotes);
                    }
                  }
                } catch {
                  // Ignore malformed SmartArt rels
                }
              }
            }
          } else if (type.includes('/chart')) {
            const chartFile = getZipFile(resolvedPath);
            if (chartFile) {
              const summary = extractChartSummary(await chartFile.async('text'));
              if (summary) {
                chartBlocks.push(summary);
                chartCount += 1;
              }
            }
          } else if (type.includes('/comments')) {
            const cFile = getZipFile(resolvedPath);
            if (cFile) {
              const cs = extractComments(await cFile.async('text'));
              if (cs.length > 0) {
                commentLines.push(...cs);
                commentCount += cs.length;
              }
            }
          } else if (type.includes('/image')) {
            await maybeExtractImage(resolvedPath, slideNum, slideImages, sharedImageNotes);
          }
        }
      } catch {
        // Ignore malformed slide .rels
      }
    }

    const slideTitle = titleLines.join(' ').replace(/\s+/g, ' ').trim();
    const hiddenTag = isHidden ? ' [Diapositive masquée / bonus]' : '';
    const slideHeader = slideTitle
      ? `### Slide ${slideNum}: ${slideTitle}${hiddenTag}`
      : `### Slide ${slideNum}${hiddenTag}`;

    const slideParts: string[] = [slideHeader];
    if (subtitleLines.length > 0) {
      slideParts.push(`**Sous-titre :** ${subtitleLines.join(' ')}`);
    }
    if (bodyLines.length > 0) {
      slideParts.push(bodyLines.join('\n'));
    }
    if (tableBlocks.length > 0) {
      slideParts.push(`**Tableaux (Slide ${slideNum}) :**\n${tableBlocks.join('\n\n')}`);
    }
    if (diagramLines.length > 0) {
      slideParts.push(`**Schéma SmartArt (Slide ${slideNum}) :**\n${diagramLines.join('\n')}`);
    }
    if (chartBlocks.length > 0) {
      slideParts.push(`**Graphique / Données (Slide ${slideNum}) :**\n${chartBlocks.join('\n\n')}`);
    }
    if (notesLines.length > 0) {
      slideParts.push(`**Notes du professeur (Slide ${slideNum}) :**\n${notesLines.join('\n')}`);
    }
    if (commentLines.length > 0) {
      slideParts.push(`**Commentaires (Slide ${slideNum}) :**\n${commentLines.map((c) => `- ${c}`).join('\n')}`);
    }
    if (slideImages.length === 0 && bodyLines.length === 0 && tableBlocks.length === 0 && diagramLines.length === 0 && !slideTitle) {
      slideParts.push('*(Diapositive sans texte direct)*');
    }

    const markdown = slideParts.join('\n\n');
    parsedSlides.push({
      slideNumber: slideNum,
      title: slideTitle,
      isHidden,
      markdown,
      textChars: markdown.length,
      images: slideImages,
      sharedImageNotes,
    });
  }

  const structuredMarkdown = parsedSlides.map((s) => s.markdown).join('\n\n---\n\n');
  const totalChars = structuredMarkdown.length;
  const totalWords = structuredMarkdown
    .replace(/[#*|`\-_]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;

  return {
    slideCount: parsedSlides.length,
    slides: parsedSlides,
    structuredMarkdown,
    images: allImages,
    stats: {
      slideCount: parsedSlides.length,
      totalChars,
      totalWords,
      tableCount,
      notesCount,
      chartCount,
      smartArtCount,
      commentCount,
      totalImagesFound,
      extractedImages: allImages.length,
      resizedImages,
      convertedImages,
      skippedImages,
    },
  };
}

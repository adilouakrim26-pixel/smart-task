import type { DarijaLine, FrenchBlock, FrenchRun } from '../types/cahier';

const STARTS_WITH_NUMBERED_ITEM = /^(?:\d{1,2}\)\s+|\d{1,2}\.\s+(?=[A-ZÀ-ÖØ-Þ]))/;

function splitRunAtNumberMarkers(run: FrenchRun): FrenchRun[] {
  // Split right before inline "1) ", "2) ", "3) ", etc. (not inside "(1)")
  // or after sentence punctuation before "1. Majuscule".
  const splitter = /(?<=[\s.!?;:])(?<!\()(?=\d{1,2}\)\s+)|(?<=[.!?:]\s+)(?=\d{1,2}\.\s+[A-ZÀ-ÖØ-Þ])/g;
  const parts: string[] = [];
  let lastIdx = 0;

  for (const match of run.text.matchAll(splitter)) {
    const idx = match.index ?? 0;
    if (idx > lastIdx) {
      parts.push(run.text.slice(lastIdx, idx));
      lastIdx = idx;
    }
  }
  if (lastIdx < run.text.length) {
    parts.push(run.text.slice(lastIdx));
  }

  if (parts.length <= 1) {
    return [run];
  }

  return parts
    .filter((p) => p.length > 0)
    .map((p) => ({ text: p, color: run.color }));
}

export function splitInlineNumberedFrenchBlocks(blocks: FrenchBlock[]): FrenchBlock[] {
  const result: FrenchBlock[] = [];

  for (const block of blocks) {
    if (!block.runs || block.runs.length === 0) continue;

    // Merge adjacent identical-color runs first so split numbers across runs stay intact
    const mergedRuns: FrenchRun[] = [];
    for (const r of block.runs) {
      if (!r.text) continue;
      const last = mergedRuns[mergedRuns.length - 1];
      if (last && last.color === r.color) {
        last.text += r.text;
      } else {
        mergedRuns.push({ text: r.text, color: r.color });
      }
    }

    const splitRuns = mergedRuns.flatMap(splitRunAtNumberMarkers);
    let currentRuns: FrenchRun[] = [];

    const flushCurrent = () => {
      if (currentRuns.length === 0) return;
      const cleaned = currentRuns.map((r, i) => ({
        ...r,
        text:
          i === 0 && currentRuns.length === 1
            ? r.text.trim()
            : i === 0
            ? r.text.replace(/^\s+/, '')
            : i === currentRuns.length - 1
            ? r.text.replace(/\s+$/, '')
            : r.text,
      }));
      const nonEmpty = cleaned.filter((r) => r.text.length > 0);
      if (nonEmpty.length > 0) {
        result.push({ runs: nonEmpty });
      }
      currentRuns = [];
    };

    for (const run of splitRuns) {
      const trimmedStart = run.text.replace(/^\s+/, '');
      const hasCurrentText = currentRuns.some((r) => r.text.trim().length > 0);
      const prevCombined = currentRuns.map((r) => r.text).join('');
      const precededByOpenParen = prevCombined.trimEnd().endsWith('(');

      if (
        hasCurrentText &&
        !precededByOpenParen &&
        STARTS_WITH_NUMBERED_ITEM.test(trimmedStart)
      ) {
        flushCurrent();
        currentRuns.push({ text: trimmedStart, color: run.color });
      } else {
        currentRuns.push(run);
      }
    }

    flushCurrent();
  }

  return result;
}

export function splitInlineNumberedDarijaLines(lines: DarijaLine[]): DarijaLine[] {
  const result: DarijaLine[] = [];
  const darijaSplitter = /(?<=[.!؟؛:]\s+)(?=\d{1,2}(?:[).:\-]|\s)+[\u0600-\u06FFA-Za-z])/g;

  for (const line of lines) {
    const rawRuns = Array.isArray(line.runs)
      ? line.runs.filter((r) => typeof r?.text === 'string' && r.text.length > 0)
      : [];
    const text = (rawRuns.length > 0 ? rawRuns.map((r) => r.text).join('') : line.text || '').trim();
    if (!text) continue;

    const parts = text.split(darijaSplitter).map((p) => p.trim()).filter(Boolean);
    if (parts.length <= 1) {
      result.push({
        text,
        color: line.color,
        ...(rawRuns.length > 0 ? { runs: rawRuns } : {}),
      });
      continue;
    }

    if (rawRuns.length > 0) {
      // Slice runs proportionally along the exact matched part boundaries
      let cursor = 0;
      const flat = rawRuns.map((r) => ({ text: r.text, color: r.color }));
      let runIdx = 0;
      let runOffset = 0;
      const fullStr = flat.map((r) => r.text).join('');

      for (const part of parts) {
        const start = fullStr.indexOf(part, cursor);
        if (start < 0) {
          result.push({ text: part, color: line.color });
          continue;
        }
        const end = start + part.length;
        const partRuns: FrenchRun[] = [];
        let pos = 0;
        // Fast-forward from runIdx using exact offset tracking
        let curR = runIdx;
        let curOff = runOffset;
        pos = cursor;
        while (curR < flat.length && pos < start) {
          const avail = flat[curR].text.length - curOff;
          const need = start - pos;
          if (avail <= need) {
            pos += avail;
            curR += 1;
            curOff = 0;
          } else {
            curOff += need;
            pos = start;
          }
        }
        while (curR < flat.length && pos < end) {
          const avail = flat[curR].text.length - curOff;
          const take = Math.min(avail, end - pos);
          const slice = flat[curR].text.slice(curOff, curOff + take);
          if (slice) {
            const prev = partRuns[partRuns.length - 1];
            if (prev && prev.color === flat[curR].color) {
              prev.text += slice;
            } else {
              partRuns.push({ text: slice, color: flat[curR].color });
            }
          }
          pos += take;
          curOff += take;
          if (curOff >= flat[curR].text.length) {
            curR += 1;
            curOff = 0;
          }
        }
        cursor = end;
        runIdx = curR;
        runOffset = curOff;
        result.push({
          text: part,
          color: line.color,
          ...(partRuns.length > 0 ? { runs: partRuns } : {}),
        });
      }
      continue;
    }

    for (const part of parts) {
      result.push({
        text: part,
        color: line.color,
      });
    }
  }

  return result;
}

/**
 * Returns inline color runs for a Darija line:
 * - Uses explicit AI-generated `runs` whenever present.
 * - For legacy/plain blue lines without `runs`, applies unambiguous pen-style highlights:
 *   green = leading numbered subtitle ("1) ... : "),
 *   purple = parenthesized French scientific terms ("(Membrane plasmique)"),
 *   black = quantitative values/units ("36-38 ATP", "7,5 nm", "pH 4,5", "1838").
 */
export function getDarijaDisplayRuns(line: DarijaLine): FrenchRun[] {
  if (Array.isArray(line.runs) && line.runs.length > 0) {
    return line.runs.filter((r) => typeof r?.text === 'string' && r.text.length > 0);
  }
  const text = line.text || '';
  if (!text) return [];
  const baseColor = line.color || 'blue';
  if (baseColor !== 'blue') {
    return [{ text, color: baseColor }];
  }

  const runs: FrenchRun[] = [];
  let rest = text;

  const subMatch = rest.match(/^(?:[-•]\s*)?\d{1,2}[).:\-]\s+[^:؟!\n]{2,42}:\s*/);
  if (subMatch) {
    runs.push({ text: subMatch[0], color: 'green' });
    rest = rest.slice(subMatch[0].length);
  }

  const tokenRe =
    /(\([A-Za-zÀ-ÖØ-öø-ÿ0-9][^()]{1,48}\))|(«[^»]{2,42}»)|(\bpH\s*\d+(?:[.,–-]\d+)?\b|\b\d+(?:[.,–-]\d+)?\s*(?:%|µm|nm|mm|cm|mg|kg|ml|g\/L|mmol|ATP|mmHg|°C|kDa|[78]0S)\b|\b(?:1[6-9]\d{2}|20[0-2]\d)\b)/g;

  let lastIdx = 0;
  for (const m of rest.matchAll(tokenRe)) {
    const idx = m.index ?? 0;
    if (idx > lastIdx) {
      runs.push({ text: rest.slice(lastIdx, idx), color: 'blue' });
    }
    const matched = m[0];
    const tokColor = m[1] || m[2] ? 'purple' : 'black';
    runs.push({ text: matched, color: tokColor });
    lastIdx = idx + matched.length;
  }
  if (lastIdx < rest.length) {
    runs.push({ text: rest.slice(lastIdx), color: 'blue' });
  }

  return runs.length > 0 ? runs : [{ text, color: 'blue' }];
}

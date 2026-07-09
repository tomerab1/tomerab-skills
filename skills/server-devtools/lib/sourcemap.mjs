// Minimal source-map reader for resolving a source `file:line` to a generated
// (bundle) line:column, so breakpoints/logpoints can be set by source location.
// Zero-dep VLQ decode. Best-effort: Metro's dev bundle is one big generated file.

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const CHAR = {}; for (let i = 0; i < B64.length; i++) CHAR[B64[i]] = i;

/** Decode a base64-VLQ string into an array of integers. */
function decodeVLQ(str) {
  const out = []; let shift = 0, value = 0;
  for (const ch of str) {
    const d = CHAR[ch]; if (d === undefined) continue;
    const cont = d & 32, digit = d & 31;
    value += digit << shift;
    if (cont) { shift += 5; }
    else { const neg = value & 1; value >>= 1; out.push(neg ? -value : value); shift = 0; value = 0; }
  }
  return out;
}

/**
 * Parse a source-map JSON and build a reverse index: for each source file, a list
 * of { srcLine, genLine, genCol } sorted so we can find the first generated position
 * at or after a requested source line.
 */
export function indexSourceMap(map) {
  const sources = map.sources || [];
  const perSource = new Map(); // sourceIndex -> [{srcLine, genLine, genCol}]
  let genLine = 0, srcIdx = 0, srcLine = 0, srcCol = 0;
  for (const lineMappings of (map.mappings || '').split(';')) {
    let genCol = 0;
    for (const seg of lineMappings.split(',')) {
      if (!seg) continue;
      const f = decodeVLQ(seg);
      genCol += f[0];
      if (f.length >= 4) {
        srcIdx += f[1]; srcLine += f[2]; srcCol += f[3];
        let arr = perSource.get(srcIdx); if (!arr) perSource.set(srcIdx, arr = []);
        arr.push({ srcLine, genLine, genCol });
      }
    }
    genLine++;
  }
  return { sources, perSource };
}

/** Find sources whose path ends with the given suffix (e.g. "screens/Home.tsx"). */
export function matchSources(index, fileSuffix) {
  const norm = fileSuffix.replace(/^\.?\//, '');
  return index.sources
    .map((s, i) => ({ s, i }))
    .filter(({ s }) => s && s.replace(/\\/g, '/').endsWith(norm));
}

/**
 * Resolve source `fileSuffix:line` (1-based line) to generated { line, column } (0-based),
 * or null if unresolvable. Picks the closest mapping at or after the requested line.
 */
export function resolveToGenerated(index, fileSuffix, line1) {
  const wanted = line1 - 1; // source maps are 0-based
  const candidates = matchSources(index, fileSuffix);
  let best = null;
  for (const { i } of candidates) {
    const arr = index.perSource.get(i); if (!arr) continue;
    for (const m of arr) {
      if (m.srcLine < wanted) continue;
      if (!best || m.srcLine < best.srcLine || (m.srcLine === best.srcLine && m.genLine < best.genLine)) best = m;
    }
  }
  return best ? { line: best.genLine, column: best.genCol, matchedLine: best.srcLine + 1 } : null;
}

/** Fetch + parse a source map from a URL. Returns the parsed index or throws. */
export async function loadSourceMap(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`sourcemap ${res.status} @ ${url}`);
  const map = await res.json();
  return { index: indexSourceMap(map), sourceCount: (map.sources || []).length };
}

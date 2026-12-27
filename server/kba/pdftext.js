'use strict';
// Minimal PDF text reader for the tables of the KBA directories: yields the text cells of every page with their
// position (origin at the top left). Supports what these files use: object streams, FlateDecode, fonts with ToUnicode.
const zlib = require('zlib');

const inflate = b => zlib.inflateSync(b, { finishFlush: zlib.constants.Z_SYNC_FLUSH });

// ---- objects ----
function openPdf(buf) {
  if (buf.subarray(0, 5).toString('latin1') !== '%PDF-') throw new Error('Keine PDF-Datei');
  const s = buf.toString('latin1');
  const objs = new Map(); // number → { dict, data() }
  const re = /(?:^|[\r\n\s])(\d+)\s+\d+\s+obj\b/g;
  let m;
  while ((m = re.exec(s))) {
    const start = re.lastIndex;
    const end = s.indexOf('endobj', start); if (end < 0) break;
    let st = s.indexOf('stream', start);
    if (st < 0 || st > end) { objs.set(Number(m[1]), { dict: s.slice(start, end) }); re.lastIndex = end; continue; }
    const dict = s.slice(start, st);
    st += 6; if (s[st] === '\r') st++; if (s[st] === '\n') st++;
    const len = /\/Length\s+(\d+)(?!\s+\d+\s+R)/.exec(dict);
    const stop = len && /^\s*endstream/.test(s.substr(st + Number(len[1]), 14)) ? st + Number(len[1]) : s.indexOf('endstream', st);
    if (stop < 0) break;
    objs.set(Number(m[1]), { dict, roh: [st, stop] });
    re.lastIndex = stop;
  }
  const stream = o => { const b = buf.subarray(o.roh[0], o.roh[1]); return /\/FlateDecode/.test(o.dict) ? inflate(b) : b; };
  for (const o of [...objs.values()]) {
    if (!o.roh || !/\/Type\s*\/ObjStm/.test(o.dict)) continue;
    const t = stream(o).toString('latin1');
    const first = Number(/\/First\s+(\d+)/.exec(o.dict)[1]);
    const kopf = t.slice(0, first).trim().split(/\s+/).map(Number);
    for (let i = 0; i + 1 < kopf.length; i += 2) {
      if (!objs.has(kopf[i])) objs.set(kopf[i], { dict: t.slice(first + kopf[i + 1], i + 3 < kopf.length ? first + kopf[i + 3] : undefined) });
    }
  }
  return { objs, stream };
}
// text of the value behind a key of a dictionary ("<<…>>", "[…]", "12 0 R" …)
function wert(dict, key) {
  const m = new RegExp('/' + key + '(?![A-Za-z0-9])\\s*').exec(dict); if (!m) return null;
  const i = m.index + m[0].length;
  const paar = dict.startsWith('<<', i) ? ['<<', '>>'] : dict[i] === '[' ? ['[', ']'] : null;
  if (!paar) return (/^(\d+\s+\d+\s+R|\/?[^\s/<>[\]]+)/.exec(dict.slice(i)) || [null])[0];
  let tiefe = 0;
  for (let j = i; j < dict.length;) {
    if (dict.startsWith(paar[0], j)) { tiefe++; j += paar[0].length; } else if (dict.startsWith(paar[1], j)) { tiefe--; j += paar[1].length; if (!tiefe) return dict.slice(i, j); } else j++;
  }
  return null;
}
const refs = t => [...String(t || '').matchAll(/(\d+)\s+\d+\s+R/g)].map(m => Number(m[1]));

function seiten(pdf) {
  const { objs } = pdf; const out = [];
  const wurzel = [...objs.values()].find(o => /\/Type\s*\/Catalog/.test(o.dict));
  if (!wurzel) throw new Error('PDF ohne Seitenverzeichnis');
  const geh = (nr, erbe) => {
    const o = objs.get(nr); if (!o) return;
    const res = wert(o.dict, 'Resources') || erbe;
    if (/\/Type\s*\/Pages/.test(o.dict)) { for (const k of refs(wert(o.dict, 'Kids'))) geh(k, res); } else out.push({ dict: o.dict, res });
  };
  geh(refs(wert(wurzel.dict, 'Pages'))[0], null);
  return out;
}

// ---- fonts ----
function zuordnung(pdf, nr, cache) {
  if (cache.has(nr)) return cache.get(nr);
  const o = pdf.objs.get(nr); let map = null;
  const tu = o && refs(wert(o.dict, 'ToUnicode'))[0];
  if (tu && pdf.objs.get(tu)) {
    map = new Map(); const t = pdf.stream(pdf.objs.get(tu)).toString('latin1');
    const uni = x => String.fromCharCode(...(x.match(/.{4}/g) || []).map(y => parseInt(y, 16)));
    for (const b of t.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) for (const z of b[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g)) map.set(parseInt(z[1], 16), uni(z[2]));
    for (const b of t.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
      for (const z of b[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(?:<([0-9a-fA-F]+)>|\[([^\]]*)\])/g)) {
        const a = parseInt(z[1], 16), e = parseInt(z[2], 16);
        if (z[3]) for (let c = a; c <= e; c++) map.set(c, String.fromCharCode(parseInt(z[3], 16) + c - a));
        else [...z[4].matchAll(/<([0-9a-fA-F]+)>/g)].forEach((x, i) => map.set(a + i, uni(x[1])));
      }
    }
  }
  const f = { map, zwei: !!o && /\/Type0/.test(o.dict) };
  cache.set(nr, f); return f;
}
const ESC = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' };
const literal = t => t.replace(/\\(?:([0-7]{1,3})|\r?\n|([\s\S]))/g, (_, o, c) => o ? String.fromCharCode(parseInt(o, 8)) : c ? (ESC[c] || c) : '');
function text(raw, font) {
  let out = '';
  for (const m of raw.matchAll(/\(((?:\\[\s\S]|[^\\()])*)\)|<([0-9a-fA-F\s]*)>/g)) {
    const b = m[1] != null ? literal(m[1]) : Buffer.from(m[2].replace(/\s/g, ''), 'hex').toString('latin1');
    if (!font) { out += b; continue; }
    const n = font.zwei ? 2 : 1;
    for (let i = 0; i + n <= b.length; i += n) {
      const c = n === 2 ? b.charCodeAt(i) << 8 | b.charCodeAt(i + 1) : b.charCodeAt(i);
      out += font.map ? font.map.get(c) ?? '' : String.fromCharCode(c);
    }
  }
  return out;
}

// Generator: [{ x, y, t }] per page. Every cell of the tables is a separate block "1 0 0 1 x y cm BT … ET".
const BLOCK = /1 0 0 1 (-?[\d.]+) (-?[\d.]+) cm\s+BT\s+\/(\S+) -?[\d.]+ Tf((?:\((?:\\[\s\S]|[^\\()])*\)|(?!\bET\b)[\s\S])*?)\sET\b/g;
function* zellen(buf) {
  const pdf = openPdf(buf); const cache = new Map();
  const liste = seiten(pdf);
  for (let i = 0; i < liste.length; i++) {
    const s = liste[i];
    let res = s.res || ''; if (/^\d+\s+\d+\s+R$/.test(res)) res = (pdf.objs.get(refs(res)[0]) || { dict: '' }).dict;
    let fonts = wert(res, 'Font') || ''; if (/^\d+\s+\d+\s+R$/.test(fonts)) fonts = (pdf.objs.get(refs(fonts)[0]) || { dict: '' }).dict;
    const fm = {}; for (const m of fonts.matchAll(/\/([^\s/<>]+)\s+(\d+)\s+\d+\s+R/g)) fm[m[1]] = Number(m[2]);
    const inhalt = refs(wert(s.dict, 'Contents')).map(n => pdf.objs.get(n)).filter(o => o && o.roh).map(o => pdf.stream(o).toString('latin1')).join('\n');
    const out = [];
    for (const m of inhalt.matchAll(BLOCK)) { const t = text(m[4], fm[m[3]] ? zuordnung(pdf, fm[m[3]], cache) : null).trim(); if (t) out.push({ x: Number(m[1]), y: Number(m[2]), t }); }
    yield { nr: i + 1, von: liste.length, zellen: out };
  }
}

module.exports = { zellen };

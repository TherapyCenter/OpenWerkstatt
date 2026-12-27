'use strict';
// Reads a KBA directory of manufacturers and types (SV 4.1 – 4.5, PDF) into rows. Runs as a worker, see index.js.
const { parentPort, workerData } = require('node:worker_threads');
const { zellen } = require('./pdftext');

const MONATE = ['januar', 'februar', 'märz', 'april', 'mai', 'juni', 'juli', 'august', 'september', 'oktober', 'november', 'dezember'];
// left edge of the columns; the numbers are right-aligned, so they start further left the longer they are
const SPALTEN = [['hsn', 30, 60], ['tsn', 60, 90], ['hersteller', 90, 200], ['marke', 200, 320], ['name', 320, 440], ['kraftstoff', 610, 640], ['kw', 640, 666], ['ccm', 666, 700]];

function tabelle(buf) {
  let band = null, stand = null; const zeilen = [];
  for (const seite of zellen(buf)) {
    const rows = [];
    for (const z of seite.zellen.sort((a, b) => a.y - b.y)) {
      const kopf = /Hersteller und Typen.*SV\s*4\.(\d).*Stand:\s*(\d+)\.\s*(\S+)\s+(\d{4})/.exec(z.t);
      if (kopf) { band = '4' + kopf[1]; stand = `${kopf[4]}-${String(MONATE.indexOf(kopf[3].toLowerCase()) + 1).padStart(2, '0')}-${kopf[2].padStart(2, '0')}`; continue; }
      const sp = SPALTEN.find(s => z.x >= s[1] && z.x < s[2]); if (!sp) continue;
      let r = rows[rows.length - 1];
      if (!r || z.y - r.y > 3) rows.push(r = { y: z.y }); // cells of one line differ by 0.1 pt
      r[sp[0]] = z.t;
    }
    for (const r of rows) {
      if (!/^\d{4}$/.test(r.hsn || '') || !/^[A-Z0-9]{3}$/.test(r.tsn || '') || !r.hersteller) continue;
      zeilen.push({ hsn: Number(r.hsn), tsn: r.tsn, hersteller: r.hersteller, name: (r.name || r.marke || '').replace(/([,;])(?=\S)/g, '$1 '), kw: parseInt(r.kw, 10) || 0, ccm: parseInt(r.ccm, 10) || 0, kraftstoff: /^\d{4}$/.test(r.kraftstoff || '') ? r.kraftstoff : null });
    }
  }
  return { band, stand, zeilen };
}

if (parentPort) {
  try {
    const r = tabelle(Buffer.from(workerData.buffer, workerData.byteOffset, workerData.byteLength));
    parentPort.postMessage(r.band && r.zeilen.length ? r : { fehler: 'Das ist kein Verzeichnis der Hersteller und Typen des KBA (SV 4.1 bis SV 4.5).' });
  } catch (e) { parentPort.postMessage({ fehler: 'Die Datei konnte nicht gelesen werden: ' + e.message }); }
}
module.exports = { tabelle };

'use strict';
// KBA vehicle codes (HSN/TSN) for the vehicle lookup. Source: the directories of manufacturers and types published by the
// Kraftfahrt-Bundesamt (SV 4.1 – 4.5, PDF, new edition about twice a year). The KBA permits distribution only with its consent
// and protects its website against automated downloads, so OpenWerkstatt neither contains nor fetches the data:
// the user downloads the files in the browser and has them read in here.
const path = require('path');
const { Worker } = require('node:worker_threads');
const L = require('../lib');

const SEITE = 'https://www.kba.de/DE/Themen/Typgenehmigung/CoC_Daten_Fahrzeugtypdaten/Veroeffentlichungen/veroeffentlichungen_node.html';
const BAENDE = { 41: 'Zwei-, drei- und leichte vierrädrige Kfz', 42: 'Personenkraftwagen, Busse, Wohnmobile', 43: 'Nutzfahrzeuge', 44: 'Zugmaschinen', 45: 'Anhänger' };
// The keys start with "import." on purpose: a KFZ-Faktura import replaces the code tables and drops these settings with them.
const KEY = band => 'import.kba.' + band;

// Fuel codes, field 10 / P.3 of the registration certificate (KBA directory SV 1, part A 3)
const KRAFTSTOFF = { 1: 'Benzin', 2: 'Diesel', 3: 'Vielstoff', 4: 'Elektro', 5: 'Flüssiggas', 6: 'Benzin/Flüssiggas', 7: 'Benzin/Erdgas', 8: 'Hybrid Benzin/Elektro', 9: 'Erdgas', 10: 'Hybrid Diesel/Elektro',
  11: 'Wasserstoff', 12: 'Hybrid Wasserstoff/Elektro', 13: 'Wasserstoff/Benzin', 14: 'Wasserstoff/Benzin/Elektro', 15: 'Brennstoffzelle Wasserstoff', 16: 'Brennstoffzelle Benzin', 17: 'Brennstoffzelle Methanol', 18: 'Brennstoffzelle Ethanol',
  19: 'Hybrid Vielstoff/Elektro', 22: 'Hybrid Erdgas/Elektro', 23: 'Benzin/Ethanol', 24: 'Hybrid Flüssiggas/Elektro', 25: 'Plug-in-Hybrid Benzin', 26: 'Plug-in-Hybrid Diesel', 27: 'Plug-in-Hybrid Flüssiggas', 28: 'Plug-in-Hybrid Wasserstoff',
  29: 'Plug-in-Hybrid Vielstoff', 30: 'Plug-in-Hybrid Erdgas', 31: 'Plug-in-Hybrid Wasserstoff/Benzin', 32: 'Wasserstoff/Erdgas', 33: 'Plug-in-Hybrid Wasserstoff/Erdgas', 34: 'Ethanol', 35: 'Hybrid Brennstoffzelle/Wasserstoff',
  36: 'Plug-in-Hybrid Brennstoffzelle/Wasserstoff', 37: 'Flüssigerdgas (LNG)/Diesel', 38: 'Flüssigerdgas (LNG)' };
const kraftstoff = code => KRAFTSTOFF[parseInt(code, 10)] || null;

function stand() {
  const d = L.db();
  const n = t => d.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n;
  return { seite: SEITE, hersteller: n('MARKE'), typen: n('MODELL'), baende: Object.entries(BAENDE).map(([band, name]) => { const s = JSON.parse(L.sw(KEY(band), 'null')); return { band: `SV ${band[0]}.${band[1]}`, name, stand: s && s.stand, typen: s ? s.typen : 0 }; }) };
}

// reading takes a few seconds of computing time: do it in a worker so that the other workstations are not blocked
function lesen(buf) {
  return new Promise((resolve, reject) => {
    const w = new Worker(path.join(__dirname, 'lesen.js'), { workerData: Uint8Array.from(buf) });
    w.once('message', m => m.fehler ? reject(new L.HttpError(400, m.fehler)) : resolve(m));
    w.once('error', e => reject(new L.HttpError(400, 'Die Datei konnte nicht gelesen werden: ' + e.message)));
    w.once('exit', () => reject(new L.HttpError(400, 'Die Datei konnte nicht gelesen werden.')));
  });
}

async function einlesen(buf, user) {
  return uebernehmen(await lesen(buf), user);
}
// Adds new codes and refreshes the technical data. Names that are already stored stay (they are often more precise).
function uebernehmen({ band, stand: iso, zeilen }, user) {
  if (!BAENDE[band]) throw new L.HttpError(400, 'Das ist kein Verzeichnis der Hersteller und Typen des KBA (SV 4.1 bis SV 4.5).');
  const alt = JSON.parse(L.sw(KEY(band), 'null'));
  if (alt && alt.stand > iso) throw new L.HttpError(409, 'Es ist bereits ein neuerer Stand dieses Verzeichnisses eingelesen.');
  const d = L.db();
  const marken = new Set(d.prepare('SELECT HSN FROM MARKE').all().map(r => r.HSN));
  const typen = new Map(d.prepare('SELECT MODELLID, HSN, TSN, MODELL, KW, HUBRAUM, TREIBSTOFF FROM MODELL').all().map(r => [r.HSN + '|' + r.TSN, r]));
  const insM = d.prepare('INSERT INTO MARKE (BEZEICHNUNG, HSN) VALUES (?,?)');
  const insT = d.prepare('INSERT INTO MODELL (HSN, TSN, MODELL, KW, HUBRAUM, TREIBSTOFF) VALUES (?,?,?,?,?,?)');
  const updT = d.prepare('UPDATE MODELL SET MODELL=?, KW=?, HUBRAUM=?, TREIBSTOFF=? WHERE MODELLID=?');
  const erg = { band: `SV ${band[0]}.${band[1]}`, stand: iso, gelesen: zeilen.length, hersteller: 0, neu: 0, geaendert: 0 };
  d.exec('BEGIN');
  try {
    for (const z of zeilen) {
      if (!marken.has(z.hsn)) { insM.run(z.hersteller, z.hsn); marken.add(z.hsn); erg.hersteller++; }
      const key = z.hsn + '|' + z.tsn; const o = typen.get(key);
      if (!o) { insT.run(z.hsn, z.tsn, z.name, z.kw || 0, z.ccm || 0, z.kraftstoff); typen.set(key, { ...z, MODELL: z.name }); erg.neu++; continue; }
      if (!o.MODELLID) continue; // listed twice in the directory
      const n = [o.MODELL || z.name, z.kw || o.KW || 0, z.ccm || o.HUBRAUM || 0, z.kraftstoff || o.TREIBSTOFF];
      if (n[0] === o.MODELL && n[1] === o.KW && n[2] === o.HUBRAUM && n[3] === o.TREIBSTOFF) continue;
      updT.run(...n, o.MODELLID); erg.geaendert++;
    }
    L.setSw(KEY(band), JSON.stringify({ stand: iso, typen: zeilen.length }));
    d.exec('COMMIT');
  } catch (e) { d.exec('ROLLBACK'); throw e; }
  L.protocol(user && user.name, 'MODELL', 0, 'KBA-Verzeichnis eingelesen', erg);
  return erg;
}

module.exports = { stand, einlesen, uebernehmen, kraftstoff };

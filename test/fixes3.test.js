'use strict';
// Regression tests for the corrections of version 3.0.0
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('node:net');
const { spawn } = require('node:child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'openwerkstatt-test3-'));
process.env.OPENWERKSTATT_DATA = tmp;
const dbm = require('../server/db');
const L = require('../server/lib');
const VG = require('../server/api/vorgang');
const G = require('../server/api/generic');
const EK = require('../server/api/einkauf');
const KA = require('../server/api/kasse');
const FI = require('../server/api/finanzen');
const BK = require('../server/backup');
const KBA = require('../server/kba');
const { readZip } = require('../server/import/zip');

test.after(() => { dbm.closeAll(); fs.rmSync(tmp, { recursive: true, force: true }); });
const rechnung = (pos, kopf = {}) => { const t = VG.template('rechnung', {}); return VG.save('rechnung', { kopf: { ...t.kopf, KUNNAME: 'Test', ...kopf }, pos }); };
const fibu = id => L.db().prepare('SELECT * FROM FIBU WHERE RECHID=?').all(id);

test('rounding is symmetric, server and browser use the same formula', () => {
  dbm.get();
  for (const x of [1.005, 0.125, 2.675, 1.115, 10.075]) assert.strictEqual(L.r2(-x), -L.r2(x));
  assert.strictEqual(L.r2(1.005), 1.01);
  assert.ok(Object.is(L.r2(-0.001), 0), 'no negative zero');
  const core = fs.readFileSync(path.join(__dirname, '../public/js/core.js'), 'utf8');
  const r2 = eval(core.match(/const r2 = (.+);/)[1]);
  for (let i = -500; i < 500; i++) assert.strictEqual(r2(i * 0.0375), L.r2(i * 0.0375));
});

test('dates in the browser: month end is kept, impossible dates are rejected', () => {
  const core = fs.readFileSync(path.join(__dirname, '../public/js/core.js'), 'utf8').replace(/\r\n/g, '\n');
  const fn = name => core.match(new RegExp(`\\nfunction ${name}\\([\\s\\S]*?\\n(?=function |//|const )`))[0];
  const { addMonths, parseDate } = new Function(`${fn('today')}${fn('addMonths')}${fn('parseDate')} return { addMonths, parseDate };`)();
  assert.strictEqual(addMonths('2026-01-31', 1), '2026-02-28');
  assert.strictEqual(addMonths('2026-03-31', -1), '2026-02-28');
  assert.strictEqual(addMonths('2026-12-15', 24), '2028-12-15');
  assert.strictEqual(parseDate('31.02.2026'), null);
  assert.strictEqual(parseDate('29.02.2028'), '2028-02-29');
});

test('a cancellation mirrors the invoice to the cent', () => {
  const r = rechnung([{ POSART: 'A', BEZEICHNUNG: 'Teil', MENGE: 1.5, VK: 3.35, MWST: 61 }, { POSART: 'L', BEZEICHNUNG: 'Arbeit', MENGE: 0.7, VK: 71.45, MWST: 61 }], { ANSICHTBRUTTO: 0 });
  const s = VG.storno(r.kopf.RECHNUNGID); const k = s.kopf || VG.load('korrektur', s.RECHNUNGID || s.id || s).kopf;
  for (const f of ['GNETTO', 'GMWST1', 'GBRUTTO']) assert.strictEqual(Math.abs(k[f]), r.kopf[f], f);
});

test('cash discount is booked to the account for discounts granted, not to the bank', () => {
  const r = rechnung([{ POSART: 'L', BEZEICHNUNG: 'Arbeit', MENGE: 1, VKBRUTTO: 100, MWST: 61 }]);
  VG.addPayment({ RECHNUNGID: r.kopf.RECHNUNGID, BETRAG: 3, ZAHLUNGSARTID: 5, DATUM: L.today() });
  const b = JSON.stringify(fibu(r.kopf.RECHNUNGID));
  assert.ok(b.includes(String(L.optNum('FIBU-Gewährte-Skonti', 8736))), b);
});

test('deleting an invoice releases its down payment', () => {
  const r = rechnung([{ POSART: 'L', BEZEICHNUNG: 'Arbeit', MENGE: 1, VKBRUTTO: 100, MWST: 61 }]);
  const id = r.kopf.RECHNUNGID; const d = L.db();
  const cols = d.prepare('PRAGMA table_info(SW_ANZAHLUNGEN)').all().map(c => c.name);
  assert.ok(cols.includes('RECHNUNGID'));
  const z = d.prepare('INSERT INTO SW_ANZAHLUNGEN (RECHNUNGID) VALUES (?)').run(id).lastInsertRowid;
  VG.remove('rechnung', id);
  assert.strictEqual(d.prepare('SELECT RECHNUNGID FROM SW_ANZAHLUNGEN WHERE ID=?').get(z).RECHNUNGID, null);
  d.prepare('DELETE FROM SW_ANZAHLUNGEN WHERE ID=?').run(z);
});

test('invoices without tax are posted without a tax key', () => {
  const r = rechnung([{ POSART: 'A', BEZEICHNUNG: 'Teil', MENGE: 1, VK: 80, MWST: 61 }], { ANSICHTBRUTTO: 0, STEUERART: 'REVERSE_CHARGE' });
  const normal = rechnung([{ POSART: 'A', BEZEICHNUNG: 'Teil', MENGE: 1, VK: 80, MWST: 61 }], { ANSICHTBRUTTO: 0 });
  const satz = rows => rows.map(x => Object.entries(x).filter(([k]) => /MWST|STEUER|UST/i.test(k)).map(([, v]) => v)).flat().filter(v => Number(v) === 19);
  assert.strictEqual(satz(fibu(r.kopf.RECHNUNGID)).length, 0);
  assert.ok(satz(fibu(normal.kopf.RECHNUNGID)).length > 0);
});

test('till: receipt and invoice agree with fractional quantities', async () => {
  for (const pos of [[[0.3, 1.15], [0.3, 1.15], [0.3, 1.15]], [[1.25, 3.33], [0.7, 9.99], [2.5, 0.35]]]) {
    const d = await KA.bon({ zahlart: 'EC', gegeben: 100, positionen: pos.map(([m, e]) => ({ POSART: 'A', BEZEICHNUNG: 'Kleinteil', MENGE: m, EINZEL: e, MWST: 61 })) });
    const re = VG.load('rechnung', d.bon.RECHNUNGID);
    assert.strictEqual(d.bon.BRUTTO, re.kopf.GBRUTTO);
    assert.strictEqual(re.offen, 0, 'the invoice is fully paid');
  }
});

test('dashboard counts inspections due in the current month', () => {
  const m = L.today().slice(0, 7); const vor = FI.dashboard().huFaellig;
  G.saveRec('fahrzeuge', null, { KENNZEICHEN: 'T-HU 1', HU: m + '-01' });
  G.saveRec('fahrzeuge', null, { KENNZEICHEN: 'T-HU 2', HU: '2001-01-01' });
  assert.strictEqual(FI.dashboard().huFaellig, vor + 1);
});

test('a posted stocktaking can no longer be changed', () => {
  G.saveRec('artikel', null, { ARTIKELNUMMER: 'INV1', BEZEICHNUNG: 'Teil', LAGERFUEHRUNG: 1, MWST: 61 });
  const n = EK.inventurNeu({ NAME: 'Test', DATUM: L.today() }); const id = (n.liste || n).LISTID;
  const p = EK.inventur(id).pos[0];
  EK.inventurSpeichern(id, [{ LISTPOSID: p.LISTPOSID, ISTLAGER: 5, ISTEK: 1 }]);
  EK.inventurBuchen(id);
  assert.throws(() => EK.inventurSpeichern(id, [{ LISTPOSID: p.LISTPOSID, ISTLAGER: 9, ISTEK: 1 }]), e => e.status === 409);
});

test('backup name uses local time, GoBD export is Windows-1252 as declared', () => {
  assert.ok(BK.createBackup({ ohneDateien: true }).filename.includes(L.today().replace(/-/g, '')));
  G.saveRec('kunden', null, { NAME: 'Müller & Söhne' });
  const g = BK.gobdExport('2000-01-01', '2999-12-31');
  const z = readZip(g.buffer || g); const lies = n => z.read(z.entries.find(e => e.name.endsWith(n)));
  assert.match(lies('index.xml').toString('latin1'), /encoding="Windows-1252"/);
  const alle = Buffer.concat(z.entries.filter(e => /\.csv$/i.test(e.name)).map(e => z.read(e)));
  assert.ok(alle.includes(Buffer.from('Müller & Söhne', 'latin1')));
  assert.ok(!alle.includes(Buffer.from('Müller', 'utf8')));
});

test('KBA directory: new codes, refreshed data, kept names, no step back', async () => {
  const d = L.db();
  d.prepare("INSERT INTO MARKE (BEZEICHNUNG, HSN) VALUES ('Beispielwerk', 9991)").run();
  d.prepare("INSERT INTO MODELL (HSN, TSN, MODELL, KW, HUBRAUM, TREIBSTOFF) VALUES (9991, 'AAA', 'Muster Kombi lang', 50, 999, '0001')").run();
  const zeilen = [{ hsn: 9991, tsn: 'AAA', hersteller: 'BEISPIELWERK (D)', name: 'MUSTER', kw: 55, ccm: 999, kraftstoff: '0001' }, { hsn: 9992, tsn: 'AAB', hersteller: 'NEUWERK', name: 'STROMER', kw: 150, ccm: 0, kraftstoff: '0004' }];
  const r = KBA.uebernehmen({ band: '42', stand: '2026-08-15', zeilen }, { name: 'Test' });
  assert.deepStrictEqual([r.hersteller, r.neu, r.geaendert], [1, 1, 1]);
  const a = G.kba('9991', 'aaa');
  assert.deepStrictEqual([a.marke, a.modelle[0].MODELL, a.modelle[0].KW, a.modelle[0].KRAFTSTOFF], ['Beispielwerk', 'Muster Kombi lang', 55, 'Benzin']);
  assert.strictEqual(G.kba('9992', 'AAB').modelle[0].KRAFTSTOFF, 'Elektro');
  assert.strictEqual(KBA.stand().baende.find(b => b.band === 'SV 4.2').stand, '2026-08-15');
  assert.throws(() => KBA.uebernehmen({ band: '42', stand: '2025-02-15', zeilen }), e => e.status === 409);
  assert.strictEqual(KBA.uebernehmen({ band: '42', stand: '2026-08-15', zeilen }).geaendert, 0, 'reading in twice changes nothing');
  await assert.rejects(KBA.einlesen(Buffer.from('kein PDF')), e => e.status === 400);
});

test('KBA search by HSN, TSN, make and model', () => {
  const d = L.db();
  d.exec("INSERT INTO MARKE (BEZEICHNUNG, HSN) VALUES ('CITROEN TEST', 9801), ('DAIMLERTEST', 9802)");
  d.exec("INSERT INTO MODELL (HSN, TSN, MODELL, KW, HUBRAUM, TREIBSTOFF) VALUES (9801,'XAA','PROBE C4 KOMBI',80,1560,'0002'), (9801,'XAB','PROBE C5',0,0,'0004'), (9802,'XAA','PROBE 100% A',50,1000,'0001')");
  const s = q => G.kbaSuche(q).rows.map(r => r.HSN + r.TSN).sort();
  assert.deepStrictEqual(s({ marke: 'Citroën', modell: 'kombi probe' }), ['9801XAA']);
  assert.deepStrictEqual(s({ tsn: 'xaa', modell: 'probe' }), ['9801XAA', '9802XAA']);
  assert.deepStrictEqual(s({ hsn: '9801' }), ['9801XAA', '9801XAB']);
  assert.deepStrictEqual(s({ marke: 'Mercedes', modell: 'probe' }), ['9802XAA'], 'Mercedes is listed under Daimler');
  assert.deepStrictEqual(s({ modell: '100%' }), ['9802XAA'], '% is no wildcard');
  assert.deepStrictEqual([s({}), s({ hsn: 'abc' }), s({ hsn: '9801', modell: 'gibtsnicht' })], [[], [], []]);
  const r = G.kbaSuche({ hsn: '9801', tsn: 'XAA' }).rows[0];
  assert.deepStrictEqual([r.MARKE, r.KW, r.PS, r.HUBRAUM, r.KRAFTSTOFF], ['CITROEN TEST', 80, 109, 1560, 'Diesel']);
});

test('server: broken addresses give an error message instead of ending the program', async () => {
  const port = await new Promise(res => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
  const dir = path.join(tmp, 'server');
  const p = spawn(process.execPath, [path.join(__dirname, '../server/index.js')], { env: { ...process.env, OPENWERKSTATT_DATA: dir, PORT: String(port), HOST: '127.0.0.1', OPENWERKSTATT_UPDATE_CHECK: '0' }, stdio: 'ignore' });
  try {
    const roh = pfad => new Promise((res, rej) => { const c = net.connect(port, '127.0.0.1', () => c.write(`GET ${pfad} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`)); let b = ''; c.on('data', x => { b += x; }); c.on('end', () => res(Number(b.split(' ')[1]))); c.on('error', rej); });
    let ok = false;
    for (let i = 0; i < 100 && !ok; i++) { ok = await roh('/api/session').then(s => s === 200, () => false); if (!ok) await new Promise(r => setTimeout(r, 100)); }
    assert.ok(ok, 'server is running');
    assert.strictEqual(await roh('/api/rec/kunden/%E0%A4%A'), 400);
    assert.strictEqual(await roh('//'), 400);
    assert.strictEqual(await roh('/api/vorgang/unsinn/1'), 404);
    assert.strictEqual(await roh('/api/session'), 200, 'still running');
  } finally { const ende = new Promise(r => p.once('exit', r)); p.kill(); await ende; }
});

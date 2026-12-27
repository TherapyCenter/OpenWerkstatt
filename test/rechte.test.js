'use strict';
// Permissions: the server itself refuses finance data to users without the right (not only the menu)
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('node:net');
const { spawn } = require('node:child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'openwerkstatt-rechte-'));
process.env.OPENWERKSTATT_DATA = tmp;
const dbm = require('../server/db');
const L = require('../server/lib');
const VG = require('../server/api/vorgang');
const G = require('../server/api/generic');

let server, basis;
const id = {};
const KASSE = [1001, 1002], EINKAUF = [1003, 1004, 1005, 1006];
const RECHTE = [
  [41, 'Rechnungen', 'Kunden anzeigen'], [45, 'Rechnungskorrekturen', 'Rechnungskorrekturen anzeigen'], [49, 'Kassenbuch', 'Kassenbuch anzeigen'],
  [53, 'Offene Posten', 'Offene Posten anzeigen'], [54, 'Ausgangsrechnungliste', 'Ausgangsrechnungliste anzeigen'], [55, 'Mahnungen', 'Mahnungen anzeigen'],
  [57, 'Auswetung', 'Umsatz anzeigen'], [61, 'FIBU', 'FIBU-Export anzeigen'], [62, 'Einstellungen', 'Einstellungen anzeigen'],
];

test.before(async () => {
  const d = dbm.get();
  const kunde = G.saveRec('kunden', null, { NAME: 'Rechtetest' });
  const kunid = kunde.KUNID || kunde.id || d.prepare("SELECT KUNID FROM KUNDEN WHERE NAME='Rechtetest'").get().KUNID;
  id.kunde = kunid;
  const neu = typ => VG.save(typ, { kopf: { ...VG.template(typ, {}).kopf, KUNID: kunid, KUNNAME: 'Rechtetest' }, pos: [{ POSART: 'A', BEZEICHNUNG: 'Teil', MENGE: 1, EINZELPREIS: 100, STEUERSATZ: 19 }] });
  neu('rechnung'); neu('auftrag');
  id.rechnung = d.prepare('SELECT MAX(RECHNUNGID) n FROM RECHNUNGEN').get().n;
  VG.storno(id.rechnung);
  neu('rechnung');
  id.rechnung = d.prepare('SELECT MAX(RECHNUNGID) n FROM RECHNUNGEN WHERE TYP=1').get().n;
  id.korrektur = d.prepare('SELECT MAX(RECHNUNGID) n FROM RECHNUNGEN WHERE TYP=2').get().n;
  id.nr = d.prepare('SELECT RECHNUNGNUMMER n FROM RECHNUNGEN WHERE RECHNUNGID=?').get(id.rechnung).n;
  assert.ok(id.rechnung && id.korrektur, 'invoice and correction exist');
  // a new installation has the full list, with the same IDs as an imported one
  assert.strictEqual(d.prepare('SELECT COUNT(*) n FROM ZUGRIFFSRECHTE').get().n, 68);
  for (const [n, kat] of RECHTE) assert.strictEqual(d.prepare('SELECT KATEGORIE k FROM ZUGRIFFSRECHTE WHERE ID=?').get(n).k, kat);
  const benutzer = (n, name, verboten) => {
    d.prepare('INSERT INTO BENUTZER (BENUTZERID, BENUTZER, PASSWORT, LOGINBENUTZEN) VALUES (?,?,?,1)').run(n, name, G.hashPassword('geheim1'));
    for (const r of verboten) d.prepare('INSERT INTO ZUGRIFFVERWEIGERT (BENUTZERID, RECHTEID) VALUES (?,?)').run(n, r);
  };
  benutzer(901, 'chef', []); benutzer(902, 'monteur', [...RECHTE.map(r => r[0]), ...KASSE, ...EINKAUF]); benutzer(903, 'ohnekorrektur', [45]);
  L.setOpt ? L.setOpt('Anmeldung', '1') : d.prepare("UPDATE OPTIONSWERTE SET WERT='1' WHERE BEZEICHNUNG='Anmeldung'").run();
  if (L.opt('Anmeldung', '0') !== '1') d.prepare("INSERT INTO OPTIONSWERTE (OPTID, TYP, BEZEICHNUNG, WERT) VALUES (99901, 0, 'Anmeldung', '1')").run();
  assert.strictEqual(L.opt('Anmeldung', '0'), '1');
  dbm.closeAll();
  const port = await new Promise(res => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
  basis = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, [path.join(__dirname, '../server/index.js'), '--no-open'], { env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', OPENWERKSTATT_UPDATE_CHECK: '0' }, stdio: 'ignore' });
  let ok = false;
  for (let i = 0; i < 100 && !ok; i++) { ok = await fetch(basis + '/api/session').then(r => r.ok, () => false); if (!ok) await new Promise(r => setTimeout(r, 100)); }
  assert.ok(ok, 'server is running');
});
test.after(async () => {
  if (server) { const ende = new Promise(r => server.once('exit', r)); server.kill(); await ende; }
  dbm.closeAll(); fs.rmSync(tmp, { recursive: true, force: true });
});

const anmelden = async user => {
  const r = await fetch(basis + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ user, pass: 'geheim1' }) });
  assert.strictEqual(r.status, 200, 'login ' + user);
  const cookie = r.headers.get('set-cookie').split(';')[0];
  return (pfad, method = 'GET', body) => fetch(basis + pfad, { method, headers: { cookie, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
};
const abfragen = () => [
  '/api/finanzen/op', '/api/finanzen/mahnvorschlag', '/api/finanzen/mahnungen', '/api/finanzen/kassenbuch', '/api/finanzen/rechnungsliste', '/api/finanzen/fibu',
  '/api/finanzen/gobd', '/api/auswertung/umsatz', '/api/stapel/rechnungen', '/api/sicherung',
  `/api/vorgang/rechnung/${id.rechnung}`, `/api/pdf/vorgang/rechnung/${id.rechnung}?vorschau=1`, `/api/erechnung/${id.rechnung}?pruefen=1`, `/api/peppol/${id.rechnung}?pruefen=1`,
  `/api/mail/vorlage/vorgang/rechnung/${id.rechnung}`, `/api/btcpay/rechnung/${id.rechnung}`,
];

test('without login every finance query is refused with 401', async () => {
  for (const p of abfragen()) assert.strictEqual((await fetch(basis + p)).status, 401, p);
});

test('a user with all rights gets every finance query', async () => {
  const get = await anmelden('chef');
  for (const p of abfragen()) assert.strictEqual((await get(p)).status, 200, p);
  const d = await (await get('/api/dashboard')).json();
  assert.ok(d.umsatzMonat && d.offen && d.letzte.length === 3 && d.zaehler.rechnungen === 3 && d.kasse != null);
});

test('a user without rights gets 403, also for PDF, e-invoice, email, backup and dunning', async () => {
  const get = await anmelden('monteur');
  for (const p of [...abfragen(), '/api/finanzen/mahnung/1', '/api/pdf/mahnung/1', '/api/mail/vorlage/mahnung/x/1']) assert.strictEqual((await get(p)).status, 403, p);
  assert.strictEqual((await get('/api/finanzen/mahnung', 'POST', {})).status, 403);
  assert.strictEqual((await get('/api/finanzen/mahnung/1', 'DELETE')).status, 403);
  assert.strictEqual((await get('/api/mail/senden', 'POST', { art: 'vorgang', typ: 'rechnung', id: id.rechnung, to: 'x@example.com' })).status, 403);
  assert.strictEqual((await get(`/api/vorgang/rechnung/${id.rechnung}/kopieren`, 'POST', { ziel: 'angebot' })).status, 403);
});

test('cash register and purchasing can be denied', async () => {
  const [chef, monteur] = [await anmelden('chef'), await anmelden('monteur')];
  for (const p of ['/api/kasse', '/api/kasse/journal', '/api/kasse/abschluesse', '/api/list/eingang']) {
    assert.strictEqual((await chef(p)).status, 200, p);
    assert.strictEqual((await monteur(p)).status, 403, p);
  }
  assert.strictEqual((await monteur('/api/kasse/bon', 'POST', {})).status, 403);
  assert.strictEqual((await monteur('/api/eingang/1', 'DELETE')).status, 403);
});

test('an imported list of permissions is kept, only the missing areas are added', () => {
  const f = path.join(tmp, 'alt', 'alt.db');
  let d = dbm.open(f);
  d.exec("DELETE FROM ZUGRIFFSRECHTE; INSERT INTO ZUGRIFFSRECHTE VALUES (38, 'Rechnungen', 'Kunden erstellen')");
  d.close(); d = dbm.open(f);
  assert.deepStrictEqual(d.prepare('SELECT ID FROM ZUGRIFFSRECHTE ORDER BY ID').all().map(r => r.ID), [38, ...KASSE, ...EINKAUF]);
  d.close();
});

test('start page, search and customer history still work and leave out what is not allowed', async () => {
  const get = await anmelden('monteur');
  const d = await (await get('/api/dashboard')).json();
  for (const k of ['umsatzMonat', 'umsatzJahr', 'offen', 'kasse', 'letzte']) assert.strictEqual(d[k], null, k);
  assert.strictEqual(d.zaehler.rechnungen, null);
  assert.strictEqual(d.zaehler.kunden, 1);
  assert.deepStrictEqual((await (await get('/api/suche?q=' + id.nr)).json()).rechnungen, []);
  assert.strictEqual((await (await get('/api/suche?q=rechtetest')).json()).kunden.length, 1);
  assert.deepStrictEqual((await (await get(`/api/kunden/${id.kunde}/vorgaenge`)).json()).map(r => r.typ), ['auftrag']);
});

test('a correction cannot be read through the address of an invoice', async () => {
  const get = await anmelden('ohnekorrektur');
  assert.strictEqual((await get(`/api/vorgang/rechnung/${id.rechnung}`)).status, 200);
  for (const p of [`/api/vorgang/rechnung/${id.korrektur}`, `/api/pdf/vorgang/rechnung/${id.korrektur}?vorschau=1`, `/api/erechnung/${id.korrektur}?pruefen=1`]) assert.strictEqual((await get(p)).status, 403, p);
  assert.ok((await (await get('/api/stapel/rechnungen')).json()).every(r => r.kopf.TYP !== 2));
  assert.ok((await (await get('/api/dashboard')).json()).letzte.every(r => r.TYP !== 2));
});

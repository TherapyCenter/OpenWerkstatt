'use strict';
// Appearance of this workstation: design, light/dark, colour and symbol set. Loaded in the head, so the page never flashes
// in the wrong look. Everything is an attribute on <html>; the rules are in css/app.css and css/designs.css.
// data-theme is always "light" or "dark" ("auto" is resolved here).
const Theme = (() => {
  const root = document.documentElement;
  const dunkel = window.matchMedia('(prefers-color-scheme: dark)');
  // key -> [value, label, description]; the first value is the default
  const WAHL = {
    design: [['modern', 'Modern', 'dunkle Navigation, ruhige Flächen'], ['hell', 'Hell', 'helle Navigation, viel Weiß'], ['klassisch', 'Klassisch', 'wie bisher: Verläufe, enge Zeilen'],
      ['kompakt', 'Kompakt', 'mehr Zeilen auf kleinen Bildschirmen'], ['weich', 'Weich', 'große Rundungen, große Schaltflächen'], ['kontrast', 'Hoher Kontrast', 'kräftige Linien, größere Schrift']],
    theme: [['auto', 'automatisch'], ['light', 'hell'], ['dark', 'dunkel']],
    farbe: [['blau', 'Blau', '#1b5fc4'], ['petrol', 'Petrol', '#0b7285'], ['gruen', 'Grün', '#17734c'], ['oliv', 'Oliv', '#5f6b1c'], ['orange', 'Orange', '#b34a00'],
      ['rot', 'Rot', '#c0241c'], ['bordeaux', 'Bordeaux', '#9e2339'], ['violett', 'Violett', '#6a42b8'], ['mokka', 'Mokka', '#79533a'], ['graphit', 'Graphit', '#44546a']],
    symbole: [['linie', 'Linien'], ['fein', 'Fein'], ['kraeftig', 'Kräftig'], ['zweifarbig', 'Zweifarbig'], ['kacheln', 'Farbige Kacheln'], ['bunt', 'Bunte Symbole'], ['ohne', 'Nur Text']],
  };
  const read = k => { try { return JSON.parse(localStorage.getItem('sw.' + k)); } catch { return null; } };
  const get = k => { const v = read(k); return WAHL[k].some(x => x[0] === v) ? v : WAHL[k][0][0]; };
  const apply = () => {
    for (const k of Object.keys(WAHL)) { const v = get(k); root.setAttribute('data-' + k, k === 'theme' && v === 'auto' ? (dunkel.matches ? 'dark' : 'light') : v); }
  };
  const set = (k, v) => { try { localStorage.setItem('sw.' + k, JSON.stringify(v)); } catch { /* ignore */ } apply(); };
  dunkel.addEventListener('change', apply);
  window.addEventListener('storage', apply);   // other tabs of the same browser follow
  apply();
  return { WAHL, get, set };
})();
window.Theme = Theme;

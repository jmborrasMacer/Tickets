'use strict';
/* Movimientos bancarios: importación de extractos (Excel o CSV), conciliación y pantallas.
   Un movimiento tiene el importe con signo (negativo = dinero que sale) y un origen: 'cuenta' o 'tarjeta'.
   Los datos se guardan en IndexedDB (almacén «movs») y se sincronizan como los tickets. */

const PAL_TARJETA = /liquid|tarj|visa|master|credito|crédito/;
const PAL_PRESTAMO = /ptmo|prestamo|\bpt:|reembols|hipotec/;   // «LIQUID. CUOTA PTMO.» lleva «liquid» pero es un préstamo, no la tarjeta
const PAL_TRASPASO = /traspas|transf|trf|bizum|a su favor/;

/* ---------- utilidades ---------- */
function hash53(str) {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761); h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

// Importe de una celda: número, o texto con formato español («1.234,56», «-12,30», «12,30-», «(12,30)») o inglés.
function leerImporte(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? Math.round(v * 100) : null;
  let s = String(v ?? '').trim();
  if (!s) return null;
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  s = s.replace(/[€\s]|eur(os)?/gi, '');
  if (s.endsWith('-')) { neg = true; s = s.slice(0, -1); }
  if (s.startsWith('-')) { neg = !neg; s = s.slice(1); } else if (s.startsWith('+')) s = s.slice(1);
  if (!/^[\d.,]+$/.test(s) || !/\d/.test(s)) return null;
  const c = s.lastIndexOf(','), p = s.lastIndexOf('.');
  if (c >= 0 && p >= 0) s = c > p ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  else if (c >= 0) s = s.replace(',', '.');
  else if (p >= 0 && /^\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, '');
  const n = Number(s);
  if (!Number.isFinite(n)) return null;
  const cents = Math.round(n * 100);
  return neg ? -cents : cents;
}

function isoFecha(y, m, d) {
  if (y < 100) y += 2000;
  if (y < 1990 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const f = new Date(Date.UTC(y, m - 1, d));
  if (f.getUTCMonth() !== m - 1) return null;
  return `${y}-${pad2(m)}-${pad2(d)}`;
}

// Fecha de una celda: serie de Excel, «dd/mm/aaaa», «dd-mm-aa», «aaaa-mm-dd»…
function leerFecha(v) {
  if (typeof v === 'number') {
    if (v < 20000 || v > 80000) return null;
    const f = new Date(Math.round((v - 25569) * 86400000));
    return isoFecha(f.getUTCFullYear(), f.getUTCMonth() + 1, f.getUTCDate());
  }
  if (v instanceof Date) return isoFecha(v.getFullYear(), v.getMonth() + 1, v.getDate());
  const s = String(v ?? '').trim();
  let m = s.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})/);
  if (m) return isoFecha(Number(m[3]), Number(m[2]), Number(m[1]));
  m = s.match(/^(\d{4})[\/\-.](\d{1,2})[\/\-.](\d{1,2})/);
  if (m) return isoFecha(Number(m[1]), Number(m[2]), Number(m[3]));
  return null;
}

function dias(a, b) { return Math.round((Date.parse(a + 'T00:00:00Z') - Date.parse(b + 'T00:00:00Z')) / 86400000); }

function titulo(s) {
  return s.toLowerCase().replace(/(^|[\s·'’.\-/*])(\p{L})/gu, (m, a, b) => a + b.toUpperCase());
}

function limpiarConcepto(c) {
  let s = String(c || '').replace(/\s+/g, ' ').trim();
  s = s.replace(/^(compra( con tarjeta| tarj\.?)?( en)?|pago (con )?tarjeta( en)?|pago m[oó]vil( en)?)\s*[:\-]?\s*/i, '');
  // Cuenta Bankinter: «RECIB /Vodafone Servicios, S.L» → «Recibo · Vodafone Servicios»
  const bk = s.match(/^(recib(?:o)?|transf(?:\.)? ?(?:otra|nomina|inter\w*)?(?: inte)?|adeudo|bizum)\s*\/\s*(.+)$/i);
  if (bk) {
    const k = norm(bk[1]);
    const et = /nomina/.test(k) ? 'Nómina' : /^transf/.test(k) ? 'Transferencia' : /^recib/.test(k) ? 'Recibo' : k === 'bizum' ? 'Bizum' : 'Adeudo';
    const q = bk[2].replace(/[\s,]+S\.?\s?[LA]\.?\s?U?\.?$/i, '').replace(/\s+(S\.?\s?L\.?|S\.?\s?A\.?)$/i, '').trim();
    return et + ' · ' + (q === q.toUpperCase() && /[A-ZÁÉÍÓÚÑ]{3}/.test(q) ? titulo(q) : q);
  }
  const pt = s.match(/^(liquid\.? cuota ptmo\.?|reembols\.? pt:?|com\.? reem\.? pt:?)\s*(\d*)$/i);
  if (pt) {
    const k = norm(pt[1]);
    return (k.startsWith('liquid') ? 'Cuota préstamo' : k.startsWith('com') ? 'Comisión reembolso préstamo' : 'Reembolso préstamo') + (pt[2] ? ' ' + pt[2] : '');
  }
  if (/^recibo visa cl[aá]sica?$/i.test(s)) return 'Recibo Visa Clásica';
  // «WWW.AMAZON*BB56Z0OU4» → «Amazon» (se quita el código de operación)
  const web = s.match(/^(?:www\.)?([a-z0-9-]+)(?:\.[a-z]{2,3})?\*\S*$/i);
  if (web) return titulo(web[1]);
  const pp = s.match(/^paypal\s*\*\s*(.+)$/i);
  if (pp) {
    // «PAYPAL *GOOGLE GOOGLE ONE» → «PayPal · Google One» (se quitan palabras repetidas seguidas)
    const resto = pp[1].replace(/\b(\S+)(\s+\1\b)+/gi, '$1');
    return 'PayPal · ' + (resto === resto.toUpperCase() ? titulo(resto) : resto);
  }
  s = s.replace(/^(sp|sumup \*?)\s+(?=\S)/i, '');            // «SP BAIA FOOD» (Shopify) → «BAIA FOOD»
  s = s.replace(/\s+S\.?\s?L\.?\s?U?\.?$|\s+S\.?\s?A\.?$/i, '');   // «… S.L.U.» / «… S.A.»
  if (s && s === s.toUpperCase() && /[A-ZÁÉÍÓÚÑ]{3}/.test(s)) s = titulo(s);
  return s || String(c || '').trim();
}

/* ---------- lectura de archivos ---------- */
let _xlsxCarga = null;
function cargarXLSX() {
  if (window.XLSX) return Promise.resolve();
  if (_xlsxCarga) return _xlsxCarga;
  _xlsxCarga = new Promise((res, rej) => {
    const sc = document.createElement('script');
    sc.src = 'vendor/xlsx.js';
    sc.onload = () => res();
    sc.onerror = () => { _xlsxCarga = null; rej(new Error('No se pudo cargar el lector de Excel. Hace falta conexión la primera vez.')); };
    document.head.appendChild(sc);
  });
  return _xlsxCarga;
}

function leerCSVTexto(txt) {
  const l1 = txt.split(/\r?\n/).filter((l) => l.trim()).slice(0, 15).join('\n');
  const cuenta = (ch) => (l1.match(new RegExp(ch === '\t' ? '\\t' : '\\' + ch, 'g')) || []).length;
  const sep = [';', '\t', ',', '|'].map((c) => [c, cuenta(c)]).sort((a, b) => b[1] - a[1])[0][0];
  const filas = [];
  let fila = [], cel = '', q = false;
  for (let i = 0; i < txt.length; i++) {
    const ch = txt[i];
    if (q) {
      if (ch === '"') { if (txt[i + 1] === '"') { cel += '"'; i++; } else q = false; } else cel += ch;
    } else if (ch === '"') q = true;
    else if (ch === sep) { fila.push(cel); cel = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && txt[i + 1] === '\n') i++;
      fila.push(cel); cel = '';
      if (fila.some((x) => String(x).trim())) filas.push(fila);
      fila = [];
    } else cel += ch;
  }
  fila.push(cel);
  if (fila.some((x) => String(x).trim())) filas.push(fila);
  return filas;
}

async function leerArchivoFilas(file) {
  const nombre = file.name.toLowerCase();
  if (/\.(csv|txt)$/.test(nombre)) {
    const buf = await file.arrayBuffer();
    let txt = new TextDecoder('utf-8').decode(buf);
    if (txt.includes('�')) txt = new TextDecoder('windows-1252').decode(buf);
    return leerCSVTexto(txt.replace(/^﻿/, ''));
  }
  await cargarXLSX();
  const wb = XLSX.read(await file.arrayBuffer(), { type: 'array' });
  let mejor = null;
  for (const n of wb.SheetNames) {
    const f = XLSX.utils.sheet_to_json(wb.Sheets[n], { header: 1, raw: true, defval: '' });
    if (!mejor || f.length > mejor.length) mejor = f;
  }
  if (!mejor || !mejor.length) throw new Error('El archivo no tiene datos');
  return mejor;
}

/* ---------- detección de columnas ---------- */
const headNorm = (v) => norm(String(v ?? '')).replace(/[^a-z0-9. ]/g, ' ').replace(/\s+/g, ' ').trim();

function detectarColumnas(rows) {
  let mejor = { pts: 0, i: -1 };
  rows.slice(0, 40).forEach((r, i) => {
    const h = r.map(headNorm);
    const f = h.some((x) => /fecha|^f\.? ?(oper|valor|contab)/.test(x));
    const im = h.some((x) => /importe|cantidad|cargo|abono|debe|haber|adeudo/.test(x));
    const co = h.some((x) => /concepto|descripci|detalle|movimiento|comercio|observ|operaci[oó]n$/.test(x));
    const pts = (f ? 2 : 0) + (im ? 2 : 0) + (co ? 1 : 0);
    if (f && im && pts > mejor.pts) mejor = { pts, i };
  });
  const out = { hdr: mejor.i, fecha: -1, concepto: [], importe: -1, cargo: -1, abono: -1 };
  let ancho = Math.max(0, ...rows.slice(0, 60).map((r) => r.length));
  if (mejor.i >= 0) {
    const h = rows[mejor.i].map(headNorm);
    let pf = -1;
    h.forEach((x, j) => {
      if (/fecha|^f\.? ?(oper|valor|contab)/.test(x)) {
        const p = /oper/.test(x) ? 3 : /contab/.test(x) ? 2 : /valor/.test(x) ? 0 : 1;
        if (p > pf) { pf = p; out.fecha = j; }
      }
      if (/concepto|descripci|detalle|comercio|observ|^movimiento/.test(x)) out.concepto.push(j);
      if (/^importe|^cantidad/.test(x) && !/saldo/.test(x) && out.importe < 0) out.importe = j;
      if (/cargo|debe|adeudo/.test(x) && out.cargo < 0) out.cargo = j;
      if (/abono|haber|ingreso/.test(x) && out.abono < 0) out.abono = j;
    });
    if (out.importe >= 0 && out.cargo >= 0 && out.abono >= 0) { out.cargo = -1; out.abono = -1; }
  }
  // lo que falte se deduce mirando los datos
  const datos = rows.slice(out.hdr + 1, out.hdr + 61);
  const col = (j) => datos.map((r) => r[j]).filter((v) => String(v ?? '').trim() !== '');
  const frac = (j, fn) => { const c = col(j); return c.length ? c.filter((v) => fn(v) !== null).length / c.length : 0; };
  if (out.fecha < 0) { let b = 0; for (let j = 0; j < ancho; j++) { const f = frac(j, leerFecha); if (f > b && f >= 0.6) { b = f; out.fecha = j; } } }
  if (out.importe < 0 && out.cargo < 0 && out.abono < 0) {
    let b = -1;
    for (let j = 0; j < ancho; j++) {
      if (j === out.fecha || frac(j, leerImporte) < 0.8 || frac(j, leerFecha) > 0.5) continue;
      const c = col(j).map(leerImporte).filter((x) => x !== null);
      const signos = new Set(c.map((x) => Math.sign(x)));
      const pts = signos.size + (j < ancho - 1 ? 0.5 : 0); // el saldo suele ser la última columna
      if (pts > b) { b = pts; out.importe = j; }
    }
  }
  if (!out.concepto.length) {
    let b = 0, bj = -1;
    for (let j = 0; j < ancho; j++) {
      if (j === out.fecha || j === out.importe || j === out.cargo || j === out.abono) continue;
      const c = col(j).filter((v) => typeof v === 'string' && leerImporte(v) === null && leerFecha(v) === null);
      const m = c.length ? c.reduce((a, v) => a + v.length, 0) / c.length : 0;
      if (m > b) { b = m; bj = j; }
    }
    if (bj >= 0) out.concepto = [bj];
  }
  out.concepto = out.concepto.filter((j) => j !== out.fecha && j !== out.importe).slice(0, 3);
  out.ancho = ancho;
  return out;
}

function nombresColumnas(rows, mapa) {
  const h = mapa.hdr >= 0 ? rows[mapa.hdr] : [];
  const l = [];
  for (let j = 0; j < mapa.ancho; j++) l.push(String(h[j] ?? '').trim() || 'Columna ' + (j + 1));
  return l;
}

// Bankinter (tarjeta): el extracto trae «Total Crédito» y, debajo, un bloque «MOVIMIENTOS PENDIENTES» (compras
// aún no cargadas, con el comercio recortado). Ese bloque NO se importa: cuando se carguen aparecerán en el
// siguiente extracto y, si se importaran ahora, quedarían duplicadas.
const RE_PENDIENTES = /pendiente|en espera|retenid|reservad|autorizaci[oó]n/i;

function extraerMovs(rows, mapa, invertir) {
  const out = [];
  let descartadas = 0, pendientes = 0, enPend = false, total = null;
  for (const r of rows.slice(mapa.hdr + 1)) {
    const llenas = r.filter((x) => String(x ?? '').trim() !== '');
    if (!llenas.length) continue;
    const primera = String(llenas[0]).trim();
    if (llenas.length === 1 && RE_PENDIENTES.test(primera) && leerImporte(llenas[0]) === null) { enPend = true; continue; }
    if (/^total/i.test(primera)) {                       // fila de totales: sirve para comprobar la suma
      const t = leerImporte(llenas[llenas.length - 1]);
      if (!enPend && total === null && t !== null) total = t;
      continue;
    }
    if (mapa.hdr >= 0 && r.map(headNorm).join('|') === rows[mapa.hdr].map(headNorm).join('|')) continue; // cabecera repetida
    const fecha = leerFecha(r[mapa.fecha]);
    let cents = null;
    if (mapa.importe >= 0) cents = leerImporte(r[mapa.importe]);
    else if (mapa.cargo >= 0 || mapa.abono >= 0) {
      const c = mapa.cargo >= 0 ? leerImporte(r[mapa.cargo]) : null;
      const a = mapa.abono >= 0 ? leerImporte(r[mapa.abono]) : null;
      if (c !== null || a !== null) cents = (a === null ? 0 : Math.abs(a)) - (c === null ? 0 : Math.abs(c));
    }
    const concepto = [...new Set(mapa.concepto.map((j) => String(r[j] ?? '').replace(/\s+/g, ' ').trim()).filter(Boolean))].join(' · ');
    if (!fecha || cents === null || cents === 0) { if (llenas.length >= 2) descartadas++; continue; }
    if (enPend) { pendientes++; continue; }
    out.push({ fecha, concepto, cents: invertir ? -cents : cents });
  }
  return { movs: out, descartadas, pendientes, total };
}

// Nombre de la tarjeta según la cabecera del extracto: «Número de tarjeta: Visa Clasi (....8346)» → «Visa Clasi 8346».
function tarjetaDelExtracto(rows) {
  for (const r of rows.slice(0, 8)) {
    const m = String(r[0] ?? '').match(/tarjeta[^:]*:\s*(.+)$/i);
    if (!m) continue;
    const u4 = (m[1].match(/(\d{4})\s*\)?\s*$/) || [])[1] || '';
    const nombre = m[1].replace(/\(.*\)/, '').replace(/\s+/g, ' ').trim();
    return { nombre: [nombre, u4].filter(Boolean).join(' '), u4 };
  }
  return null;
}

/* ---------- conciliación ---------- */
const CAT_PALABRAS = [
  [/iberdrola|endesa|naturgy|repsol luz|luz|electric|aigues|agua|aguas|gas natural|butano|gas\b/, 'hogar'],
  [/movistar|vodafone|orange|digi|yoigo|masmovil|telefonica|fibra|telefon/, 'suscrip'],
  [/netflix|spotify|hbo|disney|prime video|youtube|icloud|google one|apple\.com/, 'suscrip'],
  [/seguro|mapfre|mutua|axa|allianz|linea directa|santalucia|asisa|sanitas/, 'hogar'],
  [/farmacia|clinica|dentista|medic/, 'salud'],
  [/mercadona|consum|carrefour|lidl|aldi|dia\b|eroski|alcampo|supermercado/, 'alimen'],
  [/restaurante|bar\b|cafeteria|pizzeria|burger|mcdonald|telepizza|kebab/, 'restaur'],
  [/repsol|cepsa|bp\b|shell|galp|gasolinera|estacion de servicio|peaje|parking/, 'combust'],
  [/easypark|emt valencia|renfe|taxi|cabify|uber\b|blablacar|automocion|neumatic|recambios|taller/, 'transp'],
  [/elespanol|el espanol|paypal.*google|google one/, 'suscrip'],
  [/familycash|family cash|bonpreu|gadis|supersol|masymas|covirán|coviran/, 'alimen'],
  [/baia food|food\b|tapas|taberna|mesón|meson/, 'restaur'],
  [/amazon|aliexpress|zara|decathlon|ikea|leroy|mediamarkt|el corte ingles/, 'compra']
];
function adivinarCategoria(concepto) {
  const t = norm(concepto);
  const delTicket = S.tickets.find((x) => x.categoria && norm(x.comercio).length >= 4 && t.includes(norm(x.comercio)));
  if (delTicket) return delTicket.categoria;
  let r = '';
  try { r = Lector.analizar(concepto, { cats: S.cats }).categoria || ''; } catch (_) { /* nada */ }
  if (r) return r;
  for (const [re, k] of CAT_PALABRAS) if (re.test(t)) return S.cats.find((c) => norm(c).includes(k)) || '';
  return '';
}

const iguales = (a, b) => ['tipo', 'ticketId', 'liqId', 'parId', 'categoria'].every((k) => (a[k] || '') === (b[k] || ''));

// Recalcula, para los movimientos que no se han corregido a mano, con qué se cruzan. Devuelve un resumen.
async function conciliar() {
  const ahora = new Date().toISOString();
  const movs = S.movs.map((m) => ({ ...m }));
  const auto = movs.filter((m) => !m.manual);
  for (const m of auto) {
    m.ticketId = ''; m.liqId = ''; m.parId = '';
    m.tipo = m.origen === 'tarjeta' || m.cents < 0 ? 'gasto' : 'ingreso';
  }
  const libres = new Set(S.tickets.map((t) => t.id));
  // quita de los libres los tickets ya enlazados a mano
  movs.filter((m) => m.manual && m.ticketId).forEach((m) => libres.delete(m.ticketId));

  // 1) compras de tarjeta ↔ tickets (mismo importe, fecha cercana; PayPal incluido)
  const pares = [];
  for (const m of auto.filter((x) => x.origen === 'tarjeta' && x.cents < 0)) {
    const toks = norm(m.concepto).split(/[^a-z0-9]+/).filter((w) => w.length >= 4);
    for (const t of S.tickets) {
      if (t.cents !== -m.cents) continue;
      const dd = Math.abs(dias(m.fecha, t.fecha));
      if (dd > 4) continue;
      const afin = toks.some((w) => norm(t.comercio).includes(w));
      pares.push({ m, t, score: dd * 10 + (afin ? 0 : 3) });
    }
  }
  pares.sort((a, b) => a.score - b.score);
  for (const { m, t } of pares) {
    if (m.ticketId || !libres.has(t.id)) continue;
    m.ticketId = t.id; libres.delete(t.id);
  }
  const conTicket = auto.filter((m) => m.ticketId).length;

  // 2) cargo mensual de la tarjeta en la cuenta: coincide con la suma de un tramo de compras de la tarjeta
  const compras = movs.filter((m) => m.origen === 'tarjeta' && !m.liqId).sort((a, b) => a.fecha.localeCompare(b.fecha));
  let liquidaciones = 0;
  for (const d of auto.filter((x) => x.origen === 'cuenta' && x.cents < 0).sort((a, b) => a.fecha.localeCompare(b.fecha))) {
    const objetivo = -d.cents;
    const grupos = [];
    for (const c of compras) {
      if (c.liqId || c.fecha > d.fecha || dias(d.fecha, c.fecha) > 75) continue;
      const g = grupos[grupos.length - 1];
      if (g && g.fecha === c.fecha) { g.suma += -c.cents; g.items.push(c); } else grupos.push({ fecha: c.fecha, suma: -c.cents, items: [c] });
    }
    const palabra = PAL_TARJETA.test(norm(d.concepto)) && !PAL_PRESTAMO.test(norm(d.concepto));
    let hallado = null;
    for (let fin = grupos.length - 1; fin >= 0 && !hallado; fin--) {
      let suma = 0, n = 0;
      for (let ini = fin; ini >= 0; ini--) {
        suma += grupos[ini].suma; n += grupos[ini].items.length;
        if (suma === objetivo && (n >= 3 || palabra)) { hallado = grupos.slice(ini, fin + 1); break; }
        if (suma > objetivo && grupos.slice(ini, fin + 1).every((g) => g.suma >= 0)) break;
      }
    }
    if (hallado) {
      d.tipo = 'liquidacion';
      hallado.forEach((g) => g.items.forEach((c) => { c.liqId = d.id; }));
      liquidaciones++;
    }
  }

  // 3) traspasos entre tus cuentas: un cargo y un abono del mismo importe en cuentas distintas
  const pend = auto.filter((m) => m.origen === 'cuenta' && m.tipo !== 'liquidacion');
  const cand = [];
  for (const a of pend.filter((m) => m.cents < 0)) {
    for (const b of pend.filter((m) => m.cents > 0 && m.cents === -a.cents && m.cuenta !== a.cuenta)) {
      const dd = Math.abs(dias(a.fecha, b.fecha));
      if (dd <= 4) cand.push({ a, b, dd });
    }
  }
  cand.sort((x, y) => x.dd - y.dd);
  let traspasos = 0;
  for (const { a, b } of cand) {
    if (a.parId || b.parId) continue;
    a.tipo = b.tipo = 'traspaso'; a.parId = b.id; b.parId = a.id; traspasos++;
  }

  // 4) categoría sugerida para los gastos sin categorizar
  for (const m of auto) if (m.tipo === 'gasto' && !m.catManual && !m.ticketId) m.categoria = adivinarCategoria(m.concepto);

  // guarda solo lo que ha cambiado
  const cambios = movs.filter((m) => { const o = S.movs.find((x) => x.id === m.id); return o && !iguales(o, m); });
  if (cambios.length) {
    const t = db.transaction('movs', 'readwrite');
    cambios.forEach((m) => { m.modificado = ahora; t.objectStore('movs').put(m); });
    await done(t);
    await cargarTodo();
  }
  return { conTicket, liquidaciones, traspasos, cambios: cambios.length };
}

// Gasto unificado: tickets + movimientos de tarjeta sin ticket + gastos de la cuenta.
function construirItems() {
  const out = S.tickets.map((t) => ({ ...t, tipo: 'ticket', canal: 'tarjeta' }));
  for (const m of S.movs) {
    if (m.tipo !== 'gasto' || m.ticketId) continue;
    out.push({
      id: m.id, tipo: 'mov', canal: m.origen, fecha: m.fecha, comercio: limpiarConcepto(m.concepto), cents: -m.cents,
      categoria: m.categoria || '', tarjeta: m.cuenta, nota: '', creado: m.creado, tieneFoto: false
    });
  }
  return out;
}

/* ---------- por revisar ---------- */
function porRevisar() {
  const r = [];
  for (const m of S.movs) {
    if (m.manual || m.origen !== 'cuenta') continue;
    if (m.tipo === 'gasto' && -m.cents > 0 && !PAL_PRESTAMO.test(norm(m.concepto)) && PAL_TARJETA.test(norm(m.concepto)) && /tarj|visa|master|liquid|credito/.test(norm(m.concepto))) r.push({ m, motivo: 'Parece el cargo de una tarjeta pero no coincide con las compras subidas' });
    else if ((m.tipo === 'gasto' || m.tipo === 'ingreso') && PAL_TRASPASO.test(norm(m.concepto)) && !/nomina|pension|prestaci|devoluc/.test(norm(m.concepto))) r.push({ m, motivo: 'Posible traspaso entre tus cuentas' });
  }
  // tickets dentro del periodo de una tarjeta subida que no aparecen en ella
  const compras = S.movs.filter((m) => m.origen === 'tarjeta');
  const alias = new Set(compras.map((m) => m.cuenta));
  if (compras.length) {
    const ds = compras.map((m) => m.fecha).sort();
    const usados = new Set(S.movs.map((m) => m.ticketId).filter(Boolean));
    for (const t of S.tickets) {
      if (!usados.has(t.id) && alias.has(t.tarjeta) && t.fecha >= ds[0] && t.fecha <= ds[ds.length - 1]) r.push({ t, motivo: 'Ticket sin movimiento en el extracto de la tarjeta' });
    }
  }
  return r;
}

/* ---------- pantalla de movimientos ---------- */
const MV = { mes: null, tab: 'todos' };
const ESTADOS = { gasto: 'Gasto', ingreso: 'Ingreso', liquidacion: 'Cargo mensual de la tarjeta', traspaso: 'Traspaso propio', ignorar: 'Ignorado' };

function etiquetaMov(m) {
  if (m.origen === 'tarjeta') return m.ticketId ? '✅ Con ticket' : 'Sin ticket';
  return ESTADOS[m.tipo] || m.tipo;
}

function renderMovs() {
  if (!MV.mes) MV.mes = S.month || mesActual();
  $('movs-mes').textContent = mesLargo(MV.mes);
  $('movs-sig').disabled = MV.mes >= mesActual();
  document.querySelectorAll('#movs-tabs button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.tab === MV.tab)));
  const rev = porRevisar();
  const nRev = rev.length;
  $('movs-tabs').querySelector('[data-tab="revisar"]').textContent = nRev ? `Por revisar (${nRev})` : 'Por revisar';
  const cont = $('movs-lista');
  if (MV.tab === 'revisar') {
    $('movs-resumen').textContent = nRev ? 'Cosas que conviene mirar. Toca una para corregirla.' : 'Nada pendiente de revisar.';
    cont.innerHTML = rev.map((x) => x.m
      ? `<button class="tk" data-mov="${esc(x.m.id)}"><span class="ic">🏦</span><span class="com">${esc(limpiarConcepto(x.m.concepto))}</span><span class="imp ${x.m.cents < 0 ? 'neg' : 'pos'}">${fmt(x.m.cents)}</span><span class="meta">${esc(x.m.fecha.split('-').reverse().join('/'))} · ${esc(x.motivo)}</span></button>`
      : `<button class="tk" data-ticket="${esc(x.t.id)}"><span class="ic">🧾</span><span class="com">${esc(x.t.comercio)}</span><span class="imp">${fmt(x.t.cents)}</span><span class="meta">${esc(x.t.fecha.split('-').reverse().join('/'))} · ${esc(x.motivo)}</span></button>`).join('');
    return;
  }
  const lista = S.movs.filter((m) => m.fecha.startsWith(MV.mes) && (MV.tab === 'todos' || m.origen === MV.tab))
    .sort((a, b) => b.fecha.localeCompare(a.fecha) || a.concepto.localeCompare(b.concepto));
  const real = (m) => m.tipo !== 'traspaso' && m.tipo !== 'liquidacion' && m.tipo !== 'ignorar';
  const sum = (f) => lista.filter((m) => real(m) && f(m)).reduce((a, m) => a + m.cents, 0);
  $('movs-resumen').textContent = lista.length
    ? `${lista.length} movimientos · salidas reales ${fmt(Math.abs(sum((m) => m.cents < 0)))} · entradas ${fmt(sum((m) => m.cents > 0))}`
    : (S.movs.length ? 'No hay movimientos en este mes.' : 'Todavía no has subido ningún extracto. Pulsa «Subir movimientos».');
  let html = '', dia = '';
  for (const m of lista) {
    if (m.fecha !== dia) { dia = m.fecha; html += `<div class="dia">${esc(cap(new Date(m.fecha + 'T00:00:00').toLocaleDateString('es-ES', { weekday: 'long', day: 'numeric', month: 'long' })))}</div>`; }
    const sinEfecto = m.tipo === 'liquidacion' || m.tipo === 'traspaso' || m.tipo === 'ignorar' || m.ticketId;
    html += `<button class="tk${sinEfecto ? ' apagado' : ''}" data-mov="${esc(m.id)}"><span class="ic">${m.origen === 'cuenta' ? '🏦' : '💳'}</span><span class="com">${esc(limpiarConcepto(m.concepto))}</span><span class="imp ${m.cents < 0 ? 'neg' : 'pos'}">${fmt(m.cents)}</span><span class="meta">${esc([m.cuenta, etiquetaMov(m), m.tipo === 'gasto' && !m.ticketId ? m.categoria : ''].filter(Boolean).join(' · '))}</span></button>`;
  }
  cont.innerHTML = html;
}

/* ---------- editor de un movimiento ---------- */
let MOV = null;
function abrirMov(id) {
  const m = S.movs.find((x) => x.id === id);
  if (!m) return;
  MOV = m;
  $('mov-titulo').textContent = limpiarConcepto(m.concepto) || 'Movimiento';
  $('mov-datos').innerHTML = `<div class="kpi"><span class="${m.cents < 0 ? 'neg' : 'pos'}">${fmt(m.cents)}</span><small>${esc(m.fecha.split('-').reverse().join('/'))} · ${esc(m.cuenta)} (${m.origen === 'cuenta' ? 'cuenta' : 'tarjeta'})</small></div><p class="nota">${esc(m.concepto)}</p>`;
  const tipos = m.origen === 'tarjeta' ? ['gasto', 'ignorar'] : ['gasto', 'ingreso', 'liquidacion', 'traspaso', 'ignorar'];
  $('mov-tipo').innerHTML = tipos.map((t) => `<option value="${t}">${ESTADOS[t]}</option>`).join('');
  $('mov-tipo').value = tipos.includes(m.tipo) ? m.tipo : 'gasto';
  const cats = [...new Set([...S.cats, ...(m.categoria ? [m.categoria] : [])])];
  $('mov-cat').innerHTML = '<option value="">Sin categoría</option>' + cats.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join('');
  $('mov-cat').value = m.categoria || '';
  const t = m.ticketId ? S.tickets.find((x) => x.id === m.ticketId) : null;
  $('mov-ticket').hidden = !t;
  $('mov-ver-ticket').hidden = !t;
  if (t) $('mov-ticket').innerHTML = `✅ Conciliado con el ticket de <b>${esc(t.comercio)}</b> (${fmt(t.cents)}, ${esc(t.fecha.split('-').reverse().join('/'))}). Solo cuenta una vez en tus gastos.`;
  $('mov-auto').hidden = !m.manual && !m.catManual;
  abrirVista('mov', 'vista-mov');
}

async function guardarMov() {
  const m = { ...MOV };
  const tipo = $('mov-tipo').value, cat = $('mov-cat').value;
  const ahora = new Date().toISOString();
  if (tipo !== m.tipo) { m.tipo = tipo; m.manual = true; m.ticketId = tipo === 'gasto' ? m.ticketId : ''; }
  // Un movimiento de la cuenta que has abierto y guardado ya está revisado, aunque dejes el tipo como estaba:
  // se marca como manual para que salga de «Por revisar» y la conciliación automática no lo vuelva a tocar.
  if (m.origen === 'cuenta') m.manual = true;
  if (cat !== (m.categoria || '')) { m.categoria = cat; m.catManual = true; }
  m.modificado = ahora;
  const t = db.transaction('movs', 'readwrite');
  t.objectStore('movs').put(m);
  await done(t);
  await cargarTodo();
  avisarSync();
  toast('Movimiento actualizado');
  cerrarVista();
}

async function movAutomatico() {
  const m = { ...MOV, manual: false, catManual: false, modificado: new Date().toISOString() };
  const t = db.transaction('movs', 'readwrite');
  t.objectStore('movs').put(m);
  await done(t);
  await cargarTodo();
  await conciliar();
  avisarSync();
  toast('Vuelve a clasificarse automáticamente');
  cerrarVista();
}

/* ---------- importación ---------- */
const IMP = { tipo: 'cuenta', tarjeta: null, rows: null, mapa: null, nombreArchivo: '' };

function pintarNombres() {
  const cuentas = Array.isArray(S.meta.cuentas) && S.meta.cuentas.length ? S.meta.cuentas : ['Cuenta Bankinter'];
  let lista = IMP.tipo === 'cuenta' ? cuentas.slice() : [...new Set([...S.cards, ...S.movs.filter((m) => m.origen === 'tarjeta').map((m) => m.cuenta)])];
  const t = IMP.tarjeta;
  if (IMP.tipo === 'tarjeta' && t) {
    const ya = lista.find((c) => t.u4 && c.includes(t.u4));          // si ya hay una tarjeta con esas 4 cifras, se usa esa
    if (!ya) lista.unshift(t.nombre); else lista.unshift(...lista.splice(lista.indexOf(ya), 1));
  }
  $('imp-nombre').innerHTML = lista.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join('') + '<option value="__nuevo">➕ Otro nombre…</option>';
  $('imp-nuevo').hidden = true;
  $('imp-nuevo').placeholder = IMP.tipo === 'cuenta' ? 'Ej. Cuenta Bankinter' : 'Ej. Visa Bankinter';
}
const nombreImp = () => ($('imp-nombre').value === '__nuevo' ? $('imp-nuevo').value.trim() : $('imp-nombre').value);

function abrirImport() {
  IMP.rows = null; IMP.mapa = null; IMP.tarjeta = null;
  $('imp-previa').hidden = true; $('imp-resultado').hidden = true; $('imp-info').textContent = '';
  pintarNombres();
  abrirVista('import', 'vista-import');
}

async function alElegirExtracto(input) {
  const f = input.files && input.files[0];
  input.value = '';
  if (!f) return;
  $('imp-info').textContent = 'Leyendo ' + f.name + '…';
  $('imp-resultado').hidden = true;
  try {
    IMP.rows = await leerArchivoFilas(f);
    IMP.nombreArchivo = f.name;
    IMP.mapa = detectarColumnas(IMP.rows);
    IMP.tarjeta = tarjetaDelExtracto(IMP.rows);
    const esCuenta = !IMP.tarjeta && IMP.rows.slice(0, 5).some((r) => /movimientos de la cuenta/i.test(String(r[0] ?? '')));
    if (esCuenta && IMP.tipo !== 'cuenta') {              // «MOVIMIENTOS DE LA CUENTA ES16…»: es de la cuenta corriente
      IMP.tipo = 'cuenta';
      document.querySelectorAll('#imp-tipo button').forEach((x) => x.setAttribute('aria-pressed', String(x.dataset.t === 'cuenta')));
    }
    if (IMP.tarjeta && IMP.tipo !== 'tarjeta') {          // el archivo dice que es de una tarjeta: se cambia solo
      IMP.tipo = 'tarjeta';
      document.querySelectorAll('#imp-tipo button').forEach((x) => x.setAttribute('aria-pressed', String(x.dataset.t === 'tarjeta')));
    }
    pintarNombres();
    const ok = IMP.mapa.fecha >= 0 && (IMP.mapa.importe >= 0 || IMP.mapa.cargo >= 0 || IMP.mapa.abono >= 0);
    $('imp-info').textContent = ok ? `${f.name}: ${IMP.rows.length} filas leídas.` : `${f.name}: no he podido reconocer las columnas. Elígelas a mano.`;
    // en una tarjeta lo normal son compras: si la mayoría vienen en positivo, se invierte el signo
    let inv = false;
    if (IMP.tipo === 'tarjeta' && ok) {
      const t = extraerMovs(IMP.rows, IMP.mapa, false).movs;
      inv = t.filter((x) => x.cents > 0).length > t.length / 2;
    }
    $('imp-invertir').checked = inv;
    pintarPrevia();
  } catch (e) {
    $('imp-info').textContent = 'No se pudo leer el archivo: ' + (e && e.message ? e.message : e);
    $('imp-previa').hidden = true;
  }
}

function opcionesCols(nombres, sel, vacio) {
  return (vacio ? '<option value="-1">—</option>' : '') + nombres.map((n, j) => `<option value="${j}"${j === sel ? ' selected' : ''}>${esc(n)}</option>`).join('');
}

function pintarPrevia() {
  const mp = IMP.mapa;
  const nombres = nombresColumnas(IMP.rows, mp);
  $('imp-c-fecha').innerHTML = opcionesCols(nombres, mp.fecha, true);
  $('imp-c-concepto').innerHTML = opcionesCols(nombres, mp.concepto[0] ?? -1, true);
  $('imp-c-importe').innerHTML = opcionesCols(nombres, mp.importe, true);
  $('imp-c-cargo').innerHTML = opcionesCols(nombres, mp.cargo, true);
  $('imp-c-abono').innerHTML = opcionesCols(nombres, mp.abono, true);
  $('imp-cargoabono').hidden = !(mp.cargo >= 0 || mp.abono >= 0);
  actualizarPrevia();
  $('imp-previa').hidden = false;
}

function actualizarPrevia() {
  const mp = IMP.mapa;
  const { movs, descartadas, pendientes, total } = extraerMovs(IMP.rows, mp, $('imp-invertir').checked);
  IMP.parsed = movs;
  const ids = new Set(S.movs.map((m) => m.id));
  const nuevos = idsMovs(movs).filter((m) => !ids.has(m.id));
  const sal = movs.filter((m) => m.cents < 0).reduce((a, m) => a + m.cents, 0);
  const ent = movs.filter((m) => m.cents > 0).reduce((a, m) => a + m.cents, 0);
  const fechas = movs.map((m) => m.fecha).sort();
  $('imp-resumen').innerHTML = movs.length
    ? `<b>${movs.length}</b> movimientos del ${fechas[0].split('-').reverse().join('/')} al ${fechas[fechas.length - 1].split('-').reverse().join('/')}. Salidas: <b>${fmt(Math.abs(sal))}</b> · entradas: <b>${fmt(ent)}</b>.<br><b>${nuevos.length}</b> nuevos y ${movs.length - nuevos.length} ya estaban subidos${descartadas ? ` · ${descartadas} filas ignoradas (sin fecha o importe válidos)` : ''}.` +
      (pendientes ? `<br>ℹ️ ${pendientes} movimiento${pendientes === 1 ? '' : 's'} pendiente${pendientes === 1 ? '' : 's'} (aún no cargado${pendientes === 1 ? '' : 's'}) sin importar: entrarán en el próximo extracto.` : '') +
      (total !== null ? (Math.abs(sal + ent) === Math.abs(total) && sal + ent === total ? '<br>✅ La suma coincide con el total del extracto.' : `<br>⚠️ El total del extracto es ${fmt(total)} y la suma de lo leído ${fmt(sal + ent)}: revisa las columnas o el signo.`) : '')
    : 'No se ha reconocido ningún movimiento con estas columnas. Prueba a cambiarlas.';
  $('imp-tabla').innerHTML = movs.length ? '<table><thead><tr><th>Fecha</th><th>Concepto</th><th>Importe</th></tr></thead><tbody>' +
    movs.slice(0, 6).map((m) => `<tr><td>${m.fecha.split('-').reverse().join('/')}</td><td>${esc(limpiarConcepto(m.concepto).slice(0, 38))}</td><td class="${m.cents < 0 ? 'neg' : 'pos'}">${fmt(m.cents)}</td></tr>`).join('') + '</tbody></table>' : '';
  $('imp-importar').disabled = !nuevos.length;
  $('imp-importar').textContent = nuevos.length ? `Importar ${nuevos.length} movimientos` : 'No hay movimientos nuevos';
}

// Identificador estable: mismo movimiento → mismo id, aunque se suba el extracto otra vez (se numeran los idénticos del mismo día).
function idsMovs(movs) {
  const nombre = nombreImp() || '?';
  const vistos = new Map();
  return movs.map((m) => {
    const k = [IMP.tipo, nombre, m.fecha, m.cents, norm(m.concepto)].join('|');
    const n = (vistos.get(k) || 0) + 1; vistos.set(k, n);
    return { ...m, id: 'm' + hash53(k + '|' + n) };
  });
}

async function importarExtracto() {
  const nombre = nombreImp();
  if (!nombre) { toast('Escribe un nombre para la ' + (IMP.tipo === 'cuenta' ? 'cuenta' : 'tarjeta')); return; }
  const ahora = new Date().toISOString();
  const ids = new Set(S.movs.map((m) => m.id));
  const nuevos = idsMovs(IMP.parsed).filter((m) => !ids.has(m.id)).map((m) => ({
    id: m.id, origen: IMP.tipo, cuenta: nombre, fecha: m.fecha, concepto: m.concepto, cents: m.cents,
    tipo: '', categoria: '', ticketId: '', liqId: '', parId: '', manual: false, catManual: false, creado: ahora, modificado: ahora
  }));
  if (!nuevos.length) return;
  $('imp-importar').disabled = true;
  try {
    const t = db.transaction(['movs', 'meta'], 'readwrite');
    nuevos.forEach((m) => t.objectStore('movs').put(m));
    if (IMP.tipo === 'cuenta') {
      const cs = Array.isArray(S.meta.cuentas) ? S.meta.cuentas.slice() : ['Cuenta Bankinter'];
      if (!cs.includes(nombre)) cs.push(nombre);
      t.objectStore('meta').put({ k: 'cuentas', v: cs });
      t.objectStore('meta').put({ k: 'metaMod', v: modAjustes('cuentas') });
    } else if (!S.cards.includes(nombre)) {
      t.objectStore('meta').put({ k: 'tarjetas', v: [...S.cards, nombre] });
      t.objectStore('meta').put({ k: 'metaMod', v: modAjustes('tarjetas') });
    }
    await done(t);
    await cargarTodo();
    const r = await conciliar();
    avisarSync();
    const rev = porRevisar().length;
    $('imp-previa').hidden = true;
    $('imp-resultado').hidden = false;
    $('imp-resultado').innerHTML = `<h2>Importado</h2><p><b>${nuevos.length}</b> movimientos nuevos guardados en «${esc(nombre)}».</p><ul class="res-lista">` +
      `<li>✅ ${r.conTicket} compras de tarjeta cuadradas con un ticket</li>` +
      `<li>🔁 ${r.liquidaciones} cargo${r.liquidaciones === 1 ? '' : 's'} mensual${r.liquidaciones === 1 ? '' : 'es'} de tarjeta reconocido${r.liquidaciones === 1 ? '' : 's'} (no cuenta${r.liquidaciones === 1 ? '' : 'n'} como gasto, para no duplicar)</li>` +
      `<li>↔️ ${r.traspasos} traspaso${r.traspasos === 1 ? '' : 's'} entre tus cuentas detectado${r.traspasos === 1 ? '' : 's'}</li>` +
      `<li>⚠️ ${rev} cosa${rev === 1 ? '' : 's'} por revisar</li></ul>` +
      `<button id="imp-ver" class="primario">Ver movimientos</button>`;
    $('imp-ver').onclick = () => { const f = nuevos.map((m) => m.fecha).sort(); MV.mes = f[f.length - 1].slice(0, 7); if (S.month) S.month = MV.mes; MV.tab = rev ? 'revisar' : 'todos'; cerrarVista(); };
    renderLista();
  } catch (e) {
    toast('No se pudo importar: ' + (e && e.message ? e.message : e), 6000);
    $('imp-importar').disabled = false;
  }
}

/* ---------- enlaces de la interfaz ---------- */
function enlazarBancos() {
  $('btn-movs').onclick = () => { MV.mes = S.month || mesActual(); MV.tab = 'todos'; abrirVista('movs', 'vista-movs'); renderMovs(); };
  $('movs-cerrar').onclick = cerrarVista;
  $('movs-subir').onclick = abrirImport;
  $('movs-ant').onclick = () => { MV.mes = ymSumar(MV.mes, -1); renderMovs(); };
  $('movs-sig').onclick = () => { if (MV.mes < mesActual()) { MV.mes = ymSumar(MV.mes, 1); renderMovs(); } };
  $('movs-mes').onclick = () => { MV.mes = mesActual(); renderMovs(); };
  $('movs-tabs').onclick = (e) => { const b = e.target.closest('button'); if (b) { MV.tab = b.dataset.tab; renderMovs(); } };
  $('movs-lista').onclick = (e) => {
    const b = e.target.closest('.tk'); if (!b) return;
    if (b.dataset.mov) abrirMov(b.dataset.mov); else if (b.dataset.ticket) abrirForm(b.dataset.ticket);
  };
  $('import-cerrar').onclick = cerrarVista;
  $('imp-tipo').onclick = (e) => {
    const b = e.target.closest('button'); if (!b) return;
    IMP.tipo = b.dataset.t;
    document.querySelectorAll('#imp-tipo button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
    pintarNombres();
    if (IMP.rows) actualizarPrevia();
  };
  $('imp-nombre').onchange = () => { $('imp-nuevo').hidden = $('imp-nombre').value !== '__nuevo'; if (IMP.rows) actualizarPrevia(); };
  $('imp-nuevo').oninput = () => { if (IMP.rows) actualizarPrevia(); };
  $('imp-archivo').onchange = (e) => alElegirExtracto(e.target);
  const col = (id, clave, multi) => { $(id).onchange = (e) => { const v = Number(e.target.value); if (multi) IMP.mapa.concepto = v >= 0 ? [v] : []; else IMP.mapa[clave] = v; actualizarPrevia(); }; };
  col('imp-c-fecha', 'fecha'); col('imp-c-concepto', 'concepto', true); col('imp-c-importe', 'importe'); col('imp-c-cargo', 'cargo'); col('imp-c-abono', 'abono');
  $('imp-invertir').onchange = actualizarPrevia;
  $('imp-importar').onclick = importarExtracto;
  $('mov-cerrar').onclick = cerrarVista;
  $('mov-guardar').onclick = guardarMov;
  $('mov-auto').onclick = movAutomatico;
  $('mov-ver-ticket').onclick = () => { if (MOV && MOV.ticketId) { abrirForm(MOV.ticketId); } };
}

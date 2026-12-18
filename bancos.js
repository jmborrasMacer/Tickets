'use strict';
/* Movimientos bancarios: importación de extractos (Excel o CSV), conciliación y pantallas.
   Un movimiento tiene el importe con signo (negativo = dinero que sale) y un origen: 'cuenta' o 'tarjeta'.
   Los datos se guardan en IndexedDB (almacén «movs») y se sincronizan como los tickets. */

const PAL_TARJETA = /liquid|tarj|visa|master|credito|crédito/;
const PAL_PRESTAMO = /ptmo|prestamo|\bpt:|reembols|hipotec/;   // «LIQUID. CUOTA PTMO.» lleva «liquid» pero es un préstamo, no la tarjeta
const PAL_TRASPASO = /traspas|transf|\btrans\b|trf|bizum|a su favor/;
// Brokers: mover dinero ahí es inversión, no un gasto, así que se clasifica como «Inversión».
const PAL_INVERSION = /trade republic|myinvestor|indexa capital|degiro|interactive brokers|scalable capital|freedom24|etoro/;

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
  const bk = s.match(/^(recib(?:o)?|trans(?:f\.?)?(?: ?(?:otra|nomina|inm|inter\w*))?(?: inte)?|adeudo|bizum)\s*\/\s*(.+)$/i);
  if (bk) {
    const k = norm(bk[1]);
    const et = /nomina/.test(k) ? 'Nómina' : /^trans/.test(k) ? 'Transferencia' : /^recib/.test(k) ? 'Recibo' : k === 'bizum' ? 'Bizum' : 'Adeudo';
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

/* ---------- extractos en PDF ---------- */
// Se lee en el propio navegador con pdf.js (vendor/pdf.min.js y vendor/pdf.worker.min.js): el PDF no sale del dispositivo.
let _pdfCarga = null;
function cargarPDFJS() {
  if (window.pdfjsLib) return Promise.resolve();
  if (_pdfCarga) return _pdfCarga;
  _pdfCarga = new Promise((res, rej) => {
    const sc = document.createElement('script');
    sc.src = 'vendor/pdf.min.js';
    sc.onload = () => { window.pdfjsLib.GlobalWorkerOptions.workerSrc = 'vendor/pdf.worker.min.js'; res(); };
    sc.onerror = () => { _pdfCarga = null; rej(new Error('No se pudo cargar el lector de PDF (faltan vendor/pdf.min.js y vendor/pdf.worker.min.js en GitHub, o no hay conexión la primera vez).')); };
    document.head.appendChild(sc);
  });
  return _pdfCarga;
}

const RE_IMP_PDF = /^-?\d{1,3}(?:\.\d{3})*,\d{2}-?$|^-?\d+,\d{2}-?$/;

// paginas: [[{str, x, y, w}]] → filas [[fecha, concepto, importe]] con cabecera, tarjeta y total, como si fuera un Excel.
function filasDesdePDF(paginas) {
  const lineas = [];
  for (const items of paginas) {
    const filas = [];
    for (const it of items.filter((i) => String(i.str).trim())) {
      let l = filas.find((f) => Math.abs(f.y - it.y) <= 2.5);
      if (!l) { l = { y: it.y, items: [] }; filas.push(l); }
      l.items.push(it);
    }
    filas.sort((a, b) => b.y - a.y);
    filas.forEach((l) => { l.items.sort((a, b) => a.x - b.x); l.texto = l.items.map((i) => i.str.trim()).join(' ').replace(/\s+/g, ' '); lineas.push(l); });
  }
  // columnas Cargos / Abonos (por la posición de la cabecera)
  let xc = null, xa = null;
  for (const l of lineas) {
    const c = l.items.find((i) => /^cargos/i.test(i.str.trim())), a = l.items.find((i) => /^abonos/i.test(i.str.trim()));
    if (c && a) { xc = c.x + c.w / 2; xa = a.x + a.w / 2; break; }
  }
  const medio = xc !== null ? (xc + xa) / 2 : null;
  const tarjetaTxt = ((lineas.find((l) => /^tarjeta\s*:/i.test(l.texto)) || {}).texto || '').replace(/^tarjeta\s*:\s*/i, '');
  const movs = [];
  let u4 = '', total = null;
  for (const l of lineas) {
    const its = l.items;
    const fi = its.findIndex((i) => /^\d{2}\/\d{2}\/\d{4}$/.test(i.str.trim()));
    if (fi === 0) {
      // importe: el último elemento con forma de importe
      let ai = -1;
      for (let k = its.length - 1; k > 0; k--) if (RE_IMP_PDF.test(its[k].str.trim())) { ai = k; break; }
      if (ai > 0) {
        let ini = 1;
        if (/^\d{4}$/.test(its[1].str.trim()) && ai > 2) { u4 = u4 || its[1].str.trim(); ini = 2; }
        const concepto = its.slice(ini, ai).map((i) => i.str.trim()).join(' ').replace(/\s+/g, ' ').replace(/,.*$/, '').trim();   // se quita «, LOCALIDAD»
        const a = its[ai];
        const v = leerImporte(a.str.trim());
        const abono = medio !== null ? a.x + a.w / 2 > medio : false;
        movs.push([its[0].str.trim(), concepto, medio !== null ? (abono ? Math.abs(v) / 100 : -Math.abs(v) / 100) : v / 100]);
        continue;
      }
    }
    if (/^suma total\b/i.test(l.texto) || /^total (cargos|movimientos)\b/i.test(l.texto)) {
      const a = [...its].reverse().find((i) => RE_IMP_PDF.test(i.str.trim()));
      if (a && total === null) total = leerImporte(a.str.trim());
    }
  }
  if (!movs.length) throw new Error('No he encontrado movimientos en el PDF (¿es una imagen escaneada?)');
  const nombre = titulo(tarjetaTxt.replace(/\b(bca|contactless)\b/gi, '').replace(/\s+/g, ' ').trim()) || 'Tarjeta';
  const filas = [[`Número de tarjeta: ${nombre}${u4 ? ` (....${u4})` : ''}`, '', ''], ['FECHA', 'COMERCIO/CAJERO', 'IMPORTE']];
  filas.push(...movs);
  if (total !== null) filas.push(['Total crédito', '', medio !== null ? -total / 100 : total / 100]);
  return filas;
}

async function leerPDFFilas(file) {
  await cargarPDFJS();
  const pdf = await window.pdfjsLib.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
  const paginas = [];
  for (let n = 1; n <= pdf.numPages; n++) {
    const tc = await (await pdf.getPage(n)).getTextContent();
    paginas.push(tc.items.filter((i) => i.str !== undefined).map((i) => ({ str: i.str, x: i.transform[4], y: i.transform[5], w: i.width })));
  }
  return filasDesdePDF(paginas);
}

async function leerArchivoFilas(file) {
  const nombre = file.name.toLowerCase();
  if (/\.pdf$/.test(nombre) || file.type === 'application/pdf') return leerPDFFilas(file);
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
    const im = h.some((x) => /importe|cantidad|cargo|abono|debe|haber|adeudo|^pagos?$|^ingresos?$|^cobros?$|retirada|^entradas?$|^salidas?$/.test(x));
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
      if (/cargo|debe|adeudo|^pagos?$|retirada|^salidas?$/.test(x) && out.cargo < 0) out.cargo = j;
      if (/abono|haber|ingreso|^cobros?$|^entradas?$/.test(x) && out.abono < 0) out.abono = j;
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
  // ¿la columna de cargos trae los cargos en negativo? (mayoría de valores negativos)
  let cargoNeg = false;
  if (mapa.cargo >= 0) {
    const vs = rows.slice(mapa.hdr + 1).map((r) => leerImporte(r[mapa.cargo])).filter((v) => v !== null && v !== 0);
    cargoNeg = vs.length > 0 && vs.filter((v) => v < 0).length > vs.length / 2;
  }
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
      // Un «pago» en negativo es una devolución (suma); si la columna de cargos viene con los cargos en negativo, ya van con su signo.
      if (c !== null || a !== null) cents = (a === null ? 0 : a) + (c === null ? 0 : (cargoNeg ? c : -c));
    }
    const concepto = [...new Set(mapa.concepto.map((j) => String(r[j] ?? '').replace(/\s+/g, ' ').trim()).filter(Boolean))].join(' · ');
    if (!fecha || cents === null || cents === 0) { if (llenas.length >= 2) descartadas++; continue; }
    if (enPend) { pendientes++; continue; }
    out.push({ fecha, concepto, cents: invertir ? -cents : cents });
  }
  return { movs: out, descartadas, pendientes, total };
}

// «Consulta de extracto de la cuenta  940523815445» (Banco Mediolanum): entidad sugerida para el extracto de una cuenta.
function cuentaDelExtracto(rows) {
  for (const r of rows.slice(0, 8)) {
    if (/consulta de extracto de la cuenta/i.test(String(r[0] ?? ''))) {
      const num = String(r[1] ?? '').replace(/\D/g, '');
      if (num.length >= 4) return { nombre: 'Banco Mediolanum ' + num.slice(-4), u4: num.slice(-4) };
    }
  }
  return null;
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
// Diccionario de comercios y conceptos habituales en España. Cada entrada: [patrón, categorías posibles en orden de preferencia].
// Se usa la primera categoría tuya cuyo nombre contenga alguna de esas palabras (así vale con «Salud» o con «Farmacia»).
const CAT_PALABRAS = [
  [/ayuntamiento|ajuntament|\bayto\b|excmo|diputacion|hacienda|agencia tributaria|aeat|tributos|\bibi\b|impuesto|\bdgt\b|seguridad social|tesoreria general|\btgss\b|\btasa\b|diputacion/, 'impuest|tasa|otros'],
  [/cuota ptmo|cuota prestamo|prestamo|reembolso prestamo|hipoteca|comision reembolso/, 'prestam|hipotec|hogar|otros'],
  [/iberdrola|endesa|naturgy|repsol luz|\bluz\b|electric|aigues|\bagua\b|aguas|emivasa|facsa|emaya|canal de isabel|aguas de|gas natural|butano|\bgas\b|holaluz|octopus|som energia|comunidad de propietarios|comunidad propietarios/, 'hogar|suministr|casa'],
  [/seguro|segurinter|alarma|ocaso|mapfre|mutua|\baxa\b|allianz|linea directa|santalucia|generali|zurich|ocaso|reale\b|verti|\bmutualidad\b/, 'seguro|hogar'],
  [/movistar|vodafone|orange|\bdigi\b|yoigo|masmovil|pepephone|\blowi\b|\bo2\b|telefonica|jazztel|fibra|simyo/, 'suscrip|telefon|hogar'],
  [/netflix|spotify|ocu ediciones|hbo|\bmax\b|disney|prime video|youtube|icloud|google one|apple\.com|apple services|dazn|filmin|openai|chatgpt|anthropic|microsoft|adobe|dropbox|elespanol|el espanol|el pais|la vanguardia|patreon|linkedin|canva|notion|audible|kindle unlimited|twitch|playstation plus|xbox/, 'suscrip'],
  [/farmacia|clinica|dentista|medic|optica|hospital|sanitas|asisa|adeslas|dkv|fisio|podolog|laboratorio|ortopedia|centro medico|psicolog|veterinar|parafarmacia/, 'farmac|salud'],
  [/mercadona|consum\b|carrefour|lidl|aldi|\bdia\b|eroski|alcampo|supermercado|familycash|family cash|bonpreu|gadis|supersol|masymas|coviran|hipercor|supeco|condis|caprabo|ahorramas|froiz|\bspar\b|charter|simply|sorli|fruteria|carniceria|panaderia|\bhorno\b|pescaderia|charcuteria|veritas|biocoop|cooperativa agricola|coop agric/, 'aliment|super|compra'],
  [/restaurante|\bbar\b|cafeteria|\bcafe\b|pizzeria|burger|mcdonald|telepizza|kebab|glovo|uber eats|just eat|tapas|taberna|meson|foster|\bvips\b|goiko|starbucks|domino|tagliatella|montaditos|heladeria|cerveceria|asador|baia food|food\b|sushi|ramen|bocateria|pasteleria|cocktail|gastrobar/, 'restaur|comida|ocio'],
  [/repsol|cepsa|moeve|\bbp\b|shell|galp|gasolinera|estacion de servicio|petroprix|ballenoil|plenergy|\bavia\b|\bq8\b|\bdisa\b|carburante|combustible/, 'combust|gasolin|transp'],
  [/parking|easypark|aparcamiento|telpark|\bsaba\b|\bbamsa\b|\bora\b|estacionamiento/, 'parking|aparc|transp'],
  [/renfe|\bave\b|ouigo|iryo|\bemt\b|metro|taxi|cabify|uber\b|\bbolt\b|blablacar|autobus|\balsa\b|avanza|flixbus|vueling|ryanair|iberia|peaje|autopista|via-t|telepeaje|\bitv\b|taller|neumatic|norauto|midas|feu vert|recambios|automocion|\baena\b|tren\b|bus\b/, 'transp|coche|vehic'],
  [/golf|federacion|cine|cinesa|yelmo|teatro|ticketmaster|entradas|gimnasio|\bgym\b|basic-fit|mcfit|steam|playstation|nintendo|casino|loteria|hotel|booking|airbnb|camping|museo|parque|tickets?\b|eventbrite|fever|disfrutalo/, 'ocio|viaje'],
  [/zara|h&m|\bhm\b|pull&bear|pull and bear|bershka|mango|primark|shein|stradivarius|lefties|springfield|cortefiel|calzedonia|decathlon|zapateria|deportes|sprinter|kiwoko/, 'ropa|compra'],
  [/amazon|aliexpress|mediamarkt|pccomponentes|fnac|worten|ikea|leroy|bricomart|bauhaus|brico|wallapop|temu|ebay|apple store|el corte ingles|miravia|tiger|action\b|bazar|ferreteria|papeleria/, 'compra|hogar']
];

// Clave de un concepto: lo que identifica al comercio o a la contraparte (sin importes, códigos ni números).
// «WWW.AMAZON*BB56Z» → «amazon»; «Recibo · Vodafone Servicios» → «recibo vodafone servicios».
function claveConcepto(c) {
  const t = norm(limpiarConcepto(c)).split(/[^a-z0-9]+/).filter((w) => w && !/\d/.test(w));
  return t.slice(0, 5).join(' ');
}
const reglaDe = (c) => (S.meta.reglas || {})[claveConcepto(c)] || null;

function categoriaPorNombre(claves) {
  for (const k of String(claves).split('|')) {
    const hit = S.cats.find((c) => norm(c).includes(k));
    if (hit) return hit;
  }
  return '';
}

function adivinarCategoria(concepto) {
  const regla = reglaDe(concepto);                                     // 1) lo que ya has enseñado
  if (regla && regla.c && S.cats.includes(regla.c)) return regla.c;
  const t = norm(concepto);
  const delTicket = S.tickets.find((x) => x.categoria && norm(x.comercio).length >= 4 && t.includes(norm(x.comercio)));
  if (delTicket) return delTicket.categoria;                           // 2) tickets tuyos del mismo comercio
  let r = '';
  try { r = Lector.analizar(concepto, { cats: S.cats }).categoria || ''; } catch (_) { /* nada */ }
  if (r) return r;
  const limpio = norm(limpiarConcepto(concepto));
  for (const [re, k] of CAT_PALABRAS) if (re.test(t) || re.test(limpio)) { const c = categoriaPorNombre(k); if (c) return c; }  // 3) diccionario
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

  // 3b) traspasos «aprendidos»: si ya has marcado a mano un movimiento como traspaso o ignorado, los demás con el mismo
  //     concepto (misma contraparte) se clasifican igual. Y las transferencias a brokers se tratan como traspaso propio.
  const reglas = S.meta.reglas || {};
  const aprendido = new Map();
  movs.filter((m) => m.manual && m.origen === 'cuenta' && ['traspaso', 'ignorar', 'inversion'].includes(m.tipo)).forEach((m) => aprendido.set(norm(m.concepto), m.tipo));
  for (const m of auto) {
    if (m.tipo === 'liquidacion' || m.tipo === 'traspaso' || m.tipo === 'inversion') continue;
    const rg = reglas[claveConcepto(m.concepto)];
    let t = rg && rg.t ? rg.t : '';
    if (m.origen === 'cuenta') t = t || aprendido.get(norm(m.concepto)) || (PAL_INVERSION.test(norm(m.concepto)) ? 'inversion' : '');
    if (m.origen === 'tarjeta' && t !== 'ignorar') t = '';
    if (m.origen === 'cuenta' && !['traspaso', 'ignorar', 'liquidacion', 'inversion'].includes(t)) t = '';          // en una tarjeta solo se puede ignorar
    if (t) m.tipo = t;
  }

  // 4) categoría sugerida para los gastos sin categorizar
  for (const m of auto) if (m.tipo === 'gasto' && !m.catManual && !m.ticketId) m.categoria = adivinarCategoria(m.concepto);

  for (const m of auto) if (m.tipo === 'ingreso' && !m.catManual) m.categoria = adivinarCategoriaIng(m.concepto);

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

// Ingresos: movimientos de la cuenta clasificados como ingreso (no cuentan traspasos, cargos de tarjeta ni ignorados).
function construirIngresos() {
  return S.movs.filter((m) => m.tipo === 'ingreso' && m.cents > 0).map((m) => ({
    id: m.id, tipo: 'mov', canal: m.origen, fecha: m.fecha, comercio: limpiarConcepto(m.concepto), cents: m.cents,
    categoria: m.categoria || '', tarjeta: m.cuenta, nota: '', creado: m.creado, tieneFoto: false
  }));
}

// Inversiones: dinero que sale (o vuelve) de brokers y similares. No cuentan ni como gasto ni como ingreso.
function construirInversiones() {
  return S.movs.filter((m) => m.tipo === 'inversion').map((m) => ({
    id: m.id, tipo: 'mov', canal: m.origen, fecha: m.fecha, comercio: limpiarConcepto(m.concepto), cents: -m.cents,
    categoria: '', tarjeta: m.cuenta, nota: '', creado: m.creado, tieneFoto: false
  }));
}

const DEF_CATS_ING = ['Nómina', 'Pensión o prestación', 'Alquileres', 'Intereses y dividendos', 'Devoluciones', 'Otros ingresos'];
function catsIngreso() {
  const extra = [...new Set(S.movs.filter((m) => m.tipo === 'ingreso' && m.categoria).map((m) => m.categoria))];
  return [...DEF_CATS_ING, ...extra.filter((c) => !DEF_CATS_ING.includes(c))];
}
const CAT_ING = [
  [/nomina|salario|sueldo|paga extra|retribucion/, 'Nómina'],
  [/pension|prestacion|\bsepe\b|\binss\b|desempleo|subsidio|ayuda/, 'Pensión o prestación'],
  [/alquiler|arrendamiento|renta\b/, 'Alquileres'],
  [/interes|dividend|cupon|rendimiento/, 'Intereses y dividendos'],
  [/devoluc|reembolso|hacienda|aeat|agencia tributaria|abono compra|descuento recibos|retr\.? recibo|siniestro|p\. sin\./, 'Devoluciones']
];
function adivinarCategoriaIng(concepto) {
  const regla = reglaDe(concepto);
  if (regla && regla.ci) return regla.ci;
  const t = norm(concepto) + ' ' + norm(limpiarConcepto(concepto));
  for (const [re, c] of CAT_ING) if (re.test(t)) return c;
  return '';
}

/* ---------- por revisar ---------- */
function porRevisar() {
  const r = [];
  // contrapartes que ya has confirmado a mano (p. ej. «Trans /Proteco» como gasto): no se vuelven a preguntar
  const confirmados = new Set(S.movs.filter((m) => m.manual && m.origen === 'cuenta').map((m) => norm(m.concepto)));
  for (const m of S.movs) {
    if (m.manual || m.origen !== 'cuenta' || confirmados.has(norm(m.concepto))) continue;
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
const ESTADOS = { gasto: 'Gasto', ingreso: 'Ingreso', inversion: 'Inversión (no es gasto)', liquidacion: 'Cargo mensual de la tarjeta', traspaso: 'Traspaso propio', ignorar: 'Ignorado' };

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
  const real = (m) => m.tipo !== 'traspaso' && m.tipo !== 'liquidacion' && m.tipo !== 'ignorar' && m.tipo !== 'inversion';
  const sum = (f) => lista.filter((m) => real(m) && f(m)).reduce((a, m) => a + m.cents, 0);
  $('movs-resumen').textContent = lista.length
    ? `${lista.length} movimientos · salidas reales ${fmt(Math.abs(sum((m) => m.cents < 0)))} · entradas ${fmt(sum((m) => m.cents > 0))}`
    : (S.movs.length ? 'No hay movimientos en este mes.' : 'Todavía no has subido ningún extracto. Pulsa «Subir movimientos».');
  let html = '', dia = '';
  for (const m of lista) {
    if (m.fecha !== dia) { dia = m.fecha; html += `<div class="dia">${esc(cap(new Date(m.fecha + 'T00:00:00').toLocaleDateString('es-ES', { weekday: 'long', day: 'numeric', month: 'long' })))}</div>`; }
    const sinEfecto = m.tipo === 'liquidacion' || m.tipo === 'inversion' || m.tipo === 'traspaso' || m.tipo === 'ignorar' || m.ticketId;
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
  const tipos = m.origen === 'tarjeta' ? ['gasto', 'ignorar'] : ['gasto', 'ingreso', 'inversion', 'liquidacion', 'traspaso', 'ignorar'];
  $('mov-tipo').innerHTML = tipos.map((t) => `<option value="${t}">${ESTADOS[t]}</option>`).join('');
  let sel = tipos.includes(m.tipo) ? m.tipo : 'gasto';
  const pareceTarjeta = m.origen === 'cuenta' && sel === 'gasto' && !m.manual && !PAL_PRESTAMO.test(norm(m.concepto)) && /visa|master|tarj|credito/.test(norm(m.concepto));
  if (pareceTarjeta) sel = 'liquidacion';                  // se propone, pero no se guarda hasta pulsar Guardar
  $('mov-tipo').value = sel;
  $('mov-tipo-ayuda').textContent = m.origen === 'cuenta'
    ? (pareceTarjeta ? 'Parece el recibo mensual de la tarjeta: se propone «Cargo mensual de la tarjeta». Pulsa Guardar para confirmarlo.' : '«Cargo mensual de la tarjeta»: el recibo que la cuenta paga por la tarjeta. No cuenta como gasto, porque las compras ya están en los movimientos de la tarjeta. «Traspaso propio»: dinero entre tus cuentas.')
    : '';
  pintarCatsMov($('mov-tipo').value, m.categoria || '');
  const ents = [...new Set([m.cuenta, ...S.cards, ...(S.meta.cuentas || []), ...S.movs.map((x) => x.cuenta)].filter(Boolean))];
  $('mov-cuenta').innerHTML = ents.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join('');
  $('mov-cuenta').value = m.cuenta;
  const t = m.ticketId ? S.tickets.find((x) => x.id === m.ticketId) : null;
  $('mov-ticket').hidden = !t;
  $('mov-ver-ticket').hidden = !t;
  if (t) $('mov-ticket').innerHTML = `✅ Conciliado con el ticket de <b>${esc(t.comercio)}</b> (${fmt(t.cents)}, ${esc(t.fecha.split('-').reverse().join('/'))}). Solo cuenta una vez en tus gastos.`;
  $('mov-auto').hidden = !m.manual && !m.catManual;
  abrirVista('mov', 'vista-mov');
}

function pintarCatsMov(tipo, valor) {
  const base = tipo === 'ingreso' ? catsIngreso() : S.cats;
  const cats = [...new Set([...base, ...(valor ? [valor] : [])])];
  $('mov-cat').innerHTML = '<option value="">Sin categoría</option>' + cats.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join('');
  $('mov-cat').value = valor || '';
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
  if ($('mov-cuenta').value && $('mov-cuenta').value !== m.cuenta) m.cuenta = $('mov-cuenta').value;
  m.modificado = ahora;
  const t = db.transaction('movs', 'readwrite');
  t.objectStore('movs').put(m);
  await done(t);
  // Aprende: la próxima vez que aparezca el mismo comercio o contraparte se clasificará igual.
  const k = claveConcepto(m.concepto);
  if (k) {
    const rg = { ...(S.meta.reglas || {}) };
    const base = { ...(rg[k] || {}) };
    delete base.t;
    if (m.origen === 'cuenta' && ['traspaso', 'ignorar', 'inversion', 'liquidacion'].includes(tipo)) rg[k] = { ...base, t: tipo };
    else if (tipo === 'gasto' && cat && m.catManual) rg[k] = { ...base, c: cat };
    else if (tipo === 'ingreso' && cat && m.catManual) rg[k] = { ...base, ci: cat };
    if (rg[k] !== (S.meta.reglas || {})[k]) await setMeta('reglas', rg);
  }
  await cargarTodo();
  if (k) await conciliar();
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
const IMP = { tipo: 'cuenta', tarjeta: null, cuentaSug: null, rows: null, mapa: null, nombreArchivo: '' };

function pintarNombres() {
  const lista = entidadesDe(IMP.tipo);
  $('imp-nombre').innerHTML = '<option value="">Elige la entidad…</option>' + lista.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join('') + '<option value="__nuevo">➕ Nueva entidad…</option>';
  $('imp-nombre').value = '';
  $('imp-nuevo').hidden = true;
  $('imp-nuevo').value = '';
  $('imp-nuevo').placeholder = IMP.tipo === 'cuenta' ? 'Ej. Banco Mediolanum' : 'Ej. Visa Bankinter 8346 (con las 4 últimas cifras)';
  pasoArchivo();
}
// El paso 3 (elegir archivos) no se abre hasta que se ha elegido la entidad.
function pasoArchivo() {
  const ok = !!nombreImp();
  $('imp-archivo').disabled = !ok;
  $('imp-label').style.opacity = ok ? '' : '0.45';
  $('imp-label').firstChild.textContent = ok ? '3. Elegir archivo o varios a la vez (.xlsx, .xls, .csv, .pdf)' : '3. Elegir archivo (primero elige la entidad arriba)';
}
const nombreImp = () => ($('imp-nombre').value === '__nuevo' ? $('imp-nuevo').value.trim() : $('imp-nombre').value);

function abrirImport() {
  IMP.rows = null; IMP.mapa = null; IMP.tarjeta = null; IMP.cuentaSug = null;
  $('imp-previa').hidden = true; $('imp-resultado').hidden = true; $('imp-info').textContent = '';
  pintarNombres();
  abrirVista('import', 'vista-import');
}

// La detección solo avisa: la entidad y el tipo los decide siempre el usuario en los pasos 1 y 2.
function avisoEntidadTxt(tarjeta, cuentaSug) {
  const nombre = nombreImp();
  if (tarjeta && IMP.tipo !== 'tarjeta') return ` ⚠️ Este archivo parece de una tarjeta (${tarjeta.nombre}), pero has elegido «Cuenta».`;
  if (!tarjeta && cuentaSug && IMP.tipo !== 'cuenta') return ` ⚠️ Este archivo parece de una cuenta, pero has elegido «Tarjeta».`;
  const sug = (tarjeta && tarjeta.nombre) || (cuentaSug && cuentaSug.nombre);
  const u4 = (tarjeta && tarjeta.u4) || (cuentaSug && cuentaSug.u4);
  if (sug && u4 && !nombre.includes(u4)) return ` ℹ️ El archivo indica «${sug}»; lo guardo en «${nombre}», que es lo que has elegido.${tarjeta ? ` Consejo: si añades «${u4}» al nombre de la tarjeta, los tickets se asignan solos.` : ''}`;
  return '';
}
function avisoEntidad() { /* reservado */ }

async function alElegirExtracto(input) {
  const todos = Array.from(input.files || []);
  const f = todos[0];
  input.value = '';
  if (!f) return;
  if (!nombreImp()) { $('imp-info').textContent = 'Primero elige la entidad (paso 2).'; return; }
  if (todos.length > 1) { await importarVarios(todos); return; }
  $('imp-info').textContent = 'Leyendo ' + f.name + '…';
  $('imp-resultado').hidden = true;
  try {
    IMP.rows = await leerArchivoFilas(f);
    IMP.nombreArchivo = f.name;
    IMP.mapa = detectarColumnas(IMP.rows);
    IMP.tarjeta = tarjetaDelExtracto(IMP.rows);
    IMP.cuentaSug = IMP.tarjeta ? null : cuentaDelExtracto(IMP.rows);
    avisoEntidad(f.name, IMP.tarjeta, IMP.cuentaSug);
    const ok = IMP.mapa.fecha >= 0 && (IMP.mapa.importe >= 0 || IMP.mapa.cargo >= 0 || IMP.mapa.abono >= 0);
    $('imp-info').textContent = (ok ? `${f.name}: ${IMP.rows.length} filas leídas.` : `${f.name}: no he podido reconocer las columnas. Elígelas a mano.`) + avisoEntidadTxt(IMP.tarjeta, IMP.cuentaSug);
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
  if (IMP.tipo === 'cuenta' && movs.length >= 5 && !movs.some((m) => m.cents < 0)) {
    $('imp-resumen').innerHTML += '<br>⚠️ <b>Todos los importes son positivos.</b> Si en este extracto los gastos vienen en positivo, marca «Invertir signos»; si no, todo se contaría como ingreso.';
  }
  $('imp-importar').disabled = !nuevos.length;
  $('imp-importar').textContent = nuevos.length ? `Importar ${nuevos.length} movimientos` : 'No hay movimientos nuevos';
}

// Identificador estable: mismo movimiento → mismo id, aunque se suba el extracto otra vez (se numeran los idénticos del mismo día).
function idsMovs(movs, tipoImp = IMP.tipo, nombreArg) {
  const nombre = nombreArg || nombreImp() || '?';
  const vistos = new Map();
  return movs.map((m) => {
    const k = [tipoImp, nombre, m.fecha, m.cents, norm(m.concepto)].join('|');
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
      const cs = Array.isArray(S.meta.cuentas) ? S.meta.cuentas.slice() : [];
      if (!cs.includes(nombre)) cs.push(nombre);
      t.objectStore('meta').put({ k: 'cuentas', v: cs });
      t.objectStore('meta').put({ k: 'metaMod', v: modAjustes('cuentas') });
    } else if (!S.cards.includes(nombre)) {
      t.objectStore('meta').put({ k: 'tarjetas', v: [...S.cards, nombre] });
      t.objectStore('meta').put({ k: 'metaMod', v: modAjustes('tarjetas') });
    }
    await done(t);
    await cargarTodo();
    await registrarEntidad(nombre, IMP.tipo);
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


/* ---------- clasificar por grupos ---------- */
const LOTE = { grupos: [] };

function gruposLote(ing) {
  const g = new Map();
  for (const m of S.movs) {
    if (m.tipo !== (ing ? 'ingreso' : 'gasto') || m.ticketId || m.categoria || m.catManual) continue;
    const k = claveConcepto(m.concepto) || '(sin nombre)';
    let x = g.get(k);
    if (!x) { x = { k, ing: !!ing, n: 0, total: 0, nombres: new Map(), origenes: new Set() }; g.set(k, x); }
    const nom = limpiarConcepto(m.concepto);
    x.n++; x.total += ing ? m.cents : -m.cents; x.origenes.add(m.origen); x.nombres.set(nom, (x.nombres.get(nom) || 0) + 1);
  }
  return [...g.values()].sort((a, b) => Math.abs(b.total) - Math.abs(a.total));
}

function renderLote() {
  const gg = gruposLote(false), gi = gruposLote(true);
  LOTE.grupos = [...gg, ...gi];
  const nmov = (l) => l.reduce((a, g) => a + g.n, 0), tot = (l) => l.reduce((a, g) => a + g.total, 0);
  $('lote-info').textContent = LOTE.grupos.length
    ? `Estos movimientos aún no tienen categoría y están agrupados por comercio, de mayor a menor importe. Elige qué es cada comercio y se aplica a todos sus movimientos (y a los de los próximos extractos). Sin categoría: ${nmov(gg)} gastos (${fmt(tot(gg))}) en ${gg.length} grupos y ${nmov(gi)} ingresos (${fmt(tot(gi))}) en ${gi.length} grupos, de mayor a menor importe.`
    : '🎉 No queda nada sin categoría.';
  const opts = (cats) => cats.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join('');
  const fila = (g, i) => {
    const nom = [...g.nombres.entries()].sort((a, b) => b[1] - a[1])[0][0];
    const soloCuenta = !g.origenes.has('tarjeta');
    return `<div class="lote-g"><div class="lote-top"><b>${esc(nom)}</b><span>${g.n} mov. · ${fmt(g.total)}</span></div>` +
      `<select data-i="${i}"><option value="">Elegir…</option>${opts(g.ing ? catsIngreso() : S.cats)}${soloCuenta ? '<option value="@inversion">📈 Inversión (no es gasto)</option><option value="@traspaso">↔ Traspaso propio (no cuenta)</option>' : ''}${soloCuenta && !g.ing ? '<option value="@liquidacion">💳 Cargo mensual de la tarjeta (no cuenta)</option>' : ''}<option value="@ignorar">🚫 Ignorar (no cuenta)</option></select></div>`;
  };
  $('lote-lista').innerHTML = (gg.length ? '<h3>Gastos</h3>' : '') + gg.map((g, i) => fila(g, i)).join('') +
    (gi.length ? '<h3>Ingresos</h3>' : '') + gi.map((g, i) => fila(g, gg.length + i)).join('');
}

async function asignarGrupo(i, val) {
  const g = LOTE.grupos[i];
  if (!g || !val) return;
  const r = { ...(S.meta.reglas || {}) };
  const base = { ...(r[g.k] || {}) };
  delete base.t;
  if (val === '@traspaso') r[g.k] = { ...base, t: 'traspaso' };
  else if (val === '@inversion') r[g.k] = { ...base, t: 'inversion' };
  else if (val === '@liquidacion') r[g.k] = { ...base, t: 'liquidacion' };
  else if (val === '@ignorar') r[g.k] = { ...base, t: 'ignorar' };
  else r[g.k] = g.ing ? { ...base, ci: val } : { ...base, c: val };
  await setMeta('reglas', r);
  await conciliar();
  toast(`${g.n} movimiento${g.n === 1 ? '' : 's'} clasificado${g.n === 1 ? '' : 's'}`);
  renderLote();
  renderMovs();
}

async function reclasificarTodo() {
  const antes = S.movs.filter((m) => !m.categoria && m.tipo === 'gasto').length;
  const r = await conciliar();
  avisarSync();
  const despues = S.movs.filter((m) => !m.categoria && m.tipo === 'gasto').length;
  renderMovs();
  toast(`Hecho: ${r.cambios} movimientos cambiados. Sin categoría: ${antes} → ${despues}. Los que corregiste a mano no se tocan.`, 6000);
}

/* ---------- importar varios archivos de golpe ---------- */
async function importarVarios(files) {
  const ids = new Set(S.movs.map((m) => m.id));
  const ahora = new Date().toISOString();
  const lineas = [];
  let nuevosTotal = 0;
  const cuentas = Array.isArray(S.meta.cuentas) ? S.meta.cuentas.slice() : [];
  for (const f of files) {
    $('imp-info').textContent = `Leyendo ${f.name}…`;
    try {
      const rows = await leerArchivoFilas(f);
      const mapa = detectarColumnas(rows);
      if (!(mapa.fecha >= 0 && (mapa.importe >= 0 || mapa.cargo >= 0 || mapa.abono >= 0))) { lineas.push(`⚠️ ${f.name}: no reconozco las columnas. Súbelo suelto para elegirlas a mano.`); continue; }
      const tipo = IMP.tipo;                       // el tipo y la entidad los has elegido tú, valen para todos los archivos
      const nombre = nombreImp();
      const tj = tarjetaDelExtracto(rows);
      let inv = false;
      if (tipo === 'tarjeta') { const t = extraerMovs(rows, mapa, false).movs; inv = t.filter((x) => x.cents > 0).length > t.length / 2; }
      const { movs, pendientes } = extraerMovs(rows, mapa, inv);
      const nuevos = idsMovs(movs, tipo, nombre).filter((m) => !ids.has(m.id));
      nuevos.forEach((m) => ids.add(m.id));
      if (nuevos.length) {
        const t = db.transaction('movs', 'readwrite');
        nuevos.forEach((m) => t.objectStore('movs').put({
          id: m.id, origen: tipo, cuenta: nombre, fecha: m.fecha, concepto: m.concepto, cents: m.cents,
          tipo: '', categoria: '', ticketId: '', liqId: '', parId: '', manual: false, catManual: false, creado: ahora, modificado: ahora
        }));
        await done(t);
        if (tipo === 'cuenta' && !cuentas.includes(nombre)) { cuentas.push(nombre); await setMeta('cuentas', cuentas.slice()); }
        if (tipo === 'tarjeta' && !S.cards.includes(nombre)) await setMeta('tarjetas', [...S.cards, nombre]);
      }
      await registrarEntidad(nombre, tipo);
      nuevosTotal += nuevos.length;
      lineas.push(`✅ ${f.name} (${tipo === 'tarjeta' ? '💳' : '🏦'} ${nombre}): ${nuevos.length} nuevos de ${movs.length}${pendientes ? ` · ${pendientes} pendientes sin importar` : ''}${avisoEntidadTxt(tj, cuentaDelExtracto(rows))}`);
    } catch (e) { lineas.push(`⚠️ ${f.name}: ${e && e.message ? e.message : e}`); }
  }
  await cargarTodo();
  const r = await conciliar();
  avisarSync();
  const rev = porRevisar().length;
  const sinCat = gruposLote(false).length + gruposLote(true).length;
  $('imp-previa').hidden = true;
  $('imp-info').textContent = '';
  $('imp-resultado').hidden = false;
  $('imp-resultado').innerHTML = `<h2>Importados ${files.length} archivos</h2><p><b>${nuevosTotal}</b> movimientos nuevos.</p><ul class="res-lista">${lineas.map((l) => `<li>${esc(l)}</li>`).join('')}` +
    `<li>✅ ${r.conTicket} compras cuadradas con un ticket · 🔁 ${r.liquidaciones} cargos de tarjeta reconocidos · ↔️ ${r.traspasos} traspasos</li></ul>` +
    `<p>Siguiente paso: <b>clasificar por grupos</b> (${sinCat} grupos sin categoría) y revisar lo dudoso (${rev}).</p><button id="imp-lote" class="primario">Clasificar por grupos</button>`;
  $('imp-lote').onclick = () => { cerrarVista(); setTimeout(abrirLote, 50); };
  renderLista();
}

function abrirLote() {
  renderLote();
  abrirVista('lote', 'vista-lote');
}



/* ---------- mantenimiento de entidades bancarias ---------- */
const bajaEnt = (n) => { const b = (S.meta.entBajas || {})[n]; return !!b && b.vivo === false; };

// Lista de entidades de un tipo: las dadas de alta + las que ya tienen movimientos, sin las dadas de baja.
function entidadesDe(tipo) {
  const base = tipo === 'cuenta'
    ? [...(S.meta.cuentas || []), ...S.movs.filter((m) => m.origen === 'cuenta').map((m) => m.cuenta)]
    : [...S.cards.filter((c) => c !== 'Tarjeta principal' || S.movs.some((m) => m.cuenta === c) || S.tickets.some((t) => t.tarjeta === c)), ...S.movs.filter((m) => m.origen === 'tarjeta').map((m) => m.cuenta)];
  return [...new Set(base.filter(Boolean))].filter((n) => !bajaEnt(n)).sort((a, b) => a.localeCompare(b, 'es'));
}

async function setEntidades(tipo, lista, cambiosBajas) {
  if (cambiosBajas) await setMeta('entBajas', { ...(S.meta.entBajas || {}), ...cambiosBajas });
  await setMeta(tipo === 'cuenta' ? 'cuentas' : 'tarjetas', lista);
}

// Da de alta una entidad (o la «resucita» si se había dado de baja).
async function registrarEntidad(nombre, tipo) {
  nombre = String(nombre || '').trim();
  if (!nombre) return;
  const lista = tipo === 'cuenta' ? (S.meta.cuentas || []) : S.cards;
  const ahora = new Date().toISOString();
  if (!lista.includes(nombre) || bajaEnt(nombre)) await setEntidades(tipo, lista.includes(nombre) ? lista : [...lista, nombre], bajaEnt(nombre) || (S.meta.entBajas || {})[nombre] ? { [nombre]: { t: ahora, vivo: true } } : null);
}

function filasEntidades() {
  const out = [];
  for (const tipo of ['cuenta', 'tarjeta']) {
    for (const n of entidadesDe(tipo)) out.push({ n, tipo, movs: S.movs.filter((m) => m.cuenta === n).length, tickets: tipo === 'tarjeta' ? S.tickets.filter((t) => t.tarjeta === n).length : 0 });
  }
  return out;
}

function pintarEntidades() {
  const filas = filasEntidades();
  $('ent-lista').innerHTML = filas.length ? filas.map((f, i) =>
    `<div class="ent-fila"><div><b>${f.tipo === 'cuenta' ? '🏦' : '💳'} ${esc(f.n)}</b><small>${f.tipo === 'cuenta' ? 'Cuenta' : 'Tarjeta'} · ${f.movs} movimiento${f.movs === 1 ? '' : 's'}${f.tickets ? ` · ${f.tickets} ticket${f.tickets === 1 ? '' : 's'}` : ''}</small></div>` +
    `<span><button class="enlace" data-ent-accion="renombrar" data-i="${i}">✏️ Renombrar</button><button class="enlace" data-ent-accion="borrar" data-i="${i}">🗑️ Borrar</button></span></div>`).join('')
    : '<p class="nota">Todavía no hay entidades. Se crean al subir un extracto, o añádelas aquí.</p>';
  ENT.filas = filas;
}
const ENT = { filas: [], borrando: null };

async function crearEntidad() {
  const nombre = $('ent-nueva').value.trim();
  const tipo = $('ent-nueva-tipo').value;
  if (!nombre) { toast('Escribe el nombre de la entidad'); return; }
  if (entidadesDe(tipo).includes(nombre)) { toast('Esa entidad ya existe'); return; }
  await registrarEntidad(nombre, tipo);
  $('ent-nueva').value = '';
  pintarEntidades();
  toast(`«${nombre}» añadida`);
}

async function renombrarEntidad(f) {
  const nuevo = (window.prompt(`Nuevo nombre para «${f.n}»:\n(se cambia también en sus ${f.movs} movimientos${f.tickets ? ` y ${f.tickets} tickets` : ''} y en tus demás dispositivos)`, f.n) || '').trim();
  if (!nuevo || nuevo === f.n) return;
  const existe = entidadesDe(f.tipo).includes(nuevo);
  if (existe && !window.confirm(`Ya existe «${nuevo}». ¿Juntar «${f.n}» con ella?`)) return;
  const ahora = new Date().toISOString();
  const t = db.transaction(['movs', 'tickets'], 'readwrite');
  S.movs.filter((m) => m.cuenta === f.n).forEach((m) => t.objectStore('movs').put({ ...m, cuenta: nuevo, modificado: ahora }));
  if (f.tipo === 'tarjeta') S.tickets.filter((x) => x.tarjeta === f.n).forEach((x) => t.objectStore('tickets').put({ ...x, tarjeta: nuevo, modificado: ahora }));
  await done(t);
  const lista = f.tipo === 'cuenta' ? (S.meta.cuentas || []) : S.cards;
  await setEntidades(f.tipo, [...new Set([...lista.filter((n) => n !== f.n), nuevo])], { [f.n]: { t: ahora, vivo: false }, [nuevo]: { t: ahora, vivo: true } });
  await cargarTodo();
  avisarSync();
  pintarEntidades();
  renderLista();
  toast(`«${f.n}» ahora se llama «${nuevo}»`);
}

function abrirBorrarEntidad(f) {
  ENT.borrando = f;
  const otras = entidadesDe(f.tipo).filter((n) => n !== f.n);
  $('ent-panel-titulo').textContent = `Borrar «${f.n}»`;
  $('ent-panel-texto').textContent = f.movs || f.tickets
    ? `Tiene ${f.movs} movimientos${f.tickets ? ` y ${f.tickets} tickets` : ''}. ¿Qué hago con ellos?`
    : 'No tiene movimientos. Se quitará de la lista.';
  $('ent-panel-destino').innerHTML = (f.movs || f.tickets ? `<option value="">${f.movs ? 'Borrar también sus movimientos (se hace una copia antes)' : 'Dejar sus tickets como están'}</option>` : '<option value="">Quitar de la lista</option>') +
    otras.map((n) => `<option value="${esc(n)}">Moverlos a «${esc(n)}»</option>`).join('');
  $('ent-panel').hidden = false;
  $('ent-panel').scrollIntoView({ block: 'center' });
}

async function confirmarBorrarEntidad() {
  const f = ENT.borrando; if (!f) return;
  const destino = $('ent-panel-destino').value;
  $('ent-panel-ok').disabled = true;
  try {
    const ahora = new Date().toISOString();
    if (destino) {
      const t = db.transaction(['movs', 'tickets'], 'readwrite');
      S.movs.filter((m) => m.cuenta === f.n).forEach((m) => t.objectStore('movs').put({ ...m, cuenta: destino, modificado: ahora }));
      if (f.tipo === 'tarjeta') S.tickets.filter((x) => x.tarjeta === f.n).forEach((x) => t.objectStore('tickets').put({ ...x, tarjeta: destino, modificado: ahora }));
      await done(t);
    } else if (f.movs) {
      descargar(await construirCopia(), `copia-antes-de-borrar-${hoy()}.json`);
      await Sync.reiniciar({ id: 'r' + Date.now(), t: new Date().toISOString(), alcance: 'entidad', entidad: f.n, reglas: false });
    }
    const lista = f.tipo === 'cuenta' ? (S.meta.cuentas || []) : S.cards;
    await setEntidades(f.tipo, lista.filter((n) => n !== f.n), { [f.n]: { t: new Date().toISOString(), vivo: false } });
    await cargarTodo();
    avisarSync();
    toast(`«${f.n}» borrada`);
  } catch (e) { toast('No se pudo borrar: ' + (e && e.message ? e.message : e), 7000); }
  $('ent-panel').hidden = true;
  $('ent-panel-ok').disabled = false;
  ENT.borrando = null;
  pintarEntidades();
  renderLista();
}

/* ---------- borrar y empezar de nuevo ---------- */
const RS = { copia: false, ocupado: false };

function recuentoReinicio() {
  const al = $('rs-alcance').value;
  const ent = $('rs-entidad').value;
  const nm = al === 'entidad' ? S.movs.filter((m) => m.cuenta === ent).length : S.movs.length;
  if (al === 'todo') return `Se borrarán ${S.tickets.length} tickets (con sus fotos), ${nm} movimientos, el presupuesto, las categorías y tarjetas, y lo aprendido.`;
  return `Se borrarán ${nm} movimientos${al === 'entidad' ? ` de «${ent}»` : ''}. Los tickets, el presupuesto y las categorías se conservan.`;
}

function pintarReinicio() {
  const ents = [...new Set(S.movs.map((m) => m.cuenta).filter(Boolean))].sort();
  const sel = $('rs-entidad').value;
  $('rs-entidad').innerHTML = ents.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join('') || '<option value="">(no hay movimientos)</option>';
  if (ents.includes(sel)) $('rs-entidad').value = sel;
  const al = $('rs-alcance').value;
  $('rs-ent-fila').hidden = al !== 'entidad';
  $('rs-reglas-fila').hidden = al === 'todo';
  $('rs-resumen').textContent = recuentoReinicio();
  const ok = RS.copia && $('rs-texto').value.trim().toUpperCase() === 'BORRAR' && !RS.ocupado && !(al === 'entidad' && !ents.length);
  $('rs-borrar').disabled = !ok;
  $('rs-copia').textContent = RS.copia ? '✅ Copia descargada (puedes descargarla otra vez)' : '1. Descargar copia de seguridad';
}

async function ejecutarReinicio() {
  const al = $('rs-alcance').value;
  const ev = { id: 'r' + Date.now(), t: new Date().toISOString(), alcance: al, entidad: al === 'entidad' ? $('rs-entidad').value : '', reglas: al === 'todo' || $('rs-reglas').checked };
  RS.ocupado = true; pintarReinicio();
  $('rs-estado').textContent = 'Borrando…';
  try {
    await Sync.reiniciar(ev);
    $('rs-estado').textContent = '✅ Borrado en este dispositivo, en la nube y en los demás. Ya puedes volver a subir los extractos (Movimientos → Subir).';
    $('rs-texto').value = ''; RS.copia = false;
    toast('Borrado completado');
  } catch (e) {
    $('rs-estado').textContent = '⚠️ No se ha borrado todo: ' + (e && e.message ? e.message : e);
  }
  RS.ocupado = false;
  await cargarTodo();
  pintarReinicio();
  renderLista();
}

/* ---------- enlaces de la interfaz ---------- */
function enlazarBancos() {
  $('btn-movs').onclick = () => { MV.mes = S.month || mesActual(); MV.tab = 'todos'; abrirVista('movs', 'vista-movs'); renderMovs(); };
  $('movs-cerrar').onclick = cerrarVista;
  $('movs-subir').onclick = abrirImport;
  $('ent-nueva-btn').onclick = crearEntidad;
  $('ent-lista').onclick = (e) => { const b = e.target.closest('button[data-ent-accion]'); if (!b) return; const f = ENT.filas[Number(b.dataset.i)]; if (!f) return; if (b.dataset.entAccion === 'renombrar') renombrarEntidad(f); else abrirBorrarEntidad(f); };
  $('ent-panel-ok').onclick = confirmarBorrarEntidad;
  $('ent-panel-cancel').onclick = () => { $('ent-panel').hidden = true; ENT.borrando = null; };
  $('rs-alcance').onchange = pintarReinicio;
  $('rs-entidad').onchange = pintarReinicio;
  $('rs-texto').oninput = pintarReinicio;
  $('rs-copia').onclick = async () => {
    try { descargar(await construirCopia(), `copia-antes-de-borrar-${hoy()}.json`); RS.copia = true; await marcarCopia(); toast('Copia descargada. Guárdala en un sitio seguro.'); } catch (e) { toast('No se pudo preparar la copia: ' + (e && e.message ? e.message : e), 6000); }
    pintarReinicio();
  };
  $('rs-borrar').onclick = () => { if (!window.Sync) { toast('La sincronización no está disponible'); return; } ejecutarReinicio(); };
  $('movs-lote').onclick = abrirLote;
  $('home-lote').onclick = abrirLote;
  $('movs-reclas').onclick = reclasificarTodo;
  $('lote-cerrar').onclick = cerrarVista;
  $('lote-lista').onchange = (e) => { const sel = e.target.closest('select[data-i]'); if (sel) asignarGrupo(Number(sel.dataset.i), sel.value); };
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
  $('imp-nombre').onchange = () => { $('imp-nuevo').hidden = $('imp-nombre').value !== '__nuevo'; pasoArchivo(); if (IMP.rows) actualizarPrevia(); };
  $('imp-nuevo').oninput = () => { pasoArchivo(); if (IMP.rows) actualizarPrevia(); };
  $('imp-archivo').onchange = (e) => alElegirExtracto(e.target);
  const col = (id, clave, multi) => { $(id).onchange = (e) => { const v = Number(e.target.value); if (multi) IMP.mapa.concepto = v >= 0 ? [v] : []; else IMP.mapa[clave] = v; actualizarPrevia(); }; };
  col('imp-c-fecha', 'fecha'); col('imp-c-concepto', 'concepto', true); col('imp-c-importe', 'importe'); col('imp-c-cargo', 'cargo'); col('imp-c-abono', 'abono');
  $('imp-invertir').onchange = actualizarPrevia;
  $('imp-importar').onclick = importarExtracto;
  $('mov-cerrar').onclick = cerrarVista;
  $('mov-guardar').onclick = guardarMov;
  $('mov-tipo').onchange = () => pintarCatsMov($('mov-tipo').value, '');
  $('mov-auto').onclick = movAutomatico;
  $('mov-ver-ticket').onclick = () => { if (MOV && MOV.ticketId) { abrirForm(MOV.ticketId); } };
}

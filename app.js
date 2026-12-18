'use strict';
/* Tickets de tarjeta — PWA personal. Los datos viven en IndexedDB de este dispositivo y, si se inicia sesión, se sincronizan con Firebase (sync.js). */

const $ = (id) => document.getElementById(id);
const DEF_CATS = ['Alimentación', 'Restaurantes', 'Combustible', 'Transporte', 'Ocio', 'Salud', 'Hogar', 'Ropa', 'Compras', 'Suscripciones', 'Otros'];
const DEF_CARDS = ['Tarjeta principal'];
const EUR = new Intl.NumberFormat('es-ES', { style: 'currency', currency: 'EUR' });

const S = {
  tickets: [],
  movs: [],           // movimientos bancarios importados (cuenta y tarjeta)
  inversiones: [],    // movimientos clasificados como inversión (dinero invertido, no es gasto)
  ingresos: [],       // ingresos de la cuenta (movimientos clasificados como ingreso)
  items: [],          // gasto unificado: tickets + movimientos que no tienen ticket (ver bancos.js)
  catAbierta: null,   // categoría desplegada en el gráfico de la pantalla principal
  canal: '',          // '' = todo, 'tarjeta' o 'cuenta'
  cats: [],
  cards: [],
  month: null,        // 'YYYY-MM' o null = todos
  fCat: '', fCard: '', q: '',
  editing: null,      // id del ticket en edición
  cat: '',
  tarjetaTocada: false,
  fotoBlob: null,
  fotoCambiada: false,
  fotoUrl: null,
  ocrFuente: null,
  ocrToken: 0,
  fechaTocada: false,
  meta: {},
  pres: { total: null, cats: {} }
};

/* ---------- utilidades ---------- */
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const norm = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const pad2 = (n) => String(n).padStart(2, '0');
const hoy = () => { const d = new Date(); return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; };
const mesActual = () => hoy().slice(0, 7);
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : 'id-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10));

function parseImporte(txt) {
  let s = String(txt || '').replace(/[€\s]/g, '');
  if (!s) return NaN;
  if (s.includes(',') && s.includes('.')) s = s.replace(/\./g, '').replace(',', '.');
  else s = s.replace(',', '.');
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return NaN;
  return Math.round(parseFloat(s) * 100);
}
const fmt = (cents) => EUR.format(cents / 100);
const centsATexto = (c) => (c / 100).toFixed(2).replace('.', ',');

function toast(msg, ms = 2600) {
  const t = $('toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { t.hidden = true; }, ms);
}

function icono(cat) {
  const c = norm(cat);
  if (c.includes('alimen')) return '🛒';
  if (c.includes('restaur')) return '🍽️';
  if (c.includes('combust') || c.includes('gasol')) return '⛽';
  if (c.includes('transp')) return '🚌';
  if (c.includes('ocio')) return '🎬';
  if (c.includes('salud') || c.includes('farma')) return '💊';
  if (c.includes('hogar')) return '🏠';
  if (c.includes('ropa')) return '👕';
  if (c.includes('compra')) return '🛍️';
  if (c.includes('suscrip')) return '🔁';
  return '🧾';
}

/* ---------- IndexedDB ---------- */
let db;
const req = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const done = (t) => new Promise((res, rej) => { t.oncomplete = () => res(); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error || new Error('Transacción cancelada')); });

function abrirDB() {
  return new Promise((res, rej) => {
    const r = indexedDB.open('tickets-tarjeta', 2);
    r.onupgradeneeded = () => {
      const d = r.result;
      if (!d.objectStoreNames.contains('tickets')) d.createObjectStore('tickets', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('fotos')) d.createObjectStore('fotos', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('meta')) d.createObjectStore('meta', { keyPath: 'k' });
      if (!d.objectStoreNames.contains('movs')) d.createObjectStore('movs', { keyPath: 'id' });
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}

async function cargarTodo() {
  const t = db.transaction(['tickets', 'meta', 'movs'], 'readonly');
  const [tickets, metas, movs] = await Promise.all([req(t.objectStore('tickets').getAll()), req(t.objectStore('meta').getAll()), req(t.objectStore('movs').getAll())]);
  S.tickets = tickets;
  S.movs = movs;
  invalidarCopia();
  S.meta = {};
  metas.forEach((m) => { S.meta[m.k] = m.v; });
  S.cats = Array.isArray(S.meta.categorias) && S.meta.categorias.length ? S.meta.categorias : DEF_CATS.slice();
  S.cards = Array.isArray(S.meta.tarjetas) && S.meta.tarjetas.length ? S.meta.tarjetas : DEF_CARDS.slice();
  const pr = S.meta.presupuesto || {};
  S.pres = { total: Number.isInteger(pr.total) && pr.total > 0 ? pr.total : null, cats: pr.cats && typeof pr.cats === 'object' ? pr.cats : {} };
  S.items = construirItems();
  S.ingresos = construirIngresos();
  S.inversiones = construirInversiones();
}

const SYNC_META = ['categorias', 'tarjetas', 'presupuesto', 'cuentas', 'reglas', 'entBajas'];
// Anota cuándo se cambió cada ajuste, para que la sincronización sepa cuál es el más reciente.
const modAjustes = (...ks) => { const m = { ...(S.meta.metaMod || {}) }; const ahora = new Date().toISOString(); ks.forEach((k) => { m[k] = ahora; }); return m; };
const avisarSync = () => { if (window.Sync) Sync.cambio(); };

async function setMeta(k, v) {
  const t = db.transaction('meta', 'readwrite');
  t.objectStore('meta').put({ k, v });
  const sync = SYNC_META.includes(k);
  const mm = sync ? modAjustes(k) : null;
  if (sync) t.objectStore('meta').put({ k: 'metaMod', v: mm });
  await done(t);
  S.meta[k] = v;
  if (sync) { S.meta.metaMod = mm; avisarSync(); }
  invalidarCopia();
}

/* ---------- navegación ---------- */
function mostrar(id) {
  document.querySelectorAll('.vista').forEach((v) => { v.hidden = v.id !== id; });
  if (id !== 'vista-lista') window.scrollTo(0, 0);
}
function abrirVista(nombre, id) {
  history.pushState({ v: nombre }, '');
  mostrar(id);
}
function cerrarVista() {
  if (history.state && history.state.v) history.back();
  else { mostrar('vista-lista'); renderLista(); }
}
window.addEventListener('popstate', () => {
  const v = history.state && history.state.v;
  cerrarVisor();
  if (v === 'form') mostrar('vista-form');
  else if (v === 'ajustes') mostrar('vista-ajustes');
  else if (v === 'resumen') mostrar('vista-resumen');
  else if (v === 'movs') { mostrar('vista-movs'); renderMovs(); }
  else if (v === 'import') mostrar('vista-import');
  else if (v === 'mov') mostrar('vista-mov');
  else if (v === 'lote') { mostrar('vista-lote'); renderLote(); }
  else { mostrar('vista-lista'); renderLista(); }
});

/* ---------- listado ---------- */
function filtrados(sinEntidad) {
  const q = norm(S.q);
  return S.items.filter((t) =>
    (!S.month || t.fecha.startsWith(S.month)) &&
    (!S.canal || t.canal === S.canal) &&
    (!S.fCat || t.categoria === S.fCat) &&
    (sinEntidad || !S.fCard || t.tarjeta === S.fCard) &&
    (!q || norm(t.comercio).includes(q) || norm(t.nota).includes(q))
  ).sort((a, b) => (b.fecha.localeCompare(a.fecha)) || ((b.creado || '').localeCompare(a.creado || '')));
}



/* Barras de gasto por categoría (pantalla principal y gráficos ampliados). */
function htmlTk(t) {
  const meta = [t.categoria || 'Sin categoría', t.tarjeta, t.nota].filter(Boolean).join(' · ');
  const lbl = t.tipo === 'mov' && t.canal === 'tarjeta' ? ' <small class="etq">sin ticket</small>' : '';
  return `<button class="tk" data-id="${esc(t.id)}" data-tipo="${t.tipo}"><span class="ic">${icono(t.categoria)}</span><span class="com">${esc(t.comercio)}${t.tieneFoto ? ' 📷' : ''}${lbl}</span><span class="imp">${fmt(t.cents)}</span><span class="meta">${esc(t.fecha.split('-').reverse().join('/') + ' · ' + meta)}</span></button>`;
}

function htmlCategorias(lista, total, conPres, interactivo) {
  const por = new Map();
  lista.forEach((t) => { const k = t.categoria || ''; por.set(k, (por.get(k) || 0) + t.cents); });
  if (conPres) Object.keys(S.pres.cats).forEach((c) => { if (!por.has(c)) por.set(c, 0); });
  const filas = [...por.entries()].sort((a, b) => b[1] - a[1]);
  if (!filas.length) return '<p class="nota-grafico">No hay gastos en este periodo.</p>';
  const max = Math.max(1, ...filas.map((f) => f[1]));
  return filas.map(([c, v]) => {
    const lim = conPres ? S.pres.cats[c] : null;
    const vt = lim ? lista.filter((t) => (t.categoria || '') === c && t.canal === 'tarjeta').reduce((s, t) => s + t.cents, 0) : 0;   // el límite solo cuenta tarjeta
    const est = lim ? estadoPres(vt, lim) : '';
    const pr = lim ? `<div class="cat-pres ${est === 'superado' ? 'mal' : est ? 'med' : ''}">Límite de tarjeta ${fmt(lim)} · gastado ${fmt(vt)} (${Math.round(vt / lim * 100)} %) · ${saldoTxt(lim - vt)}</div>` : '';
    const abierta = interactivo && S.catAbierta === c;
    const det = abierta ? '<div class="cat-det">' + lista.filter((t) => (t.categoria || '') === c).sort((a, b) => b.fecha.localeCompare(a.fecha)).map(htmlTk).join('') +
      `<p class="nota-grafico">Total: <b>${fmt(v)}</b>. Toca un gasto para editarlo.</p></div>` : '';
    return `<div class="cat-fila${interactivo ? ' cat-click' : ''}"${interactivo ? ` data-cat="${esc(c)}" role="button" aria-expanded="${abierta}"` : ''}><div class="cat-top"><span>${icono(c)} ${esc(c || 'Sin categoría')}${interactivo ? (abierta ? ' ▾' : ' ▸') : ''}</span><span>${fmt(v)}${total ? ' · ' + Math.round(v / total * 100) + ' %' : ''}</span></div>` +
           `<div class="rail"><i class="${est}" style="width:${v ? Math.max(3, Math.round(v / max * 100)) : 0}%"></i></div>${pr}</div>${det}`;
  }).join('');
}

function renderLista() {
  // mes
  if (S.month) {
    const [y, m] = S.month.split('-').map(Number);
    $('mes-label').textContent = cap(new Date(y, m - 1, 1).toLocaleDateString('es-ES', { month: 'long', year: 'numeric' }));
  } else $('mes-label').textContent = 'Todos los meses';

  if (!S.movs.length) S.canal = '';
  $('canal-tabs').hidden = !S.movs.length;
  document.querySelectorAll('#canal-tabs button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.canal === S.canal)));
  const lista = filtrados();
  const total = lista.reduce((s, t) => s + t.cents, 0);
  $('total-importe').textContent = fmt(total);
  const hayMov = S.movs.length > 0;
  const suma = (c) => lista.filter((t) => t.canal === c).reduce((a, t) => a + t.cents, 0);
  $('total-n').textContent = hayMov
    ? `${lista.length} gasto${lista.length === 1 ? '' : 's'}` + (!S.canal ? ` · 💳 ${fmt(suma('tarjeta'))} + 🏦 ${fmt(suma('cuenta'))}` : '')
    : `${lista.length} ticket${lista.length === 1 ? '' : 's'}`;
  renderPresLinea();
  // ingresos, gastos y saldo del periodo (solo si hay movimientos del banco)
  const ing = S.ingresos.filter((t) => (!S.month || t.fecha.startsWith(S.month)) && (!S.canal || t.canal === S.canal) && (!S.fCard || t.tarjeta === S.fCard)).reduce((s, t) => s + t.cents, 0);
  const inv = S.inversiones.filter((t) => (!S.month || t.fecha.startsWith(S.month)) && (!S.canal || t.canal === S.canal) && (!S.fCard || t.tarjeta === S.fCard)).reduce((s, t) => s + t.cents, 0);
  $('balance').hidden = !S.movs.length || !!S.fCat;
  $('balance').innerHTML = `<span class="pos">⬆ Ingresos <b>${fmt(ing)}</b></span><span class="neg">⬇ Gastos <b>${fmt(total)}</b></span><span class="${ing - total < 0 ? 'neg' : 'pos'}">Saldo <b>${fmt(ing - total)}</b></span>${inv ? `<span class="inv">📈 Invertido <b>${fmt(inv)}</b></span>` : ''}`;

  // filtro y desglose por entidad (banco, cuenta o tarjeta)
  const ents = [...new Set([...S.items, ...S.ingresos, ...S.inversiones].map((t) => t.tarjeta).filter(Boolean))].sort();
  if (S.fCard && !ents.includes(S.fCard)) S.fCard = '';
  $('f-entidad').hidden = ents.length < 2;
  $('f-entidad').innerHTML = '<option value="">Todas las entidades</option>' + ents.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join('');
  $('f-entidad').value = S.fCard;
  const porEnt = new Map();
  filtrados(true).forEach((t) => porEnt.set(t.tarjeta || 'Sin entidad', (porEnt.get(t.tarjeta || 'Sin entidad') || 0) + t.cents));
  $('ent-bloque').hidden = porEnt.size < 2;
  if (porEnt.size >= 2) {
    const fl = [...porEnt.entries()].sort((x, y2) => y2[1] - x[1]), mx = Math.max(1, fl[0][1]), tt = fl.reduce((q2, e) => q2 + e[1], 0);
    $('desglose-ent').innerHTML = fl.map(([c, v]) => `<div class="cat-fila cat-click" data-ent="${esc(c)}" role="button"><div class="cat-top"><span>${S.fCard === c ? '✔ ' : ''}${esc(c)}</span><span>${fmt(v)}${tt ? ' · ' + Math.round(v / tt * 100) + ' %' : ''}</span></div><div class="rail"><i style="width:${Math.max(3, Math.round(v / mx * 100))}%"></i></div></div>`).join('') + '<p class="nota-grafico">Toca una entidad para ver solo sus gastos; vuelve a tocarla para quitar el filtro.</p>';
  }
  const sinCat = S.movs.length ? gruposLote(false).length + gruposLote(true).length : 0;
  $('home-lote').hidden = !sinCat;
  $('home-lote').textContent = `🗂️ Clasificar ${sinCat} comercio${sinCat === 1 ? '' : 's'} sin categoría`;

  // gráfico de gasto por categoría
  const conPres = !!S.month && Object.keys(S.pres.cats).length > 0;
  $('home-grafico').hidden = !lista.length;
  $('desglose').innerHTML = lista.length ? htmlCategorias(lista, total, conPres, true) : '';
  $('lista-titulo').hidden = !lista.length;
  $('lista-titulo').textContent = hayMov ? 'Gastos' : 'Tickets';

  // lista agrupada por día
  const cont = $('lista');
  let html = '', dia = '';
  for (const t of lista) {
    if (t.fecha !== dia) {
      dia = t.fecha;
      const d = new Date(t.fecha + 'T00:00:00');
      const opts = S.month ? { weekday: 'long', day: 'numeric', month: 'long' } : { weekday: 'short', day: 'numeric', month: 'long', year: 'numeric' };
      html += `<div class="dia">${esc(cap(d.toLocaleDateString('es-ES', opts)))}</div>`;
    }
    const meta = [t.categoria || 'Sin categoría', t.tarjeta, t.nota].filter(Boolean).join(' · ');
    const lbl = t.tipo === 'mov' && t.canal === 'tarjeta' ? ' <small class="etq">sin ticket</small>' : '';
    html += `<button class="tk" data-id="${esc(t.id)}" data-tipo="${t.tipo}"><span class="ic">${icono(t.categoria)}</span><span class="com">${esc(t.comercio)}${t.tieneFoto ? ' 📷' : ''}${lbl}</span><span class="imp">${fmt(t.cents)}</span><span class="meta">${esc(meta)}</span></button>`;
  }
  cont.innerHTML = html;
  $('vacio').hidden = lista.length > 0;
  renderAviso();
}

function renderAviso() {
  const ult = S.meta.ultimaCopia;
  const dias = ult ? Math.floor((Date.now() - new Date(ult).getTime()) / 86400000) : null;
  const necesita = S.tickets.length > 0 && (dias === null || dias >= 30);
  $('aviso-copia').hidden = !necesita;
  if (necesita) $('aviso-texto').textContent = dias === null ? 'Aún no has hecho ninguna copia de seguridad.' : `Llevas ${dias} días sin copia de seguridad.`;
}

/* ---------- foto ---------- */
async function comprimir(file, max = 1400, calidad = 0.7) {
  let bmp;
  try { bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }); }
  catch (_) {
    bmp = await new Promise((res, rej) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); res(img); };
      img.onerror = () => { URL.revokeObjectURL(url); rej(new Error('Imagen no válida')); };
      img.src = url;
    });
  }
  const w0 = bmp.width, h0 = bmp.height;
  const k = Math.min(1, max / Math.max(w0, h0));
  const c = document.createElement('canvas');
  c.width = Math.round(w0 * k); c.height = Math.round(h0 * k);
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  if (bmp.close) bmp.close();
  return new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('No se pudo comprimir'))), 'image/jpeg', calidad));
}

function pintarFoto() {
  if (S.fotoUrl) { URL.revokeObjectURL(S.fotoUrl); S.fotoUrl = null; }
  if (S.fotoBlob) {
    S.fotoUrl = URL.createObjectURL(S.fotoBlob);
    $('foto-img').src = S.fotoUrl;
  }
  $('foto-preview').hidden = !S.fotoBlob;
  $('foto-quitar').hidden = !S.fotoBlob;
  $('btn-leer').hidden = !S.fotoBlob;
}

async function alElegirFoto(input) {
  const f = input.files && input.files[0];
  input.value = '';
  if (!f) return;
  try {
    S.fotoBlob = await comprimir(f);
    S.fotoCambiada = true;
    S.ocrFuente = f;
    pintarFoto();
    leerTicket();
  } catch (e) { toast('No se pudo procesar la foto'); }
}

/* ---------- lectura automática del ticket (OCR local) ---------- */
function resetOCR() {
  S.ocrToken++;
  S.ocrFuente = null;
  $('ocr-estado').textContent = '';
  $('ocr-estado').hidden = true;
  $('ocr-det').hidden = true;
  $('ocr-texto').textContent = '';
  $('btn-leer').disabled = false;
  document.querySelectorAll('.sugerido').forEach((el) => el.classList.remove('sugerido'));
}

function marcar(el) { el.classList.add('sugerido'); }

function aplicarLectura(r) {
  const nuevo = !S.editing;
  const hechos = [];
  if (r.cents && !$('f-importe').value.trim()) { $('f-importe').value = centsATexto(r.cents); marcar($('f-importe')); }
  if (r.cents) hechos.push(fmt(r.cents) + (r.confImporte === 'baja' ? ' (dudoso)' : ''));
  if (r.comercio && !$('f-comercio').value.trim()) { $('f-comercio').value = r.comercio; marcar($('f-comercio')); }
  if (r.comercio) hechos.push(r.comercio);
  if (r.fecha && nuevo && !S.fechaTocada) { $('f-fecha').value = r.fecha; marcar($('f-fecha')); }
  if (r.fecha) hechos.push(r.fecha.split('-').reverse().join('/'));
  autocompletar();
  if (r.categoria && !S.cat) { S.cat = r.categoria; pintarChips(); }
  if (S.cat) hechos.push(S.cat);
  if (r.ult4 && !S.tarjetaTocada) {
    const alias = S.cards.find((c) => c.includes(r.ult4));
    if (alias) { pintarTarjetas(alias); marcar($('f-tarjeta-sel')); hechos.push(alias); }
  }
  const falta = [];
  if (!r.cents) falta.push('el importe');
  if (!r.comercio) falta.push('el comercio');
  if (!r.fecha) falta.push('la fecha');
  const est = $('ocr-estado');
  est.className = 'ocr-estado' + (r.cents ? '' : ' error');
  est.textContent = (hechos.length ? 'Leído: ' + hechos.join(' · ') + '. Revisa los datos marcados en naranja antes de guardar.' : 'No he podido leer datos del ticket.') +
    (falta.length ? ' No he encontrado ' + falta.join(', ') + '.' : '');
  est.hidden = false;
  $('ocr-texto').textContent = r.texto || '(sin texto)';
  $('ocr-det').hidden = false;
}

async function leerTicket() {
  const fuente = S.ocrFuente || S.fotoBlob;
  if (!fuente) return;
  const token = ++S.ocrToken;
  const est = $('ocr-estado');
  est.className = 'ocr-estado'; est.hidden = false;
  est.textContent = 'Preparando el lector… (la primera vez tarda un poco más)';
  $('btn-leer').disabled = true;
  try {
    const r = await Lector.leer(fuente, {
      cats: S.cats,
      progreso: (m) => {
        if (token !== S.ocrToken) return;
        if (m.status === 'recognizing text') est.textContent = `Leyendo ticket… ${Math.round((m.progress || 0) * 100)}%`;
        else est.textContent = 'Preparando el lector… (la primera vez tarda un poco más)';
      }
    });
    if (token !== S.ocrToken) return;
    aplicarLectura(r);
  } catch (e) {
    if (token !== S.ocrToken) return;
    est.className = 'ocr-estado error';
    est.textContent = 'No se pudo leer el ticket' + (navigator.onLine ? '.' : ' (la primera vez hace falta conexión para preparar el lector).') + ' Introduce los datos a mano.';
  } finally {
    if (token === S.ocrToken) $('btn-leer').disabled = false;
  }
}

/* ---------- formulario ---------- */
function pintarChips() {
  const cats = [...new Set([...S.cats, ...(S.cat ? [S.cat] : [])])];
  $('chips').innerHTML = cats.map((c) => `<button type="button" class="chip" data-cat="${esc(c)}" aria-pressed="${c === S.cat}">${icono(c)} ${esc(c)}</button>`).join('');
}

function pintarTarjetas(sel) {
  const lista = [...new Set([...S.cards, ...(sel ? [sel] : [])])];
  $('f-tarjeta-sel').innerHTML = lista.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join('');
  $('f-tarjeta-sel').value = sel && lista.includes(sel) ? sel : lista[0];
}

function pintarSugerencias() {
  const q = norm($('f-comercio').value);
  const n = new Map();
  S.tickets.forEach((t) => n.set(t.comercio, (n.get(t.comercio) || 0) + 1));
  let lista = [...n.entries()].sort((a, b) => b[1] - a[1]).map(([c]) => c);
  if (q) lista = lista.filter((c) => norm(c).includes(q) && norm(c) !== q).sort((a, b) => (norm(b).startsWith(q) ? 1 : 0) - (norm(a).startsWith(q) ? 1 : 0));
  $('sug-comercios').innerHTML = lista.slice(0, 6).map((c) => `<button type="button" class="chip peq" data-c="${esc(c)}">${esc(c)}</button>`).join('');
}

async function abrirForm(id) {
  const t = id ? S.tickets.find((x) => x.id === id) : null;
  S.editing = t ? t.id : null;
  resetOCR();
  S.fotoBlob = null; S.fotoCambiada = false; S.tarjetaTocada = !!t; S.fechaTocada = false;
  $('form-titulo').textContent = t ? 'Editar ticket' : 'Nuevo ticket';
  $('form-eliminar').hidden = !t;
  $('f-importe').value = t ? centsATexto(t.cents) : '';
  $('f-comercio').value = t ? t.comercio : '';
  $('f-fecha').value = t ? t.fecha : hoy();
  $('f-nota').value = t ? (t.nota || '') : '';
  S.cat = t ? t.categoria : '';
  pintarChips();
  pintarTarjetas(t ? t.tarjeta : S.meta.ultimaTarjeta);
  pintarSugerencias();
  if (t && t.tieneFoto) {
    try { const r = await req(db.transaction('fotos').objectStore('fotos').get(t.id)); S.fotoBlob = r ? r.blob : null; } catch (_) { /* sin foto */ }
  }
  pintarFoto();
  abrirVista('form', 'vista-form');
}

function autocompletar() {
  if (S.editing) return;
  const c = norm($('f-comercio').value);
  if (!c) return;
  const prev = S.tickets.filter((t) => norm(t.comercio) === c).sort((a, b) => (b.creado || '').localeCompare(a.creado || ''))[0];
  if (!prev) return;
  if (!S.cat && prev.categoria) { S.cat = prev.categoria; pintarChips(); }
  if (!S.tarjetaTocada && prev.tarjeta) pintarTarjetas(prev.tarjeta);
}

async function guardar(ev) {
  if (ev) ev.preventDefault();
  const cents = parseImporte($('f-importe').value);
  const comercio = $('f-comercio').value.trim();
  const fecha = $('f-fecha').value;
  if (!(cents > 0)) { toast('Importe no válido'); $('f-importe').focus(); return; }
  if (!comercio) { toast('Indica el comercio'); $('f-comercio').focus(); return; }
  if (!fecha) { toast('Indica la fecha'); return; }

  S.ocrToken++;
  const previo = S.editing ? S.tickets.find((x) => x.id === S.editing) : null;
  const ahora = new Date().toISOString();
  const tk = {
    id: previo ? previo.id : uid(),
    fecha, comercio, cents,
    categoria: S.cat || '',
    tarjeta: $('f-tarjeta-sel').value || '',
    nota: $('f-nota').value.trim(),
    tieneFoto: !!S.fotoBlob,
    creado: previo ? previo.creado : ahora,
    modificado: ahora,
    fotoV: (S.fotoCambiada || !previo) ? ahora : (previo.fotoV || previo.creado)
  };
  try {
    const t = db.transaction(['tickets', 'fotos', 'meta'], 'readwrite');
    t.objectStore('tickets').put(tk);
    if (S.fotoCambiada || !previo) {
      if (S.fotoBlob) t.objectStore('fotos').put({ id: tk.id, blob: S.fotoBlob, fotoV: tk.fotoV });
      else t.objectStore('fotos').delete(tk.id);
    }
    t.objectStore('meta').put({ k: 'ultimaTarjeta', v: tk.tarjeta });
    await done(t);
    S.meta.ultimaTarjeta = tk.tarjeta;
  } catch (e) {
    toast('Error al guardar: ' + (e && e.message ? e.message : e), 5000);
    return;
  }
  await cargarTodo();
  if (S.movs.length) await conciliar();
  avisarSync();
  if (S.month && !fecha.startsWith(S.month)) S.month = fecha.slice(0, 7);
  const avisos = avisosPresupuesto(tk, previo);
  if (avisos.length) toast((previo ? 'Ticket actualizado. ' : 'Ticket guardado. ') + avisos.join(' · '), 7000);
  else toast(previo ? 'Ticket actualizado' : 'Ticket guardado');
  cerrarVista();
}

async function eliminar() {
  if (!S.editing) return;
  if (!confirm('¿Eliminar este ticket y su foto? No se puede deshacer.')) return;
  const t = db.transaction(['tickets', 'fotos', 'meta'], 'readwrite');
  t.objectStore('tickets').delete(S.editing);
  t.objectStore('fotos').delete(S.editing);
  // Se recuerda el borrado para que la sincronización lo propague a los demás dispositivos.
  t.objectStore('meta').put({ k: 'borrados', v: { ...(S.meta.borrados || {}), [S.editing]: new Date().toISOString() } });
  await done(t);
  await cargarTodo();
  if (S.movs.length) await conciliar();
  avisarSync();
  toast('Ticket eliminado');
  cerrarVista();
}

/* ---------- visor ---------- */
function abrirVisor() {
  if (!S.fotoUrl) return;
  $('visor-img').src = S.fotoUrl;
  $('visor').hidden = false;
  history.pushState({ v: 'visor' }, '');
}
function cerrarVisor() { $('visor').hidden = true; }

/* ---------- copias de seguridad ---------- */
const aDataURL = (blob) => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = () => rej(r.error); r.readAsDataURL(blob); });

async function construirCopia() {
  const t = db.transaction(['tickets', 'fotos', 'movs'], 'readonly');
  const [tickets, fotos, movs] = await Promise.all([req(t.objectStore('tickets').getAll()), req(t.objectStore('fotos').getAll()), req(t.objectStore('movs').getAll())]);
  const mapa = new Map(fotos.map((f) => [f.id, f.blob]));
  const salida = [];
  for (const tk of tickets) {
    const blob = mapa.get(tk.id);
    salida.push({ ...tk, foto: blob ? await aDataURL(blob) : null });
  }
  const data = { app: 'tickets-tarjeta', version: 1, exportado: new Date().toISOString(), ajustes: { categorias: S.cats, tarjetas: S.cards, presupuesto: S.pres, cuentas: S.meta.cuentas || [], reglas: S.meta.reglas || {} }, tickets: salida, movimientos: movs };
  return new Blob([JSON.stringify(data)], { type: 'application/json' });
}
const nombreCopia = () => `tickets-copia-${hoy()}.json`;

function descargar(blob, nombre) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = nombre;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

async function marcarCopia() { await setMeta('ultimaCopia', new Date().toISOString()); pintarAjustes(); renderAviso(); }

async function exportar() {
  try {
    if (!S.tickets.length) { toast('No hay tickets que guardar'); return; }
    descargar(await construirCopia(), nombreCopia());
    await marcarCopia();
    toast('Copia descargada');
  } catch (e) { toast('Error en la copia: ' + e.message, 5000); }
}

// El menú de compartir de Android solo se abre si se pide justo al pulsar el botón (activación del usuario).
// Por eso la copia se prepara antes, al abrir Ajustes, y aquí solo se envía.
var copiaPreparada = null, preparando = null, generacion = 0;
function invalidarCopia() { copiaPreparada = null; generacion++; }
function prepararCopia() {
  if (copiaPreparada || preparando) return preparando;
  const g = generacion;
  preparando = construirCopia().then((b) => { if (g === generacion) copiaPreparada = b; }).catch(() => {}).finally(() => { preparando = null; });
  return preparando;
}

function compartir() {
  if (!S.tickets.length) { toast('No hay tickets que guardar'); return; }
  if (!copiaPreparada) { prepararCopia(); toast('Preparando la copia… pulsa de nuevo en un momento'); return; }
  const blob = copiaPreparada;
  const file = new File([blob], nombreCopia(), { type: 'application/json' });
  navigator.share({ files: [file], title: 'Copia de tickets' })
    .then(() => marcarCopia().then(() => toast('Copia compartida')))
    .catch((e) => {
      if (e && e.name === 'AbortError') return; // el usuario canceló
      descargar(blob, nombreCopia());
      marcarCopia();
      toast('No se pudo compartir. La copia se ha descargado en el móvil (carpeta Descargas); súbela a Drive desde ahí.', 8000);
    });
}

async function importar(input) {
  const f = input.files && input.files[0];
  input.value = '';
  if (!f) return;
  try {
    const data = JSON.parse(await f.text());
    if (!data || data.app !== 'tickets-tarjeta' || !Array.isArray(data.tickets)) throw new Error('El archivo no es una copia de esta app');
    const existentes = new Set(S.tickets.map((t) => t.id));
    const nuevos = [];
    for (const raw of data.tickets) {
      if (!raw || !raw.id || existentes.has(raw.id)) continue;
      const cents = Number.isInteger(raw.cents) ? raw.cents : NaN;
      if (!(cents > 0) || !/^\d{4}-\d{2}-\d{2}$/.test(raw.fecha || '') || !raw.comercio) continue;
      let blob = null;
      if (typeof raw.foto === 'string' && raw.foto.startsWith('data:image/')) blob = await (await fetch(raw.foto)).blob();
      nuevos.push({
        tk: {
          id: String(raw.id), fecha: raw.fecha, comercio: String(raw.comercio), cents,
          categoria: String(raw.categoria || ''), tarjeta: String(raw.tarjeta || ''), nota: String(raw.nota || ''),
          tieneFoto: !!blob, creado: raw.creado || new Date().toISOString(), modificado: raw.modificado || raw.creado || new Date().toISOString(),
          fotoV: raw.fotoV || raw.modificado || raw.creado || new Date().toISOString()
        }, blob
      });
    }
    // Lo restaurado después de un «borrar y empezar de nuevo» debe contar como nuevo, para que la sincronización no lo descarte.
    const ahoraR = new Date().toISOString();
    for (const x of nuevos) if (window.Sync && Sync.cubierto('ticket', x.tk)) { x.tk.creado = ahoraR; x.tk.modificado = ahoraR; }
    const idsMov = new Set(S.movs.map((m) => m.id));
    const movsNuevos = (Array.isArray(data.movimientos) ? data.movimientos : []).filter((m) => m && m.id && !idsMov.has(m.id) && /^\d{4}-\d{2}-\d{2}$/.test(m.fecha || '') && Number.isInteger(m.cents));
    const aj = data.ajustes || {};
    const cats = [...new Set([...S.cats, ...(Array.isArray(aj.categorias) ? aj.categorias.map(String) : [])])];
    const cards = [...new Set([...S.cards, ...(Array.isArray(aj.tarjetas) ? aj.tarjetas.map(String) : [])])];
    let importaPres = false;
    const t = db.transaction(['tickets', 'fotos', 'meta', 'movs'], 'readwrite');
    movsNuevos.forEach((m) => {
      const mm2 = { ...m, modificado: m.modificado || m.creado || ahoraR };
      if (window.Sync && Sync.cubierto('mov', mm2)) { mm2.creado = ahoraR; mm2.modificado = ahoraR; }
      t.objectStore('movs').put(mm2);
    });
    if (aj.reglas && typeof aj.reglas === 'object') t.objectStore('meta').put({ k: 'reglas', v: { ...aj.reglas, ...(S.meta.reglas || {}) } });
    if (Array.isArray(aj.cuentas) && aj.cuentas.length) t.objectStore('meta').put({ k: 'cuentas', v: [...new Set([...(S.meta.cuentas || []), ...aj.cuentas.map(String)])] });
    for (const { tk, blob } of nuevos) {
      t.objectStore('tickets').put(tk);
      if (blob) t.objectStore('fotos').put({ id: tk.id, blob, fotoV: tk.fotoV });
    }
    t.objectStore('meta').put({ k: 'categorias', v: cats });
    t.objectStore('meta').put({ k: 'tarjetas', v: cards });
    const pi = aj.presupuesto;
    if (pi && typeof pi === 'object' && !S.pres.total && !Object.keys(S.pres.cats).length) {
      const ent = (v) => (Number.isInteger(v) && v > 0 ? v : null);
      const cs = {};
      Object.entries(pi.cats || {}).forEach(([k, v]) => { if (ent(v)) cs[String(k)] = v; });
      t.objectStore('meta').put({ k: 'presupuesto', v: { total: ent(pi.total), cats: cs } });
      importaPres = true;
    }
    // Lo restaurado debe subirse a la nube aunque su fecha sea antigua.
    t.objectStore('meta').put({ k: 'metaMod', v: modAjustes('categorias', 'tarjetas', ...(importaPres ? ['presupuesto'] : []), ...(aj.reglas ? ['reglas'] : [])) });
    t.objectStore('meta').put({ k: 'syncPush', v: '' });
    await done(t);
    await cargarTodo();
    if (movsNuevos.length) await conciliar();
    avisarSync();
    pintarAjustes(); renderLista();
    toast(`Restaurados ${nuevos.length} ticket${nuevos.length === 1 ? '' : 's'}${movsNuevos.length ? ' y ' + movsNuevos.length + ' movimientos' : ''}`, 3500);
  } catch (e) { toast('No se pudo restaurar: ' + e.message, 5000); }
}

function csv() {
  const celda = (v) => { const s = String(v ?? ''); return /[;"\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  const filas = [['Fecha', 'Comercio', 'Importe', 'Categoría', 'Tarjeta', 'Nota', 'Foto']];
  [...S.tickets].sort((a, b) => a.fecha.localeCompare(b.fecha)).forEach((t) =>
    filas.push([t.fecha, t.comercio, centsATexto(t.cents), t.categoria, t.tarjeta, t.nota, t.tieneFoto ? 'Sí' : 'No']));
  const texto = '﻿' + filas.map((f) => f.map(celda).join(';')).join('\r\n');
  descargar(new Blob([texto], { type: 'text/csv;charset=utf-8' }), `tickets-${hoy()}.csv`);
  toast('CSV descargado');
}

/* ---------- ajustes ---------- */
async function pintarAjustes() {
  prepararCopia();
  if (window.Sync) Sync.pintar();
  if (window.pintarReinicio) pintarReinicio();
  if (window.pintarEntidades) pintarEntidades();
  $('pres-total').value = S.pres.total ? centsATexto(S.pres.total) : '';
  $('pres-cats').innerHTML = S.cats.map((c) => `<label class="pres-cat"><span>${icono(c)} ${esc(c)}</span><input type="text" inputmode="decimal" data-cat="${esc(c)}" placeholder="—" value="${S.pres.cats[c] ? centsATexto(S.pres.cats[c]) : ''}"></label>`).join('');
  $('ed-categorias').value = S.cats.join('\n');
  $('ed-tarjetas').value = S.cards.join('\n');
  const u = S.meta.ultimaCopia;
  $('ultima-copia').textContent = u ? 'Última copia: ' + new Date(u).toLocaleString('es-ES', { dateStyle: 'long', timeStyle: 'short' }) : 'Todavía no has hecho ninguna copia.';
  try {
    const est = navigator.storage && navigator.storage.estimate ? await navigator.storage.estimate() : null;
    const pers = navigator.storage && navigator.storage.persisted ? await navigator.storage.persisted() : false;
    const mb = est ? (est.usage / 1048576).toFixed(1) + ' MB usados. ' : '';
    $('info-almacen').textContent = `${S.tickets.length} tickets. ${mb}Almacenamiento persistente: ${pers ? 'sí (Android no lo borrará por falta de espacio)' : 'no concedido (instala la app para facilitarlo)'}.`;
  } catch (_) { $('info-almacen').textContent = `${S.tickets.length} tickets.`; }
}

const lineas = (txt) => [...new Set(txt.split('\n').map((s) => s.trim()).filter(Boolean))];
async function guardarAjustes() {
  const cats = lineas($('ed-categorias').value);
  const cards = lineas($('ed-tarjetas').value);
  const t = db.transaction('meta', 'readwrite');
  t.objectStore('meta').put({ k: 'categorias', v: cats.length ? cats : DEF_CATS.slice() });
  t.objectStore('meta').put({ k: 'tarjetas', v: cards.length ? cards : DEF_CARDS.slice() });
  t.objectStore('meta').put({ k: 'metaMod', v: modAjustes('categorias', 'tarjetas') });
  await done(t);
  await cargarTodo();
  avisarSync();
  pintarAjustes();
  toast('Ajustes guardados');
}

/* ---------- presupuesto ---------- */
const sumaCents = (arr) => arr.reduce((a, t) => a + t.cents, 0);
// El presupuesto es solo para las tarjetas: no cuentan los gastos de la cuenta corriente.
const gastoMes = (ym, cat) => sumaCents(S.items.filter((t) => t.canal === 'tarjeta' && t.fecha.startsWith(ym) && (cat === undefined || t.categoria === cat)));
const saldoTxt = (rest) => `Saldo: <b class="${rest < 0 ? 'neg' : ''}">${fmt(rest)}</b>`;
const estadoPres = (gastado, limite) => (gastado > limite ? 'superado' : gastado >= limite * 0.8 ? 'aviso-80' : '');

function renderPresLinea() {
  const box = $('pres-linea');
  const total = S.pres.total;
  $('pres-definir').hidden = !S.month || !!total;
  if (!S.month || !total) { box.hidden = true; return; }
  const gastado = gastoMes(S.month);
  const pct = Math.round(gastado / total * 100);
  const rest = total - gastado;                       // si se pasa, sale en negativo
  $('pres-txt').innerHTML = `Presupuesto de tarjetas del mes: <b>${fmt(gastado)}</b> de ${fmt(total)} (${pct} %) · ${saldoTxt(rest)}`;
  const b = $('pres-barra');
  b.style.width = Math.min(100, pct) + '%';
  b.className = estadoPres(gastado, total);
  box.hidden = false;
}

function avisosPresupuesto(tk, previo) {
  const ym = tk.fecha.slice(0, 7);
  const msgs = [];
  const revisar = (nombre, limite, despues, antes) => {
    if (!limite) return;
    if (antes <= limite && despues > limite) msgs.push(`⚠️ Superado el presupuesto ${nombre} (${fmt(despues)} de ${fmt(limite)})`);
    else if (antes < limite * 0.8 && despues >= limite * 0.8 && despues <= limite) msgs.push(`Llevas el ${Math.round(despues / limite * 100)} % del presupuesto ${nombre}`);
  };
  const mismoMes = previo && previo.fecha.startsWith(ym);
  const dT = gastoMes(ym);
  revisar('del mes', S.pres.total, dT, dT - tk.cents + (mismoMes ? previo.cents : 0));
  const lc = S.pres.cats[tk.categoria];
  if (lc) {
    const dC = gastoMes(ym, tk.categoria);
    revisar('de ' + tk.categoria, lc, dC, dC - tk.cents + (mismoMes && previo.categoria === tk.categoria ? previo.cents : 0));
  }
  return msgs;
}

async function guardarPresupuesto() {
  const leer = (txt) => { const t = String(txt).trim(); if (!t) return null; const c = parseImporte(t); return c > 0 ? c : NaN; };
  const total = leer($('pres-total').value);
  if (Number.isNaN(total)) { toast('El total no es válido'); $('pres-total').focus(); return; }
  const cats = {};
  for (const el of document.querySelectorAll('#pres-cats input')) {
    const c = leer(el.value);
    if (Number.isNaN(c)) { toast('Importe no válido en ' + el.dataset.cat); el.focus(); return; }
    if (c) cats[el.dataset.cat] = c;
  }
  await setMeta('presupuesto', { total, cats });
  S.pres = { total, cats };
  renderLista();
  toast('Presupuesto guardado');
}

/* ---------- resumen y gráficos ---------- */
const R = { mes: null, tarjeta: '', per: 'mes' };

function ymSumar(ym, d) {
  let [y, m] = ym.split('-').map(Number);
  m += d;
  while (m < 1) { m += 12; y--; }
  while (m > 12) { m -= 12; y++; }
  return `${y}-${pad2(m)}`;
}
const mesCorto = (ym) => { const [y, m] = ym.split('-').map(Number); return new Date(y, m - 1, 1).toLocaleDateString('es-ES', { month: 'short' }).replace('.', ''); };
const mesLargo = (ym) => { const [y, m] = ym.split('-').map(Number); return cap(new Date(y, m - 1, 1).toLocaleDateString('es-ES', { month: 'long', year: 'numeric' })); };
const corto = (c) => (c >= 100000 ? (c / 100000).toFixed(1).replace('.', ',') + 'k' : String(Math.round(c / 100)));

function ventana12(sel) {
  const act = mesActual();
  let fin = act;
  if (sel < ymSumar(act, -11)) fin = ymSumar(sel, 5) > act ? act : ymSumar(sel, 5);
  const out = [];
  for (let i = 11; i >= 0; i--) out.push(ymSumar(fin, -i));
  return out;
}

function svgMeses(meses, datos, sel, limite) {
  const W = 360, H = 200, pl = 6, pr = 6, pt = 24, pb = 34;
  const max = Math.max(1, ...datos, limite || 0);
  const bw = (W - pl - pr) / meses.length, base = H - pb;
  const y = (v) => pt + (base - pt) * (1 - v / max);
  let o = `<svg class="grafico" viewBox="0 0 ${W} ${H}" role="img" aria-label="Gasto por mes">`;
  o += `<line class="eje" x1="${pl}" x2="${W - pr}" y1="${base}" y2="${base}"/>`;
  meses.forEach((ym, i) => {
    const v = datos[i], x = pl + i * bw;
    const h = v > 0 ? Math.max(2, base - y(v)) : 0;
    const cls = 'barra-m' + (ym === sel ? ' sel' : '') + (limite && v > limite ? ' sobre' : '');
    o += `<rect class="${cls}" x="${(x + bw * 0.18).toFixed(1)}" y="${(base - h).toFixed(1)}" width="${(bw * 0.64).toFixed(1)}" height="${h.toFixed(1)}" rx="3"/>`;
    if (v > 0) o += `<text class="${ym === sel ? 'val' : ''}" x="${(x + bw / 2).toFixed(1)}" y="${(base - h - 4).toFixed(1)}" text-anchor="middle">${corto(v)}</text>`;
    o += `<text class="${ym === sel ? 'val' : ''}" x="${(x + bw / 2).toFixed(1)}" y="${H - 18}" text-anchor="middle">${esc(mesCorto(ym))}</text>`;
    if (ym.endsWith('-01') || i === 0) o += `<text x="${(x + bw / 2).toFixed(1)}" y="${H - 6}" text-anchor="middle">${ym.slice(0, 4)}</text>`;
    o += `<rect data-ym="${ym}" x="${x.toFixed(1)}" y="0" width="${bw.toFixed(1)}" height="${H}" fill="transparent" style="cursor:pointer"/>`;
  });
  if (limite) {
    const ly = y(limite).toFixed(1);
    o += `<line class="lim" x1="${pl}" x2="${W - pr}" y1="${ly}" y2="${ly}"/>`;
  }
  return o + '</svg>';
}


/* periodos: mensual, trimestral, semestral, anual */
const PER = { mes: { n: 1, cuantos: 12, nom: 'mes' }, tri: { n: 3, cuantos: 8, nom: 'trimestre' }, sem: { n: 6, cuantos: 6, nom: 'semestre' }, anio: { n: 12, cuantos: 5, nom: 'año' } };
function inicioPeriodo(ym, per) { const n = PER[per].n; const [y, m] = ym.split('-').map(Number); return `${y}-${pad2(Math.floor((m - 1) / n) * n + 1)}`; }
const finPeriodo = (ini, per) => ymSumar(ini, PER[per].n - 1);
function etiquetaPeriodo(ini, per) {
  const y = ini.slice(0, 4), m = Number(ini.slice(5));
  if (per === 'mes') return mesLargo(ini);
  if (per === 'tri') return `${Math.floor((m - 1) / 3) + 1}.º trimestre de ${y}`;
  if (per === 'sem') return `${m === 1 ? 1 : 2}.º semestre de ${y}`;
  return y;
}
function etiquetaCorta(ini, per) {
  const m = Number(ini.slice(5));
  return per === 'mes' ? mesCorto(ini) : per === 'tri' ? 'T' + (Math.floor((m - 1) / 3) + 1) : per === 'sem' ? 'S' + (m === 1 ? 1 : 2) : ini.slice(0, 4);
}
function ventanaPeriodos(selIni, per) {
  const { n, cuantos } = PER[per];
  const finAct = inicioPeriodo(mesActual(), per);
  let fin = finAct;
  const primero = ymSumar(finAct, -(cuantos - 1) * n);
  if (selIni < primero) { const f = ymSumar(selIni, Math.floor(cuantos / 2) * n); fin = f > finAct ? finAct : f; }
  const out = [];
  for (let i = cuantos - 1; i >= 0; i--) out.push(ymSumar(fin, -i * n));
  return out;
}

// Barras por periodo: gastos y, si hay, ingresos.
function svgPeriodos(pers, sel, per, limite) {
  const W = 360, H = 200, pl = 6, pr = 6, pt = 24, pb = 34;
  const hayIng = pers.some((p) => p.i > 0);
  const max = Math.max(1, ...pers.map((p) => p.g), ...pers.map((p) => p.i), limite || 0);
  const bw = (W - pl - pr) / pers.length, base = H - pb;
  const y = (v) => pt + (base - pt) * (1 - v / max);
  let o = `<svg class="grafico" viewBox="0 0 ${W} ${H}" role="img" aria-label="Ingresos y gasto por periodo">`;
  o += `<line class="eje" x1="${pl}" x2="${W - pr}" y1="${base}" y2="${base}"/>`;
  pers.forEach((p, i) => {
    const x = pl + i * bw, seleccionado = p.id === sel;
    const w = hayIng ? bw * 0.34 : bw * 0.64;
    const barra = (v, xx, cls) => {
      const h = v > 0 ? Math.max(2, base - y(v)) : 0;
      let s = `<rect class="${cls}" x="${xx.toFixed(1)}" y="${(base - h).toFixed(1)}" width="${w.toFixed(1)}" height="${h.toFixed(1)}" rx="3"/>`;
      if (v > 0 && (!hayIng || pers.length <= 8)) s += `<text class="${seleccionado ? 'val' : ''}" x="${(xx + w / 2).toFixed(1)}" y="${(base - h - 4).toFixed(1)}" text-anchor="middle">${corto(v)}</text>`;
      return s;
    };
    const cg = 'barra-m' + (seleccionado ? ' sel' : '') + (limite && p.gt > limite ? ' sobre' : '');
    if (hayIng) { o += barra(p.i, x + bw * 0.14, 'barra-i' + (seleccionado ? ' sel' : '')); o += barra(p.g, x + bw * 0.52, cg); }
    else o += barra(p.g, x + bw * 0.18, cg);
    o += `<text class="${seleccionado ? 'val' : ''}" x="${(x + bw / 2).toFixed(1)}" y="${H - 18}" text-anchor="middle">${esc(etiquetaCorta(p.id, per))}</text>`;
    if (per === 'mes' && (p.id.endsWith('-01') || i === 0)) o += `<text x="${(x + bw / 2).toFixed(1)}" y="${H - 6}" text-anchor="middle">${p.id.slice(0, 4)}</text>`;
    o += `<rect data-ym="${p.id}" x="${x.toFixed(1)}" y="0" width="${bw.toFixed(1)}" height="${H}" fill="transparent" style="cursor:pointer"/>`;
  });
  if (limite) { const ly = y(limite).toFixed(1); o += `<line class="lim" x1="${pl}" x2="${W - pr}" y1="${ly}" y2="${ly}"/>`; }
  return o + '</svg>';
}

function svgAcumulado(tk, ym, limite) {
  const [y, m] = ym.split('-').map(Number);
  const dias = new Date(y, m, 0).getDate();
  const ult = ym === mesActual() ? new Date().getDate() : dias;
  const serie = (k, tope) => {
    const a = Array(dias + 1).fill(0);
    tk.filter((t) => t.fecha.startsWith(k)).forEach((t) => { const d = Number(t.fecha.slice(8, 10)); if (d <= dias) a[d] += t.cents; });
    const o = [0]; let s = 0;
    for (let d = 1; d <= tope; d++) { s += a[d]; o.push(s); }
    return o;
  };
  const act = serie(ym, ult), prev = serie(ymSumar(ym, -1), dias);
  const max = Math.max(1, act[act.length - 1], prev[prev.length - 1], limite || 0);
  const W = 360, H = 190, pl = 34, pr = 8, pt = 10, pb = 24;
  const X = (d) => pl + (W - pl - pr) * ((d - 1) / Math.max(1, dias - 1));
  const Y = (v) => pt + (H - pt - pb) * (1 - v / max);
  const path = (arr) => arr.slice(1).map((v, i) => `${i ? 'L' : 'M'}${X(i + 1).toFixed(1)} ${Y(v).toFixed(1)}`).join(' ');
  let o = `<svg class="grafico" viewBox="0 0 ${W} ${H}" role="img" aria-label="Gasto acumulado del mes">`;
  for (let i = 0; i <= 3; i++) {
    const v = max * i / 3, yy = Y(v).toFixed(1);
    o += `<line class="rej" x1="${pl}" x2="${W - pr}" y1="${yy}" y2="${yy}"/><text x="${pl - 4}" y="${(Number(yy) + 3).toFixed(1)}" text-anchor="end">${corto(v)}</text>`;
  }
  [1, 8, 15, 22, dias].forEach((d) => { o += `<text x="${X(d).toFixed(1)}" y="${H - 8}" text-anchor="middle">${d}</text>`; });
  if (limite) o += `<line class="lim" x1="${pl}" x2="${W - pr}" y1="${Y(limite).toFixed(1)}" y2="${Y(limite).toFixed(1)}"/>`;
  o += `<path class="lin-prev" d="${path(prev)}"/>`;
  o += `<path class="lin-act" d="${path(act)}"/>`;
  if (act.length > 1) o += `<circle cx="${X(act.length - 1).toFixed(1)}" cy="${Y(act[act.length - 1]).toFixed(1)}" r="3.5" fill="var(--acc)"/>`;
  return o + '</svg>';
}

function renderResumen() {
  const act = mesActual();
  if (!R.mes) R.mes = act;
  const per = R.per, n = PER[per].n;
  const ini = inicioPeriodo(R.mes, per), fin = finPeriodo(ini, per);
  $('res-label').textContent = etiquetaPeriodo(ini, per);
  $('res-sig').disabled = fin >= act;
  $('res-sig').style.opacity = fin >= act ? 0.3 : 1;
  document.querySelectorAll('#res-per button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.p === per)));
  const nombres = [...new Set([...S.cards, ...S.items.map((t) => t.tarjeta).filter(Boolean)])];
  const sel = $('res-tarjeta');
  const grupos = S.movs.length ? '<option value="@tarjeta">Solo tarjetas</option><option value="@cuenta">Solo cuenta</option>' : '';
  sel.innerHTML = '<option value="">Todo</option>' + grupos + nombres.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join('');
  if (R.tarjeta && !nombres.includes(R.tarjeta) && !(S.movs.length && R.tarjeta.startsWith('@'))) R.tarjeta = '';
  sel.value = R.tarjeta;

  const fil = (t) => !R.tarjeta || (R.tarjeta === '@tarjeta' ? t.canal === 'tarjeta' : R.tarjeta === '@cuenta' ? t.canal === 'cuenta' : t.tarjeta === R.tarjeta);
  const tk = S.items.filter(fil);
  const ingTodos = S.ingresos.filter(fil);
  const invTodos = S.inversiones.filter(fil);
  const enRango = (t, i0, i1) => { const ym = t.fecha.slice(0, 7); return ym >= i0 && ym <= i1; };
  const delMes = tk.filter((t) => enRango(t, ini, fin));          // (se llama «delMes» pero es del periodo elegido)
  const ingPer = ingTodos.filter((t) => enRango(t, ini, fin));
  const total = sumaCents(delMes);
  const totalIng = sumaCents(ingPer);
  const totalInv = sumaCents(invTodos.filter((t) => enRango(t, ini, fin)));
  const iniPrev = ymSumar(ini, -n), finPrev = ymSumar(ini, -1);
  const prev = sumaCents(tk.filter((t) => enRango(t, iniPrev, finPrev)));
  const hayIng = S.movs.length > 0;
  const nom = per === 'mes' ? 'mes' : 'periodo';
  let h = '';

  // 1) cifras del periodo
  let delta = '';
  if (prev > 0) {
    const p = Math.round((total - prev) / prev * 100);
    delta = `<small class="${p > 0 ? 'sube' : p < 0 ? 'baja' : ''}">${p > 0 ? '+' : ''}${p} % frente a ${esc(etiquetaPeriodo(iniPrev, per))} (${fmt(prev)})</small>`;
  }
  const [y0, m0] = ini.split('-').map(Number), [y1, m1] = fin.split('-').map(Number);
  const d0 = new Date(y0, m0 - 1, 1), d1 = new Date(y1, m1, 0), hoy = new Date();
  const diasPer = Math.max(1, Math.floor(((hoy < d1 ? hoy : d1) - d0) / 86400000) + 1);
  const mayor = delMes.reduce((a2, t) => (t.cents > (a2 ? a2.cents : 0) ? t : a2), null);
  const kpi = (v, l) => `<div class="kpi"><span>${v}</span><small>${l}</small></div>`;
  h += `<div class="seccion"><div class="kpis">` +
       (hayIng ? kpi(fmt(totalIng), 'ingresos') : '') + kpi(fmt(total), `gastado en el ${nom}`) +
       (totalInv ? kpi(fmt(totalInv), 'invertido (no es gasto)') : '') + (hayIng ? kpi(fmt(totalIng - total), 'saldo (ingresos − gastos)') + kpi(totalIng > 0 ? Math.round((totalIng - total) / totalIng * 100) + ' %' : '—', 'ahorro sobre ingresos') : '') +
       kpi(String(delMes.length), S.movs.length ? (delMes.length === 1 ? 'gasto' : 'gastos') : (delMes.length === 1 ? 'ticket' : 'tickets')) +
       kpi(delMes.length ? fmt(Math.round(total / delMes.length)) : '—', S.movs.length ? 'media por gasto' : 'media por ticket') +
       kpi(delMes.length ? fmt(Math.round(total / diasPer)) : '—', 'media por día') +
       `</div>${delta}` +
       (mayor ? `<p class="nota-grafico">Gasto más alto: <b>${fmt(mayor.cents)}</b> en ${esc(mayor.comercio)} (${mayor.fecha.slice(8)}/${mayor.fecha.slice(5, 7)}).</p>` : '') + `</div>`;

  // 2) presupuesto (mensual × nº de meses del periodo; siempre sobre todas las tarjetas)
  const hayPres = (!R.tarjeta || R.tarjeta === '@tarjeta') && (S.pres.total || Object.keys(S.pres.cats).length);   // solo tarjetas
  if (hayPres && S.pres.total) {
    const g = sumaCents(S.items.filter((t) => t.canal === 'tarjeta' && enRango(t, ini, fin))), lim = S.pres.total * n, pct = Math.round(g / lim * 100), rest = lim - g;
    let extra = '';
    if (per === 'mes' && ini === act) {
      const dia = new Date().getDate(), dias = new Date(y0, m0, 0).getDate();
      if (dia >= 3 && g > 0) {
        const proy = Math.round(g / dia * dias);
        extra = `<p class="nota-grafico">A este ritmo cerrarás el mes en <b>${fmt(proy)}</b>${proy > lim ? ' (por encima del presupuesto)' : ''}.</p>`;
      }
    }
    h += `<div class="seccion"><h2>Presupuesto de tarjetas del ${nom}</h2><div class="pres-txt"><b>${fmt(g)}</b> de ${fmt(lim)} (${pct} %) · ` + saldoTxt(rest) +
         `</div><div class="rail"><i class="${estadoPres(g, lim)}" style="width:${Math.min(100, pct)}%"></i></div>${extra}</div>`;
  }

  // 2b) evolución dentro del mes, comparada con el anterior (solo en vista mensual)
  if (per === 'mes' && delMes.length) {
    h += `<div class="seccion"><h2>Evolución en el mes</h2>${svgAcumulado(hayPres && S.pres.total ? tk.filter((t) => t.canal === 'tarjeta') : tk, ini, hayPres ? S.pres.total : null)}` +
         `<p class="nota-grafico">Gasto acumulado día a día${hayPres && S.pres.total ? ' (solo tarjetas, como el presupuesto)' : ''}. Línea verde: ${esc(mesLargo(ini))}; gris discontinua: ${esc(mesLargo(ymSumar(ini, -1)))}${hayPres && S.pres.total ? '; roja discontinua: presupuesto' : ''}.</p></div>`;
  }

  // 3) ingresos y gasto por periodo
  const ids = ventanaPeriodos(ini, per);
  const pers = ids.map((id) => ({ id, gt: sumaCents(tk.filter((t) => t.canal === 'tarjeta' && enRango(t, id, finPeriodo(id, per)))), g: sumaCents(tk.filter((t) => enRango(t, id, finPeriodo(id, per)))), i: sumaCents(ingTodos.filter((t) => enRango(t, id, finPeriodo(id, per)))) }));
  const limGraf = hayPres && S.pres.total ? S.pres.total * n : null;
  h += `<div class="seccion"><h2>${hayIng ? 'Ingresos y gasto' : 'Gasto'} por ${PER[per].nom}</h2>${svgPeriodos(pers, ini, per, limGraf)}` +
       `<p class="nota-grafico">Toca una barra para ver ese ${PER[per].nom}. Importes en €.${hayIng ? ' Verde: ingresos; color de la app: gastos.' : ''}${limGraf ? ` Línea discontinua: presupuesto de tarjetas (${fmt(limGraf)}); en rojo, los periodos en que el gasto de tarjeta lo supera.` : ''}</p></div>`;

  // 4) ingresos y gasto por categoría
  if (ingPer.length) h += `<div class="seccion"><h2>Ingresos por categoría</h2>${htmlCategorias(ingPer.map((t) => ({ ...t, categoria: t.categoria || 'Sin categoría' })), totalIng, false)}</div>`;
  h += `<div class="seccion"><h2>Gasto por categoría</h2>${htmlCategorias(delMes, total, hayPres && per === 'mes')}</div>`;

  // 5) comercios donde más se gasta
  if (delMes.length) {
    const pc = new Map();
    delMes.forEach((t) => { const k = norm(t.comercio); const x = pc.get(k) || { n: t.comercio, v: 0, c: 0 }; x.v += t.cents; x.c++; pc.set(k, x); });
    const top = [...pc.values()].sort((a2, b2) => b2.v - a2.v).slice(0, 5);
    const mx = Math.max(1, top[0].v);
    h += `<div class="seccion"><h2>Dónde más se gasta</h2>` + top.map((x) =>
      `<div class="cat-fila"><div class="cat-top"><span>${esc(x.n)}</span><span>${fmt(x.v)} · ${x.c} gasto${x.c === 1 ? '' : 's'}</span></div><div class="rail"><i style="width:${Math.max(3, Math.round(x.v / mx * 100))}%"></i></div></div>`).join('') + `</div>`;
  }

  // 6) reparto por tarjeta (si hay más de una con gasto)
  if (!R.tarjeta) {
    const pt = new Map();
    delMes.forEach((t) => pt.set(t.tarjeta || 'Sin entidad', (pt.get(t.tarjeta || 'Sin entidad') || 0) + t.cents));
    if (pt.size > 1) {
      const fl = [...pt.entries()].sort((a2, b2) => b2[1] - a2[1]);
      const mx = Math.max(1, fl[0][1]);
      h += `<div class="seccion"><h2>Por entidad</h2>` + fl.map(([c, v]) =>
        `<div class="cat-fila"><div class="cat-top"><span>${esc(c)}</span><span>${fmt(v)}${total ? ' · ' + Math.round(v / total * 100) + ' %' : ''}</span></div><div class="rail"><i style="width:${Math.max(3, Math.round(v / mx * 100))}%"></i></div></div>`).join('') + `</div>`;
    }
  }

  // 7) por día de la semana
  if (delMes.length) {
    const sem = Array(7).fill(0);
    delMes.forEach((t) => { sem[(new Date(t.fecha + 'T00:00:00').getDay() + 6) % 7] += t.cents; });
    const mx = Math.max(1, ...sem);
    const dn = ['L', 'M', 'X', 'J', 'V', 'S', 'D'];
    h += `<div class="seccion"><h2>Por día de la semana</h2><div class="semana">` + sem.map((v, i) =>
      `<div class="sem-col${v === mx && v > 0 ? ' max' : ''}"><div class="cuerpo"><i style="height:${v ? Math.max(4, Math.round(v / mx * 100)) : 0}%"></i></div><b>${v ? corto(v) : ''}</b><span>${dn[i]}</span></div>`).join('') +
      `</div><p class="nota-grafico">Suma de lo gastado cada día de la semana en el ${nom}. En naranja, el día con más gasto.</p></div>`;
  }
  $('resumen-contenido').innerHTML = h;
}

/* ---------- eventos ---------- */
function enlazar() {
  $('fab').onclick = () => abrirForm(null);
  $('lista').onclick = (e) => { const b = e.target.closest('.tk'); if (!b) return; if (b.dataset.tipo === 'mov') abrirMov(b.dataset.id); else abrirForm(b.dataset.id); };
  $('f-entidad').onchange = (e) => { S.fCard = e.target.value; renderLista(); };
  $('desglose-ent').onclick = (e) => { const f = e.target.closest('[data-ent]'); if (!f) return; S.fCard = S.fCard === f.dataset.ent ? '' : f.dataset.ent; renderLista(); };
  $('desglose').onclick = (e) => {
    const tk = e.target.closest('.tk');
    if (tk) { if (tk.dataset.tipo === 'mov') abrirMov(tk.dataset.id); else abrirForm(tk.dataset.id); return; }
    const f = e.target.closest('[data-cat]'); if (!f) return;
    S.catAbierta = S.catAbierta === f.dataset.cat ? null : f.dataset.cat;
    renderLista();
  };
  $('canal-tabs').onclick = (e) => {
    const b = e.target.closest('button'); if (!b) return;
    S.canal = b.dataset.canal;
    // si en el mes que se ve no hay nada de ese canal, salta al último mes que sí tenga
    if (S.canal && S.month && !filtrados().length) {
      const ms = S.items.filter((t) => t.canal === S.canal).map((t) => t.fecha.slice(0, 7)).sort();
      if (ms.length) { S.month = ms[ms.length - 1]; toast('No había gastos de ' + S.canal + ' este mes. Te llevo a ' + mesLargo(S.month)); }
    }
    renderLista();
  };
  $('form-cerrar').onclick = cerrarVista;
  $('form').onsubmit = guardar;
  $('form-guardar-top').onclick = () => guardar();
  $('form-eliminar').onclick = eliminar;
  $('in-camara').onchange = (e) => alElegirFoto(e.target);
  $('in-galeria').onchange = (e) => alElegirFoto(e.target);
  $('foto-quitar').onclick = () => { S.fotoBlob = null; S.fotoCambiada = true; S.ocrFuente = null; S.ocrToken++; $('ocr-estado').hidden = true; $('ocr-det').hidden = true; pintarFoto(); };
  $('foto-img').onclick = abrirVisor;
  $('btn-leer').onclick = leerTicket;
  $('f-fecha').addEventListener('input', () => { S.fechaTocada = true; });
  $('form').addEventListener('input', (e) => e.target.classList.remove('sugerido'));
  $('form').addEventListener('change', (e) => e.target.classList.remove('sugerido'));
  $('visor-cerrar').onclick = () => history.back();
  $('visor').onclick = (e) => { if (e.target.id === 'visor') history.back(); };
  $('f-comercio').onchange = autocompletar;
  $('f-comercio').oninput = () => { pintarSugerencias(); if (S.tickets.some((t) => norm(t.comercio) === norm($('f-comercio').value))) autocompletar(); };
  $('sug-comercios').onclick = (e) => { const b = e.target.closest('.chip'); if (!b) return; $('f-comercio').value = b.dataset.c; pintarSugerencias(); autocompletar(); };
  $('f-tarjeta-sel').onchange = () => { S.tarjetaTocada = true; };
  $('chips').onclick = (e) => {
    const b = e.target.closest('.chip'); if (!b) return;
    S.cat = S.cat === b.dataset.cat ? '' : b.dataset.cat;
    pintarChips();
  };

  $('mes-ant').onclick = () => cambiarMes(-1);
  $('mes-sig').onclick = () => cambiarMes(1);
  $('mes-label').onclick = () => { S.month = S.month ? null : mesActual(); renderLista(); };

  $('pres-definir').onclick = async () => { await pintarAjustes(); abrirVista('ajustes', 'vista-ajustes'); setTimeout(() => { $('pres-total').scrollIntoView({ block: 'center' }); $('pres-total').focus(); }, 80); };
  $('btn-ajustes').onclick = async () => { await pintarAjustes(); abrirVista('ajustes', 'vista-ajustes'); };
  $('aviso-ir').onclick = $('btn-ajustes').onclick;
  $('ajustes-cerrar').onclick = cerrarVista;
  $('btn-exportar').onclick = exportar;
  $('btn-compartir').onclick = compartir;
  $('in-importar').onchange = (e) => importar(e.target);
  $('btn-csv').onclick = () => (S.tickets.length ? csv() : toast('No hay tickets que exportar'));
  $('btn-guardar-ajustes').onclick = guardarAjustes;
  $('btn-guardar-pres').onclick = guardarPresupuesto;
  enlazarBancos();
  $('btn-resumen').onclick = () => { R.mes = S.month || mesActual(); abrirVista('resumen', 'vista-resumen'); renderResumen(); };
  $('resumen-cerrar').onclick = cerrarVista;
  $('res-ant').onclick = () => { R.mes = ymSumar(inicioPeriodo(R.mes, R.per), -PER[R.per].n); renderResumen(); };
  $('res-sig').onclick = () => { const ini = inicioPeriodo(R.mes, R.per); if (finPeriodo(ini, R.per) < mesActual()) { R.mes = ymSumar(ini, PER[R.per].n); renderResumen(); } };
  $('res-per').onclick = (e) => { const b = e.target.closest('button'); if (b) { R.per = b.dataset.p; renderResumen(); } };
  $('res-label').onclick = () => { R.mes = mesActual(); renderResumen(); };
  $('res-tarjeta').onchange = (e) => { R.tarjeta = e.target.value; renderResumen(); };
  $('resumen-contenido').onclick = (e) => { const r = e.target.closest('[data-ym]'); if (r) { R.mes = r.dataset.ym; renderResumen(); } };

  if (navigator.canShare && navigator.canShare({ files: [new File(['x'], 'x.json', { type: 'application/json' })] })) $('btn-compartir').hidden = false;
}

function cambiarMes(delta) {
  const base = S.month || mesActual();
  let [y, m] = base.split('-').map(Number);
  if (S.month) { m += delta; while (m < 1) { m += 12; y--; } while (m > 12) { m -= 12; y++; } }
  S.month = `${y}-${pad2(m)}`;
  renderLista();
}

/* ---------- arranque ---------- */
async function iniciar() {
  // Autorreparación: si la página guardada es una versión antigua distinta de este script,
  // se vacía la caché de la app (nunca los datos) y se recarga una vez.
  if (!$('ocr-estado') || !$('btn-leer')) {
    if (!sessionStorage.getItem('reparado')) {
      try { sessionStorage.setItem('reparado', '1'); } catch (_) { /* nada */ }
      try {
        if ('serviceWorker' in navigator) (await navigator.serviceWorker.getRegistrations()).forEach((r) => r.unregister());
        if (window.caches) (await caches.keys()).forEach((k) => caches.delete(k));
      } catch (_) { /* nada */ }
      location.reload();
      return;
    }
    document.body.innerHTML = '<p style="padding:24px">La app está desactualizada. Cierra y vuelve a abrirla con conexión a internet.</p>';
    return;
  }
  try {
    db = await abrirDB();
    await cargarTodo();
  } catch (e) {
    document.body.innerHTML = '<p style="padding:24px">No se puede usar el almacenamiento del navegador (¿modo privado?). Abre la app en una pestaña normal de Chrome.</p>';
    return;
  }
  S.month = mesActual();
  history.replaceState(null, '');
  enlazar();
  mostrar('vista-lista');
  renderLista();
  if (window.Sync) Sync.arrancar();
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
}
iniciar();

'use strict';
/* Tickets de tarjeta — PWA personal. Todos los datos viven en IndexedDB de este dispositivo. */

const $ = (id) => document.getElementById(id);
const DEF_CATS = ['Alimentación', 'Restaurantes', 'Combustible', 'Transporte', 'Ocio', 'Salud', 'Hogar', 'Ropa', 'Compras', 'Suscripciones', 'Otros'];
const DEF_CARDS = ['Tarjeta principal'];
const EUR = new Intl.NumberFormat('es-ES', { style: 'currency', currency: 'EUR' });

const S = {
  tickets: [],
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
  meta: {}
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
    const r = indexedDB.open('tickets-tarjeta', 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore('tickets', { keyPath: 'id' });
      d.createObjectStore('fotos', { keyPath: 'id' });
      d.createObjectStore('meta', { keyPath: 'k' });
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}

async function cargarTodo() {
  const t = db.transaction(['tickets', 'meta'], 'readonly');
  const [tickets, metas] = await Promise.all([req(t.objectStore('tickets').getAll()), req(t.objectStore('meta').getAll())]);
  S.tickets = tickets;
  S.meta = {};
  metas.forEach((m) => { S.meta[m.k] = m.v; });
  S.cats = Array.isArray(S.meta.categorias) && S.meta.categorias.length ? S.meta.categorias : DEF_CATS.slice();
  S.cards = Array.isArray(S.meta.tarjetas) && S.meta.tarjetas.length ? S.meta.tarjetas : DEF_CARDS.slice();
}

async function setMeta(k, v) {
  const t = db.transaction('meta', 'readwrite');
  t.objectStore('meta').put({ k, v });
  await done(t);
  S.meta[k] = v;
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
  else { mostrar('vista-lista'); renderLista(); }
});

/* ---------- listado ---------- */
function filtrados() {
  const q = norm(S.q);
  return S.tickets.filter((t) =>
    (!S.month || t.fecha.startsWith(S.month)) &&
    (!S.fCat || t.categoria === S.fCat) &&
    (!S.fCard || t.tarjeta === S.fCard) &&
    (!q || norm(t.comercio).includes(q) || norm(t.nota).includes(q))
  ).sort((a, b) => (b.fecha.localeCompare(a.fecha)) || ((b.creado || '').localeCompare(a.creado || '')));
}

function opcionesFiltro(sel, primera, lista, actual) {
  sel.innerHTML = `<option value="">${esc(primera)}</option>` + lista.map((x) => `<option value="${esc(x)}">${esc(x || 'Sin categoría')}</option>`).join('');
  sel.value = lista.includes(actual) ? actual : '';
  return sel.value;
}

function renderFiltros() {
  const cats = [...new Set([...S.cats, ...S.tickets.map((t) => t.categoria)])];
  if (S.tickets.some((t) => !t.categoria) && !cats.includes('')) cats.push('');
  const cards = [...new Set([...S.cards, ...S.tickets.map((t) => t.tarjeta).filter(Boolean)])];
  S.fCat = opcionesFiltro($('f-categoria'), 'Todas las categorías', cats, S.fCat);
  S.fCard = opcionesFiltro($('f-tarjeta'), 'Todas las tarjetas', cards, S.fCard);
}

function renderLista() {
  renderFiltros();
  // mes
  if (S.month) {
    const [y, m] = S.month.split('-').map(Number);
    $('mes-label').textContent = cap(new Date(y, m - 1, 1).toLocaleDateString('es-ES', { month: 'long', year: 'numeric' }));
  } else $('mes-label').textContent = 'Todos los meses';

  const lista = filtrados();
  const total = lista.reduce((s, t) => s + t.cents, 0);
  $('total-importe').textContent = fmt(total);
  $('total-n').textContent = `${lista.length} ticket${lista.length === 1 ? '' : 's'}`;

  // desglose por categoría
  const por = new Map();
  lista.forEach((t) => por.set(t.categoria, (por.get(t.categoria) || 0) + t.cents));
  const orden = [...por.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
  const max = orden.length ? orden[0][1] : 1;
  $('desglose').innerHTML = orden.length > 1 || (orden.length === 1 && lista.length) ? orden.map(([c, v]) =>
    `<div class="barra-cat"><span>${icono(c)} ${esc(c || 'Sin categoría')}</span><span>${fmt(v)}</span><div class="rail"><i style="width:${Math.max(3, Math.round(v / max * 100))}%"></i></div></div>`
  ).join('') : '';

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
    html += `<button class="tk" data-id="${esc(t.id)}"><span class="ic">${icono(t.categoria)}</span><span class="com">${esc(t.comercio)}${t.tieneFoto ? ' 📷' : ''}</span><span class="imp">${fmt(t.cents)}</span><span class="meta">${esc(meta)}</span></button>`;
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

function pintarComercios() {
  const n = new Map();
  S.tickets.forEach((t) => n.set(t.comercio, (n.get(t.comercio) || 0) + 1));
  $('lista-comercios').innerHTML = [...n.entries()].sort((a, b) => b[1] - a[1]).slice(0, 100).map(([c]) => `<option value="${esc(c)}">`).join('');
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
  pintarComercios();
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
    modificado: ahora
  };
  try {
    const t = db.transaction(['tickets', 'fotos', 'meta'], 'readwrite');
    t.objectStore('tickets').put(tk);
    if (S.fotoCambiada || !previo) {
      if (S.fotoBlob) t.objectStore('fotos').put({ id: tk.id, blob: S.fotoBlob });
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
  if (S.month && !fecha.startsWith(S.month)) S.month = fecha.slice(0, 7);
  toast(previo ? 'Ticket actualizado' : 'Ticket guardado');
  cerrarVista();
}

async function eliminar() {
  if (!S.editing) return;
  if (!confirm('¿Eliminar este ticket y su foto? No se puede deshacer.')) return;
  const t = db.transaction(['tickets', 'fotos'], 'readwrite');
  t.objectStore('tickets').delete(S.editing);
  t.objectStore('fotos').delete(S.editing);
  await done(t);
  await cargarTodo();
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
  const t = db.transaction(['tickets', 'fotos'], 'readonly');
  const [tickets, fotos] = await Promise.all([req(t.objectStore('tickets').getAll()), req(t.objectStore('fotos').getAll())]);
  const mapa = new Map(fotos.map((f) => [f.id, f.blob]));
  const salida = [];
  for (const tk of tickets) {
    const blob = mapa.get(tk.id);
    salida.push({ ...tk, foto: blob ? await aDataURL(blob) : null });
  }
  const data = { app: 'tickets-tarjeta', version: 1, exportado: new Date().toISOString(), ajustes: { categorias: S.cats, tarjetas: S.cards }, tickets: salida };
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

async function compartir() {
  try {
    if (!S.tickets.length) { toast('No hay tickets que guardar'); return; }
    const file = new File([await construirCopia()], nombreCopia(), { type: 'application/json' });
    await navigator.share({ files: [file], title: 'Copia de tickets' });
    await marcarCopia();
    toast('Copia compartida');
  } catch (e) { if (e.name !== 'AbortError') toast('No se pudo compartir: ' + e.message, 5000); }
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
          tieneFoto: !!blob, creado: raw.creado || new Date().toISOString(), modificado: raw.modificado || raw.creado || new Date().toISOString()
        }, blob
      });
    }
    const aj = data.ajustes || {};
    const cats = [...new Set([...S.cats, ...(Array.isArray(aj.categorias) ? aj.categorias.map(String) : [])])];
    const cards = [...new Set([...S.cards, ...(Array.isArray(aj.tarjetas) ? aj.tarjetas.map(String) : [])])];
    const t = db.transaction(['tickets', 'fotos', 'meta'], 'readwrite');
    for (const { tk, blob } of nuevos) {
      t.objectStore('tickets').put(tk);
      if (blob) t.objectStore('fotos').put({ id: tk.id, blob });
    }
    t.objectStore('meta').put({ k: 'categorias', v: cats });
    t.objectStore('meta').put({ k: 'tarjetas', v: cards });
    await done(t);
    await cargarTodo();
    pintarAjustes(); renderLista();
    toast(`Restaurados ${nuevos.length} ticket${nuevos.length === 1 ? '' : 's'}`, 3500);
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
  await done(t);
  await cargarTodo();
  pintarAjustes();
  toast('Ajustes guardados');
}

/* ---------- eventos ---------- */
function enlazar() {
  $('fab').onclick = () => abrirForm(null);
  $('lista').onclick = (e) => { const b = e.target.closest('.tk'); if (b) abrirForm(b.dataset.id); };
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
  $('f-comercio').oninput = () => { if ([...$('lista-comercios').options].some((o) => o.value === $('f-comercio').value)) autocompletar(); };
  $('f-tarjeta-sel').onchange = () => { S.tarjetaTocada = true; };
  $('chips').onclick = (e) => {
    const b = e.target.closest('.chip'); if (!b) return;
    S.cat = S.cat === b.dataset.cat ? '' : b.dataset.cat;
    pintarChips();
  };

  $('mes-ant').onclick = () => cambiarMes(-1);
  $('mes-sig').onclick = () => cambiarMes(1);
  $('mes-label').onclick = () => { S.month = S.month ? null : mesActual(); renderLista(); };
  $('f-buscar').oninput = (e) => { S.q = e.target.value; renderLista(); };
  $('f-categoria').onchange = (e) => { S.fCat = e.target.value; renderLista(); };
  $('f-tarjeta').onchange = (e) => { S.fCard = e.target.value; renderLista(); };

  $('btn-ajustes').onclick = async () => { await pintarAjustes(); abrirVista('ajustes', 'vista-ajustes'); };
  $('aviso-ir').onclick = $('btn-ajustes').onclick;
  $('ajustes-cerrar').onclick = cerrarVista;
  $('btn-exportar').onclick = exportar;
  $('btn-compartir').onclick = compartir;
  $('in-importar').onchange = (e) => importar(e.target);
  $('btn-csv').onclick = () => (S.tickets.length ? csv() : toast('No hay tickets que exportar'));
  $('btn-guardar-ajustes').onclick = guardarAjustes;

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
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
}
iniciar();

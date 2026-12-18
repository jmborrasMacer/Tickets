'use strict';
/* Sincronización opcional con Firebase (Firestore + acceso con Google).
   La copia de trabajo sigue siendo IndexedDB de cada dispositivo: la app funciona igual sin conexión
   y, con la sesión iniciada, sube y baja los cambios. Gana siempre la modificación más reciente. */

const FB_CONFIG = {
  apiKey: 'AIzaSyAVd9Bj9jbsyw_h-lzXgdTteOBURArELzg',
  authDomain: 'ingresos-y-gastos-b73e6.firebaseapp.com',
  projectId: 'ingresos-y-gastos-b73e6',
  storageBucket: 'ingresos-y-gastos-b73e6.firebasestorage.app',
  messagingSenderId: '186731706871',
  appId: '1:186731706871:web:d03d550ac7a549b7cc16f2'
};
const CORREO_PERMITIDO = 'xemabn@gmail.com';
const SYNC_KEYS = ['categorias', 'tarjetas', 'presupuesto', 'cuentas', 'reglas', 'entBajas'];
const APP_V = 'v27';
const FOTO_MAX = 900 * 1024; // un documento de Firestore admite 1 MiB

/* ---------- adaptador sobre Firebase (se puede sustituir en pruebas) ---------- */
const Nube = {
  app: null, auth: null, fs: null, uid: null,
  disponible() { return !!window.FB; },
  iniciar() {
    if (this.app) return;
    this.app = FB.initializeApp(FB_CONFIG);
    this.auth = FB.getAuth(this.app);
    this.fs = FB.getFirestore(this.app);
  },
  alCambiarUsuario(cb) {
    return FB.onAuthStateChanged(this.auth, (u) => { this.uid = u ? u.uid : null; cb(u ? { uid: u.uid, email: u.email } : null); });
  },
  entrar() {
    const p = new FB.GoogleAuthProvider();
    p.setCustomParameters({ login_hint: CORREO_PERMITIDO, prompt: 'select_account' });
    return FB.signInWithPopup(this.auth, p);
  },
  salir() { return FB.signOut(this.auth); },
  ref(col, id) { return id === undefined ? FB.collection(this.fs, 'users', this.uid, col) : FB.doc(this.fs, 'users', this.uid, col, id); },
  async traer(col, desdeMs) {
    const q = desdeMs > 0
      ? FB.query(this.ref(col), FB.where('sync', '>', FB.Timestamp.fromMillis(desdeMs)), FB.orderBy('sync'))
      : FB.query(this.ref(col));
    const snap = await FB.getDocs(q);
    return snap.docs.map((d) => {
      const x = d.data();
      const s = x.sync && x.sync.toMillis ? x.sync.toMillis() : 0;
      delete x.sync;
      return { ...x, id: d.id, _sync: s };
    });
  },
  async subir(col, items) {
    for (let i = 0; i < items.length; i += 200) {
      const b = FB.writeBatch(this.fs);
      items.slice(i, i + 200).forEach((it) => b.set(this.ref(col, it.id), { ...it.data, sync: FB.serverTimestamp() }));
      await b.commit();
    }
  },
  async subirFoto(id, blob, fotoV) {
    const bytes = FB.Bytes.fromUint8Array(new Uint8Array(await blob.arrayBuffer()));
    await FB.setDoc(this.ref('fotos', id), { data: bytes, tipo: blob.type || 'image/jpeg', fotoV, sync: FB.serverTimestamp() });
  },
  async traerFoto(id) {
    const d = await FB.getDoc(this.ref('fotos', id));
    if (!d.exists()) return null;
    const x = d.data();
    return { blob: new Blob([x.data.toUint8Array()], { type: x.tipo || 'image/jpeg' }), fotoV: x.fotoV || '' };
  },
  borrarFoto(id) { return FB.deleteDoc(this.ref('fotos', id)); },
  /* ---- reinicio: borrado en la nube + aviso a los demás dispositivos ---- */
  async idsDe(col) { const snap = await FB.getDocs(FB.query(this.ref(col))); return snap.docs.map((d) => ({ id: d.id, ref: d.ref, data: d.data() })); },
  async borrarVarios(refs) {
    for (let i = 0; i < refs.length; i += 400) {
      const b = FB.writeBatch(this.fs);
      refs.slice(i, i + 400).forEach((r) => b.delete(r));
      await b.commit();
    }
  },
  async borrarPorAlcance(ev, idsLocales) {
    const mov = (await this.idsDe('movs')).filter((d) => ev.alcance !== 'entidad' || d.data.cuenta === ev.entidad);
    await this.borrarVarios(mov.map((d) => d.ref));
    if (ev.alcance === 'todo') {
      const tks = await this.idsDe('tickets');
      await this.borrarVarios(tks.map((d) => d.ref));
      const ids = new Set([...tks.map((d) => d.id), ...idsLocales]);
      await this.borrarVarios([...ids].map((id) => this.ref('fotos', id)));
      await this.borrarVarios((await this.idsDe('ajustes')).map((d) => d.ref));
    } else if (ev.reglas) {
      await this.borrarVarios([this.ref('ajustes', 'reglas')]);
    }
  },
  async traerReinicios() { return (await this.idsDe('reinicios')).map((d) => ({ ...d.data, id: d.id })); },
  subirReinicio(ev) { return FB.setDoc(this.ref('reinicios', ev.id), { ...ev, sync: FB.serverTimestamp() }); }
};

/* ---------- lógica de sincronización ---------- */
const Sync = (() => {
  let usuario = null;
  let corriendo = false;
  let repetir = false;
  let temporizador = null;
  let estadoTxt = '';
  let estadoErr = false;
  let ultimo = '';         // resultado de la última sincronización (para verlo en Ajustes)
  let ajustesNube = null;  // fecha de cambio de cada ajuste que hay en la nube (se rellena al bajar)
  let sinRemoto = new Set(); // fotos que no existen en la nube (para no pedirlas en cada vuelta)

  const conTiempo = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error('Tiempo de espera agotado'), { code: 'timeout' })), ms))]);
  const metaPut = (t, k, v) => { t.objectStore('meta').put({ k, v }); S.meta[k] = v; };
  const ok = (r) => r && Number.isInteger(r.cents) && r.cents > 0 && /^\d{4}-\d{2}-\d{2}$/.test(r.fecha || '') && typeof r.comercio === 'string' && r.comercio && typeof r.modificado === 'string';
  const limpio = (r) => ({
    id: r.id, fecha: r.fecha, comercio: r.comercio, cents: r.cents,
    categoria: String(r.categoria || ''), tarjeta: String(r.tarjeta || ''), nota: String(r.nota || ''),
    tieneFoto: !!r.tieneFoto, creado: r.creado || r.modificado, modificado: r.modificado, fotoV: r.fotoV || r.creado || r.modificado
  });

  function mensajeError(e) {
    const c = (e && e.code) || '';
    if (c === 'permission-denied') return 'Firestore no deja acceder: faltan las reglas de seguridad o la cuenta no es la autorizada.';
    if (c === 'auth/unauthorized-domain') return 'Falta autorizar jmborrasmacer.github.io en Firebase (Authentication → Configuración → Dominios autorizados).';
    if (c === 'auth/popup-blocked') return 'El navegador ha bloqueado la ventana de acceso. Permite ventanas emergentes y vuelve a pulsar.';
    if (c === 'auth/popup-closed-by-user' || c === 'auth/cancelled-popup-request') return 'Acceso cancelado.';
    if (c === 'timeout' || c === 'unavailable') return 'Sin conexión con Firebase. Se reintentará.';
    return 'Error: ' + (c || (e && e.message) || e);
  }

  function estado(txt, err) { estadoTxt = txt; estadoErr = !!err; pintar(); }

  function pintar() {
    const el = document.getElementById('sync-estado');
    if (!el) return;
    const entrar = document.getElementById('btn-sync-entrar');
    const ahora = document.getElementById('btn-sync-ahora');
    const salir = document.getElementById('btn-sync-salir');
    const hayNube = Nube.disponible();
    entrar.hidden = !hayNube || !!usuario;
    ahora.hidden = !usuario;
    salir.hidden = !usuario;
    let txt = estadoTxt;
    if (!txt) {
      if (!hayNube) txt = 'La sincronización no está disponible ahora (hace falta conexión la primera vez). Los datos siguen guardándose en este dispositivo.';
      else if (!usuario) txt = 'Sin sincronizar: los datos solo están en este dispositivo. Inicia sesión para usar los mismos datos en el móvil y en el ordenador.';
      else {
        const u = S.meta.syncUltima;
        txt = `Conectado como ${usuario.email}. ` + (u ? 'Última sincronización: ' + new Date(u).toLocaleString('es-ES', { dateStyle: 'short', timeStyle: 'short' }) + '.' : 'Aún sin sincronizar.');
      }
    }
    if (usuario || ultimo) {
      const pr = S.pres && S.pres.total ? fmt(S.pres.total) : 'no definido';
      const nube = ajustesNube ? (Object.keys(ajustesNube).join(', ') || 'ninguno') : '—';
      txt += `\n[Versión ${APP_V}] Aquí: ${S.tickets.length} tickets, ${S.movs.length} movimientos, presupuesto ${pr}. Ajustes en la nube: ${nube}.` + (ultimo ? '\n' + ultimo : '');
    }
    el.style.whiteSpace = 'pre-line';
    el.textContent = txt;
    el.classList.toggle('error', estadoErr);
  }

  async function refrescarPantalla() {
    await cargarTodo();
    const vis = (id) => { const e = document.getElementById(id); return e && !e.hidden; };
    if (vis('vista-lista')) renderLista();
    if (vis('vista-movs')) renderMovs();
    if (vis('vista-resumen')) renderResumen();
    if (vis('vista-ajustes')) pintarAjustes();
  }

  /* ---------- reinicio (borrar y empezar de nuevo) ---------- */
  // Un reinicio es un aviso guardado en la nube: «borra esto, creado antes de la fecha t». Cada dispositivo lo aplica una vez,
  // y lo creado después (por ejemplo, los extractos que se vuelven a subir) se conserva.
  function cubierto(tipo, x) {
    const c = x.creado || x.modificado || '';
    return (S.meta.reinicios || []).some((ev) => c <= ev.t && (tipo === 'ticket' ? ev.alcance === 'todo' : (ev.alcance === 'movs' || ev.alcance === 'todo' || (ev.alcance === 'entidad' && x.cuenta === ev.entidad))));
  }

  async function aplicarReinicioLocal(ev) {
    const t = db.transaction(['tickets', 'fotos', 'movs', 'meta'], 'readwrite');
    const viejo = (x) => (x.creado || x.modificado || '') <= ev.t;
    const movs = await req(t.objectStore('movs').getAll());
    movs.filter((m) => viejo(m) && (ev.alcance !== 'entidad' || m.cuenta === ev.entidad)).forEach((m) => t.objectStore('movs').delete(m.id));
    if (ev.alcance === 'todo') {
      const tks = await req(t.objectStore('tickets').getAll());
      tks.filter(viejo).forEach((tk) => { t.objectStore('tickets').delete(tk.id); t.objectStore('fotos').delete(tk.id); });
      ['categorias', 'tarjetas', 'presupuesto', 'cuentas', 'entBajas', 'borrados', 'metaMod', 'ultimaTarjeta', 'syncPush', 'syncPull', 'syncPullM', 'syncCompleta14'].forEach((k) => t.objectStore('meta').delete(k));
    }
    if (ev.reglas || ev.alcance === 'todo') t.objectStore('meta').delete('reglas');
    const lista = [...(S.meta.reinicios || []).filter((e) => e.id !== ev.id), ev].slice(-30);
    t.objectStore('meta').put({ k: 'reinicios', v: lista });
    await done(t);
    await cargarTodo();
    ajustesNube = null;
  }

  async function reiniciar(ev) {
    for (let i = 0; i < 60 && corriendo; i++) await new Promise((r) => setTimeout(r, 500));
    corriendo = true;
    try {
      if (usuario) {
        if (!navigator.onLine) throw new Error('Sin conexión: para borrar también en la nube y en los demás dispositivos hace falta internet. Inténtalo de nuevo con conexión.');
        estado('Borrando en la nube…');
        await conTiempo(Nube.borrarPorAlcance(ev, S.tickets.map((tk) => tk.id)), 180000);
        await conTiempo(Nube.subirReinicio(ev), 30000);
      }
      await aplicarReinicioLocal(ev);
      estado('');
    } catch (e) { estado(mensajeError(e), true); throw e; } finally { corriendo = false; }
    await refrescarPantalla();
  }

  async function bajar() {
    let cambios = 0;
    // 0) reinicios hechos desde otro dispositivo
    const evs = await conTiempo(Nube.traerReinicios(), 30000);
    const hechos = new Set((S.meta.reinicios || []).map((e) => e.id));
    for (const ev of evs.filter((e) => e && e.id && typeof e.t === 'string' && !hechos.has(e.id)).sort((a, b) => a.t.localeCompare(b.t))) { await aplicarReinicioLocal(ev); cambios++; }
    const desde = Math.max(0, (Number(S.meta.syncPull) || 0) - 2000);
    const remotos = await conTiempo(Nube.traer('tickets', desde), 40000);
    let maxSync = Number(S.meta.syncPull) || 0;
    const locales = new Map(S.tickets.map((t) => [t.id, t]));
    const borrados = S.meta.borrados || {};
    const t = db.transaction(['tickets', 'fotos'], 'readwrite');
    for (const r of remotos) {
      if (r._sync > maxSync) maxSync = r._sync;
      const l = locales.get(r.id);
      if (r.eliminado) {
        if (l && (r.modificado || '') >= l.modificado) { t.objectStore('tickets').delete(r.id); t.objectStore('fotos').delete(r.id); cambios++; }
        continue;
      }
      if (!ok(r) || cubierto('ticket', r)) continue;
      const b = borrados[r.id];
      if (b && b >= r.modificado) continue; // lo borré aquí después: se subirá el borrado
      if (!l || r.modificado > l.modificado) { t.objectStore('tickets').put(limpio(r)); cambios++; }
    }
    await done(t);

    // ajustes (categorías, tarjetas, presupuesto): son pocos, se leen enteros
    const ajustes = await conTiempo(Nube.traer('ajustes', 0), 30000);
    ajustesNube = {};
    ajustes.forEach((a) => { if (SYNC_KEYS.includes(a.id)) ajustesNube[a.id] = typeof a.modificado === 'string' ? a.modificado : ''; });
    const mm = { ...(S.meta.metaMod || {}) };
    // Ajustes guardados antes de existir la sincronización no tienen fecha de cambio: se marcan con una fecha muy
    // antigua, de modo que se suben si la nube no los tiene y, si otro dispositivo ya los cambió, gana el de la nube.
    SYNC_KEYS.forEach((k) => { if (S.meta[k] !== undefined && !mm[k]) mm[k] = '1970-01-01T00:00:00.000Z'; });
    const ta = db.transaction('meta', 'readwrite');
    // Entidades dadas de baja o de alta: se juntan las de los dos dispositivos y gana, para cada nombre, la más reciente.
    const mergeBajas = (x, z) => { const o = { ...(x || {}) }; for (const [k, v] of Object.entries(z || {})) if (v && typeof v.t === 'string' && (!o[k] || o[k].t < v.t)) o[k] = v; return o; };
    let remotoBajas = {};
    const rb = ajustes.find((a) => a.id === 'entBajas' && typeof a.v === 'string');
    if (rb) { try { remotoBajas = JSON.parse(rb.v) || {}; } catch (_) { /* dato dañado */ } }
    const bajasM = mergeBajas(S.meta.entBajas, remotoBajas);
    const cn = (x) => JSON.stringify(Object.fromEntries(Object.entries(x || {}).sort()));
    if (cn(bajasM) !== cn(S.meta.entBajas || {})) { ta.objectStore('meta').put({ k: 'entBajas', v: bajasM }); mm.entBajas = new Date().toISOString(); cambios++; }
    const baja = (n) => !!bajasM[n] && bajasM[n].vivo === false;
    for (const a of ajustes) {
      if (a.id === 'entBajas') continue;
      if (!SYNC_KEYS.includes(a.id) || typeof a.modificado !== 'string' || typeof a.v !== 'string') continue;
      if (a.modificado > (mm[a.id] || '')) {
        try {
          let v = JSON.parse(a.v);
          // tarjetas y cuentas: se juntan las listas de los dos dispositivos para no perder ningún nombre
          if ((a.id === 'tarjetas' || a.id === 'cuentas') && Array.isArray(v) && Array.isArray(S.meta[a.id])) v = [...new Set([...v, ...S.meta[a.id]])].filter((n) => !baja(n));
          if (a.id === 'reglas' && v && typeof v === 'object' && !Array.isArray(v)) v = { ...(S.meta.reglas || {}), ...v };
          const canon = (x) => JSON.stringify(Array.isArray(x) ? [...x].sort() : x && typeof x === 'object' ? Object.fromEntries(Object.entries(x).sort()) : x);
          const distinta = canon(v) !== canon(JSON.parse(a.v));
          ta.objectStore('meta').put({ k: a.id, v }); mm[a.id] = distinta ? new Date().toISOString() : a.modificado; cambios++;   // si la unión añade nombres, se vuelve a subir
        } catch (_) { /* dato dañado */ }
      }
    }
    ta.objectStore('meta').put({ k: 'metaMod', v: mm });
    ta.objectStore('meta').put({ k: 'syncPull', v: maxSync });
    await done(ta);
    await cargarTodo();
    // quita de las listas locales las entidades que otro dispositivo ha dado de baja
    for (const k of ['cuentas', 'tarjetas']) {
      const l = S.meta[k], bj = S.meta.entBajas || {};
      if (Array.isArray(l)) { const f = l.filter((n) => !(bj[n] && bj[n].vivo === false)); if (f.length !== l.length) { await setMeta(k, f); cambios++; } }
    }
    cambios += await bajarMovs();
    return cambios;
  }

  // Movimientos del banco (se actualizan, no se borran: lo que sobra se marca como «ignorar»)
  const okMov = (r) => r && typeof r.id === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(r.fecha || '') && Number.isInteger(r.cents) && typeof r.modificado === 'string' && (r.origen === 'cuenta' || r.origen === 'tarjeta');
  async function bajarMovs() {
    const desde = Math.max(0, (Number(S.meta.syncPullM) || 0) - 2000);
    const remotos = await conTiempo(Nube.traer('movs', desde), 40000);
    let max = Number(S.meta.syncPullM) || 0;
    const locales = new Map(S.movs.map((m) => [m.id, m]));
    const t = db.transaction(['movs', 'meta'], 'readwrite');
    let n = 0;
    for (const r of remotos) {
      if (r._sync > max) max = r._sync;
      if (!okMov(r) || cubierto('mov', r)) continue;
      const l = locales.get(r.id);
      if (!l || r.modificado > l.modificado) {
        const { _sync, sync, ...m } = r;
        t.objectStore('movs').put(m); n++;
      }
    }
    t.objectStore('meta').put({ k: 'syncPullM', v: max });
    await done(t);
    if (n) await cargarTodo();
    return n;
  }

  async function bajarFotos() {
    const tx = db.transaction('fotos', 'readonly');
    const recs = new Map((await req(tx.objectStore('fotos').getAll())).map((r) => [r.id, r]));
    const faltan = S.tickets.filter((tk) => {
      if (!tk.tieneFoto || sinRemoto.has(tk.id)) return false;
      const r = recs.get(tk.id);
      return !r || (r.fotoV && tk.fotoV && tk.fotoV > r.fotoV);
    });
    let n = 0;
    for (const tk of faltan) {
      estado(`Descargando fotos… ${n + 1}/${faltan.length}`);
      const f = await conTiempo(Nube.traerFoto(tk.id), 60000);
      if (!f) { sinRemoto.add(tk.id); continue; }
      const t = db.transaction('fotos', 'readwrite');
      t.objectStore('fotos').put({ id: tk.id, blob: f.blob, fotoV: f.fotoV || tk.fotoV });
      await done(t);
      n++;
    }
    return n;
  }

  async function subir(inicio) {
    const desde = S.meta.syncPush || '';
    // Una vez con esta versión se reenvía todo (tickets y movimientos), por si una versión anterior dio por subido algo que no llegó.
    const completa = !S.meta.syncCompleta14;
    const pendFotos = S.tickets.filter((t) => t.modificado > desde);
    const pend = completa ? S.tickets.slice() : pendFotos;
    const borr = Object.entries(S.meta.borrados || {}).filter(([, ts]) => ts > desde);
    const mm = S.meta.metaMod || {};
    // Un ajuste se sube si la nube no lo tiene o lo tiene más antiguo (así también se recupera un presupuesto que
    // quedó sin subir en una versión anterior). Sin datos de la nube, vale la regla de «cambiado desde la última subida».
    const ajustes = SYNC_KEYS.filter((k) => S.meta[k] !== undefined &&
      (ajustesNube ? (mm[k] || '1970-01-01T00:00:00.000Z') > (ajustesNube[k] ?? '') : (mm[k] || '') > desde));

    // 1) fotos (antes que el ticket, para que el otro dispositivo no vea un ticket sin foto)
    const conFoto = pendFotos.filter((tk) => (tk.fotoV || tk.creado) > desde);
    let n = 0;
    let omitidas = 0;
    for (const tk of conFoto) {
      estado(`Subiendo fotos… ${n + 1}/${conFoto.length}`);
      n++;
      if (!tk.tieneFoto) {
        // solo si la foto se quitó después de crear el ticket (si no, no hay nada que borrar en la nube)
        if (tk.fotoV && tk.fotoV !== tk.creado) await conTiempo(Nube.borrarFoto(tk.id), 30000);
        continue;
      }
      const rec = await req(db.transaction('fotos').objectStore('fotos').get(tk.id));
      if (!rec || !rec.blob) continue;
      let blob = rec.blob;
      if (blob.size > FOTO_MAX) blob = await comprimir(blob, 1000, 0.6);
      if (blob.size > FOTO_MAX) { omitidas++; continue; }
      await conTiempo(Nube.subirFoto(tk.id, blob, tk.fotoV || tk.creado), 90000);
      if (!rec.fotoV) { const t = db.transaction('fotos', 'readwrite'); t.objectStore('fotos').put({ ...rec, fotoV: tk.fotoV || tk.creado }); await done(t); }
    }
    // 2) tickets y borrados
    estado('Subiendo cambios…');
    const docs = pend.map((tk) => ({ id: tk.id, data: limpio(tk) }));
    borr.forEach(([id, ts]) => docs.push({ id, data: { id, eliminado: true, modificado: ts } }));
    if (docs.length) await conTiempo(Nube.subir('tickets', docs), 60000);
    const movsPend = completa ? S.movs.slice() : S.movs.filter((m) => m.modificado > desde);
    if (movsPend.length) await conTiempo(Nube.subir('movs', movsPend.map((m) => ({ id: m.id, data: { ...m } }))), 60000);
    // 3) ajustes
    if (ajustes.length) {
      await conTiempo(Nube.subir('ajustes', ajustes.map((k) => ({ id: k, data: { k, v: JSON.stringify(S.meta[k]), modificado: mm[k] || '1970-01-01T00:00:00.000Z' } }))), 30000);
      if (ajustesNube) ajustes.forEach((k) => { ajustesNube[k] = mm[k] || '1970-01-01T00:00:00.000Z'; });
    }

    const t = db.transaction('meta', 'readwrite');
    metaPut(t, 'syncPush', inicio);
    metaPut(t, 'syncCompleta14', true);
    await done(t);
    return { subidos: docs.length + ajustes.length + movsPend.length, omitidas };
  }

  async function sincronizar(manual) {
    if (!usuario || !Nube.disponible()) { if (manual) toast('Inicia sesión para sincronizar'); return; }
    if (!navigator.onLine) { estado('Sin conexión: los cambios se subirán cuando vuelva.'); return; }
    if (corriendo) { repetir = true; return; }
    corriendo = true;
    try {
      estado('Sincronizando…');
      const inicio = new Date(Date.now() - 1000).toISOString();
      const bajados = await bajar();
      const fotos = await bajarFotos();
      const r = await subir(inicio);
      const t = db.transaction('meta', 'readwrite');
      metaPut(t, 'syncUltima', new Date().toISOString());
      await done(t);
      if (bajados || fotos) { if (S.movs.length) await conciliar(); await refrescarPantalla(); }
      ultimo = `Última sincronización ${new Date().toLocaleTimeString('es-ES', { timeStyle: 'short' })}: ${bajados} recibidos, ${r.subidos} enviados. Sin errores.`;
      estado('');
      if (r.omitidas) toast(`${r.omitidas} foto(s) son demasiado grandes y no se han subido`, 6000);
      else if (manual) toast(bajados || r.subidos ? `Sincronizado (${bajados} recibidos, ${r.subidos} enviados)` : 'Todo al día');
    } catch (e) {
      ultimo = `Fallo a las ${new Date().toLocaleTimeString('es-ES', { timeStyle: 'short' })}: ${(e && e.code) || ''} ${(e && e.message) || e}`;
      estado(mensajeError(e), true);
      if (manual) toast(mensajeError(e), 7000);
    } finally {
      corriendo = false;
      if (repetir) { repetir = false; cambio(); }
    }
  }

  function cambio() {
    if (!usuario) return;
    clearTimeout(temporizador);
    temporizador = setTimeout(() => sincronizar(false), 3000);
  }

  async function entrar() {
    try {
      estado('Abriendo el acceso con Google…');
      await Nube.entrar();
    } catch (e) { estado(mensajeError(e), true); }
  }

  async function salir() {
    if (!confirm('¿Cerrar sesión? Los datos de este dispositivo se conservan, pero dejarán de sincronizarse.')) return;
    try { await Nube.salir(); } catch (_) { /* nada */ }
    estado('');
  }

  function arrancar() {
    pintar();
    if (!Nube.disponible()) return;
    try {
      Nube.iniciar();
      Nube.alCambiarUsuario(async (u) => {
        if (u && u.email !== CORREO_PERMITIDO) {
          estado('Esta app solo admite la cuenta ' + CORREO_PERMITIDO + '.', true);
          try { await Nube.salir(); } catch (_) { /* nada */ }
          return;
        }
        usuario = u;
        if (u) { estado(''); sincronizar(false); } else { pintar(); }
      });
    } catch (e) { estado(mensajeError(e), true); return; }
    window.addEventListener('online', () => cambio());
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible' || !usuario) return;
      const u = S.meta.syncUltima ? Date.parse(S.meta.syncUltima) : 0;
      if (Date.now() - u > 15000) sincronizar(false);
    });
    // con la app abierta, mira cada 2 minutos si el otro dispositivo ha subido algo
    setInterval(() => { if (document.visibilityState === 'visible' && usuario) sincronizar(false); }, 120000);
    const b = (id, fn) => { const e = document.getElementById(id); if (e) e.addEventListener('click', fn); };
    b('btn-sync-entrar', entrar);
    b('btn-sync-ahora', () => sincronizar(true));
    b('btn-sync-salir', salir);
  }

  return { arrancar, cambio, pintar, ahora: () => sincronizar(true), reiniciar, cubierto };
})();
window.Sync = Sync; // las constantes de nivel superior no cuelgan de window; app.js lo busca ahí

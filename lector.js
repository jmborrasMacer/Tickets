'use strict';
/* Lector de tickets: OCR local (Tesseract.js) + extracción de importe, fecha, comercio, categoría y tarjeta.
   Todo se ejecuta en el móvil; la foto no se envía a ningún servidor. */

const Lector = (() => {
  let worker = null;
  let cargando = null;
  let alProgreso = null;

  const abs = (p) => new URL(p, location.href).href;
  const norm = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

  function cargarScript(src) {
    return new Promise((res, rej) => {
      const s = document.createElement('script');
      s.src = src; s.onload = res;
      s.onerror = () => rej(new Error('No se pudo cargar el motor de lectura'));
      document.head.appendChild(s);
    });
  }

  async function motor() {
    if (worker) return worker;
    if (!cargando) {
      cargando = (async () => {
        if (!window.Tesseract) await cargarScript('vendor/tesseract.min.js');
        const w = await Tesseract.createWorker('spa', 1, {
          workerPath: abs('vendor/worker.min.js'),
          corePath: abs('vendor/tesseract-core-simd-lstm.wasm.js'),
          langPath: abs('vendor/'),
          gzip: true,
          logger: (m) => { if (alProgreso) alProgreso(m); }
        });
        await w.setParameters({ tessedit_pageseg_mode: '6', preserve_interword_spaces: '1' });
        worker = w;
        return w;
      })().catch((e) => { cargando = null; throw e; });
    }
    return cargando;
  }

  /* Imagen para OCR: escala de grises + estirado de contraste. No se guarda, solo se lee. */
  async function prepararImagen(fuente, modo, maxLado = 2400) {
    let bmp;
    try { bmp = await createImageBitmap(fuente, { imageOrientation: 'from-image' }); }
    catch (_) {
      bmp = await new Promise((res, rej) => {
        const url = URL.createObjectURL(fuente);
        const img = new Image();
        img.onload = () => { URL.revokeObjectURL(url); res(img); };
        img.onerror = () => { URL.revokeObjectURL(url); rej(new Error('Imagen no válida')); };
        img.src = url;
      });
    }
    const k = Math.min(1, maxLado / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas');
    c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bmp, 0, 0, c.width, c.height);
    if (bmp.close) bmp.close();
    const img = ctx.getImageData(0, 0, c.width, c.height);
    const d = img.data, n = d.length / 4;
    const hist = new Uint32Array(256);
    for (let i = 0; i < n; i++) {
      const g = (d[i * 4] * 77 + d[i * 4 + 1] * 150 + d[i * 4 + 2] * 29) >> 8;
      d[i * 4] = g; hist[g]++;
    }
    let acc = 0, lo = 0, hi = 255;
    for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= n * 0.02) { lo = v; break; } }
    acc = 0;
    for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc >= n * 0.20) { hi = v; break; } }
    if (hi - lo < 30) { lo = 0; hi = 255; }
    const esc = 255 / (hi - lo);
    for (let i = 0; i < n; i++) {
      const v = Math.max(0, Math.min(255, (d[i * 4] - lo) * esc));
      d[i * 4] = d[i * 4 + 1] = d[i * 4 + 2] = v; d[i * 4 + 3] = 255;
    }
    if (modo === 'adaptativo') umbralAdaptativo(d, c.width, c.height);
    ctx.putImageData(img, 0, 0);
    return c;
  }

  // Binarización local: cada píxel se compara con la media de su entorno (corrige sombras y luz desigual).
  function umbralAdaptativo(d, w, h) {
    const integ = new Float64Array((w + 1) * (h + 1));
    for (let y = 0; y < h; y++) {
      let fila = 0;
      for (let x = 0; x < w; x++) {
        fila += d[(y * w + x) * 4];
        integ[(y + 1) * (w + 1) + (x + 1)] = integ[y * (w + 1) + (x + 1)] + fila;
      }
    }
    const r = Math.max(20, Math.round(Math.min(w, h) / 14));
    const out = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      const y0 = Math.max(0, y - r), y1 = Math.min(h, y + r + 1);
      for (let x = 0; x < w; x++) {
        const x0 = Math.max(0, x - r), x1 = Math.min(w, x + r + 1);
        const suma = integ[y1 * (w + 1) + x1] - integ[y0 * (w + 1) + x1] - integ[y1 * (w + 1) + x0] + integ[y0 * (w + 1) + x0];
        const media = suma / ((x1 - x0) * (y1 - y0));
        out[y * w + x] = d[(y * w + x) * 4] < media * 0.86 ? 0 : 255;
      }
    }
    for (let i = 0; i < w * h; i++) { const v = out[i]; d[i * 4] = d[i * 4 + 1] = d[i * 4 + 2] = v; d[i * 4 + 3] = 255; }
  }

  async function leerTexto(fuente, progreso, modo = 'global') {
    alProgreso = progreso || null;
    const w = await motor();
    const lienzo = await prepararImagen(fuente, modo);
    const r = await w.recognize(lienzo);
    return r.data.text || '';
  }

  /* ---------------- extracción de datos ---------------- */

  // En tokens que parecen números, corrige confusiones típicas del OCR (O→0, l/I/|→1, S→5, B→8).
  function arreglaDigitos(linea) {
    return linea.replace(/\S+/g, (tok) => {
      if ((tok.match(/\d/g) || []).length < 2) return tok;
      if (!/^[\dOolI|SB.,:/\-€*]+$/.test(tok)) return tok;
      return tok.replace(/[Oo]/g, '0').replace(/[lI|]/g, '1').replace(/S/g, '5').replace(/B/g, '8');
    });
  }

  const RE_IMPORTE = /(?<![\d.,])(\d{1,3}(?:\.\d{3})+|\d+)[.,](\d{2})(?![\d%]|[.,]\d)/g;
  const KW_TOTAL = /\b(total|importe|a pagar|pagar|total venta|total ticket|total eur|suma)\b/;
  const KW_PAGO = /(tarjeta|visa|mastercard|maestro|contactless|credito|debito|pago|cobrado|bizum)/;
  const KW_EXCLUIR = /(subtotal|sub-total|sub total|\biva\b|i\.v\.a|base imp|base|cuota|entrega|devoluci|cambio|efectivo|descuento|\bdto|ahorro|punto|recibid|devuelt|\btipo\b|%|propina|\bkg\b|\bud\b|unidad|precio|\bp\.?v\.?p)/;

  function extraerImportes(linea) {
    const out = [];
    for (const m of linea.matchAll(RE_IMPORTE)) {
      const ent = m[1].replace(/\./g, '');
      const cents = parseInt(ent, 10) * 100 + parseInt(m[2], 10);
      if (cents > 0 && cents < 10000000) out.push(cents);
    }
    return out;
  }

  function buscarImporte(lineas) {
    const cand = [];
    lineas.forEach((raw, i) => {
      const l = norm(raw);
      let imp = extraerImportes(raw);
      let score = 0;
      if (KW_TOTAL.test(l)) score += 5;
      if (/^\s*total\b/.test(l)) score += 2;
      if (KW_PAGO.test(l)) score += 2;
      if (KW_EXCLUIR.test(l) && !/^\s*total\b/.test(l)) score -= 7;
      // "TOTAL" en una línea y el importe en la siguiente
      if (!imp.length && KW_TOTAL.test(l) && !KW_EXCLUIR.test(l)) {
        for (let j = i + 1; j <= i + 2 && j < lineas.length; j++) {
          const sig = extraerImportes(lineas[j]);
          if (sig.length && !KW_EXCLUIR.test(norm(lineas[j]))) { imp = sig; break; }
        }
      }
      if (!imp.length) return;
      cand.push({ cents: imp[imp.length - 1], score, i });
    });
    if (!cand.length) return { cents: null, conf: 'ninguna' };
    cand.sort((a, b) => b.score - a.score || b.cents - a.cents || a.i - b.i);
    const cruzado = (cents) => {
      let sub = null, ent = null, cam = null;
      lineas.forEach((raw) => {
        const l = norm(raw), im = extraerImportes(raw);
        if (!im.length) return;
        if (/sub-?\s?total/.test(l)) sub = im[im.length - 1];
        else if (/entregad|entrega\b/.test(l)) ent = im[im.length - 1];
        else if (/cambio|devoluci/.test(l)) cam = im[im.length - 1];
      });
      if (sub !== null && cents < sub) return false;
      if (ent !== null && cam !== null && ent - cam > 0 && ent - cam !== cents) return false;
      return true;
    };
    const mejor = cand[0];
    if (mejor.score >= 5) {
      // Si hay varias líneas "total" con distinto importe, nos quedamos con el mayor de las de máxima puntuación.
      const top = cand.filter((c) => c.score === mejor.score);
      const max = top.reduce((a, c) => (c.cents > a.cents ? c : a), top[0]);
      return { cents: max.cents, conf: cruzado(max.cents) ? 'alta' : 'baja' };
    }
    if (mejor.score >= 2) return { cents: mejor.cents, conf: 'media' };
    const sinExcluir = cand.filter((c) => c.score >= 0);
    if (sinExcluir.length) return { cents: sinExcluir.reduce((a, c) => (c.cents > a.cents ? c : a), sinExcluir[0]).cents, conf: 'baja' };
    return { cents: null, conf: 'ninguna' };
  }

  const MESES = { ene: 1, feb: 2, mar: 3, abr: 4, may: 5, jun: 6, jul: 7, ago: 8, sep: 9, set: 9, oct: 10, nov: 11, dic: 12 };
  const pad2 = (n) => String(n).padStart(2, '0');

  function fechaValida(d, m, a) {
    if (a < 100) a += 2000;
    if (m < 1 || m > 12 || d < 1 || d > 31 || a < 2000) return null;
    const f = new Date(a, m - 1, d);
    if (f.getMonth() !== m - 1) return null;
    const lim = new Date(); lim.setDate(lim.getDate() + 2);
    if (f > lim) return null;
    return `${a}-${pad2(m)}-${pad2(d)}`;
  }

  function buscarFecha(lineas) {
    for (const raw of lineas) {
      const l = arreglaDigitos(raw);
      let m = l.match(/(?<!\d)(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4}|\d{2})(?!\d)/);
      if (m) { const f = fechaValida(+m[1], +m[2], +m[3]); if (f) return f; }
      m = l.match(/(?<!\d)(\d{4})[\/\-.](\d{1,2})[\/\-.](\d{1,2})(?!\d)/);
      if (m) { const f = fechaValida(+m[3], +m[2], +m[1]); if (f) return f; }
      m = norm(l).match(/(?<!\d)(\d{1,2})[\s\-\/.]*(ene|feb|mar|abr|may|jun|jul|ago|sep|set|oct|nov|dic)[a-z]*[\s\-\/.,]*(\d{4}|\d{2})(?!\d)/);
      if (m) { const f = fechaValida(+m[1], MESES[m[2]], +m[3]); if (f) return f; }
    }
    return null;
  }

  // Comercios conocidos: [expresión sobre texto normalizado, nombre, categoría sugerida]
  const CONOCIDOS = [
    [/mercadona/, 'Mercadona', 'alimen'], [/carrefour/, 'Carrefour', 'alimen'], [/\blidl\b/, 'Lidl', 'alimen'],
    [/\baldi\b/, 'Aldi', 'alimen'], [/supermercados dia|\bdia\s*%|\bdia s\.?a/, 'Dia', 'alimen'], [/consum\b/, 'Consum', 'alimen'],
    [/eroski/, 'Eroski', 'alimen'], [/alcampo/, 'Alcampo', 'alimen'], [/hipercor|supercor/, 'Hipercor', 'alimen'],
    [/el corte ingles/, 'El Corte Inglés', 'compra'], [/\bikea\b/, 'Ikea', 'hogar'], [/leroy merlin/, 'Leroy Merlin', 'hogar'],
    [/bricomart/, 'Bricomart', 'hogar'], [/decathlon/, 'Decathlon', 'compra'], [/\bzara\b/, 'Zara', 'ropa'],
    [/\bmango\b/, 'Mango', 'ropa'], [/primark/, 'Primark', 'ropa'], [/\brepsol\b/, 'Repsol', 'combust'],
    [/\bcepsa\b/, 'Cepsa', 'combust'], [/\bmoeve\b/, 'Moeve', 'combust'], [/\bgalp\b/, 'Galp', 'combust'],
    [/\bshell\b/, 'Shell', 'combust'], [/ballenoil/, 'Ballenoil', 'combust'], [/plenergy/, 'Plenergy', 'combust'],
    [/\bbp\b.*(estacion|e\.s\.)|estacion.*\bbp\b/, 'BP', 'combust'], [/burger king/, 'Burger King', 'restaur'],
    [/mcdonald/, "McDonald's", 'restaur'], [/telepizza/, 'Telepizza', 'restaur'], [/starbucks/, 'Starbucks', 'restaur'],
    [/100 montaditos/, '100 Montaditos', 'restaur'], [/foster'?s hollywood/, "Foster's Hollywood", 'restaur'],
    [/amazon/, 'Amazon', 'compra'], [/media ?markt/, 'MediaMarkt', 'compra'], [/\bfnac\b/, 'Fnac', 'compra'],
    [/\bworten\b/, 'Worten', 'compra'], [/tiendanimal/, 'Tiendanimal', 'compra'], [/kiwoko/, 'Kiwoko', 'compra'],
    [/\bsprinter\b/, 'Sprinter', 'ropa'], [/\bpull ?& ?bear\b/, 'Pull&Bear', 'ropa'], [/\bbershka\b/, 'Bershka', 'ropa']
  ];

  const PALABRAS_CAT = [
    [/gasolin|diesel|gasoleo|\bsp ?9[58]\b|\be10\b|surtidor|carburante/, 'combust'],
    [/restaurante|cafeteria|\bbar\b|menu de(?:l)? dia|camarer|pizzeria|hamburgueseria|cerveceria|taberna|\bmesa \d/, 'restaur'],
    [/farmacia|parafarmacia|clinica|dental|optica|ortopedia/, 'salud'],
    [/supermercado|hipermercado|frutas|panaderia|carniceria|pescaderia|ultramarinos|fruteria/, 'alimen'],
    [/ferreteria|bricolaje|muebles|colchon/, 'hogar'],
    [/textil|moda|calzado|zapater/, 'ropa'],
    [/parking|aparcamiento|\btaxi\b|renfe|peaje|autopista|\bmetro\b|\bbus\b/, 'transp'],
    [/\bcine\b|teatro|entradas|museo|concierto/, 'ocio']
  ];

  const NO_COMERCIO = /(ticket|factura|simplificad|\bcif\b|\bnif\b|\btel\b|telf|telefono|\bc\/|calle|avda|avenida|plaza|\bwww\b|http|\b\d{5}\b|fecha|hora|cliente|bienvenid|gracias|copia|operacion|terminal|\bn[ºo°]\b|^\W*\d)/;

  function titulo(s) {
    if (s !== s.toUpperCase()) return s;
    return s.toLowerCase().replace(/(^|[\s'’.-])(\p{L})/gu, (m, a, b) => a + b.toUpperCase());
  }

  function buscarComercio(lineas, textoNorm) {
    for (const [re, nombre, cat] of CONOCIDOS) if (re.test(textoNorm)) return { nombre, catClave: cat };
    for (const raw of lineas.slice(0, 10)) {
      const t = raw.replace(/[^\p{L}\p{N}&.,'’\- ]/gu, ' ').replace(/\s+/g, ' ').trim();
      const l = norm(t);
      const letras = (t.match(/\p{L}/gu) || []).length;
      if (t.length < 3 || t.length > 45 || letras < 3 || letras / t.length < 0.6) continue;
      const pal = t.split(' ');
      if (pal.length >= 4 && pal.filter((w) => w.length <= 2).length / pal.length > 0.5) continue; // ruido (p. ej. líneas de asteriscos)
      if (NO_COMERCIO.test(l)) continue;
      const limpio = t.replace(/[,\s]*\b(S\.?\s?L\.?\s?U?|S\.?\s?A\.?|S\.?\s?C\.?)\.?$/i, '').trim();
      if (limpio.length >= 3) return { nombre: titulo(limpio), catClave: '' };
    }
    return { nombre: '', catClave: '' };
  }

  function buscarCategoria(textoNorm, clave, cats) {
    let k = clave;
    if (!k) for (const [re, c] of PALABRAS_CAT) if (re.test(textoNorm)) { k = c; break; }
    if (!k) return '';
    return cats.find((c) => norm(c).includes(k)) || '';
  }

  function buscarTarjeta(lineas) {
    for (const raw of lineas) {
      const l = arreglaDigitos(raw);
      if (!/(tarj|visa|master|maestro|amex|contactless|[*xX•]{2,}|\.{3,})/i.test(l)) continue;
      const m = l.match(/[*xX•.#]{2,}\s*(?:\d\s)?(\d{4})\b/) || l.match(/(?:tarj\w*|visa|master\w*|maestro)[^\d\n]{0,30}(\d{4})\s*$/i);
      if (m) return m[1];
    }
    return '';
  }

  function analizar(texto, { cats = [] } = {}) {
    const lineas = texto.split(/\r?\n/).map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean).map(arreglaDigitos).map((s, i) => s);
    // arreglaDigitos solo corrige tokens numéricos; las líneas originales se conservan para el comercio
    const originales = texto.split(/\r?\n/).map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
    const textoNorm = norm(originales.join('\n'));
    const imp = buscarImporte(lineas);
    const com = buscarComercio(originales, textoNorm);
    return {
      cents: imp.cents,
      confImporte: imp.conf,
      fecha: buscarFecha(originales),
      comercio: com.nombre,
      categoria: buscarCategoria(textoNorm, com.catClave, cats),
      ult4: buscarTarjeta(originales)
    };
  }

  const PUNTOS = { alta: 3, media: 2, baja: 1, ninguna: 0 };
  const puntos = (r) => PUNTOS[r.confImporte] + (r.fecha ? 1 : 0) + (r.comercio ? 1 : 0);
  const completo = (r) => r.confImporte === 'alta' && !!r.fecha && !!r.comercio;

  /* Primera lectura normal; si no sale completa y fiable, segunda con binarización adaptativa y se queda lo mejor. */
  async function leer(fuente, opciones = {}) {
    const t1 = await leerTexto(fuente, opciones.progreso, 'global');
    const r1 = { texto: t1, ...analizar(t1, opciones) };
    if (completo(r1)) return r1;
    let r2;
    try {
      const t2 = await leerTexto(fuente, opciones.progreso, 'adaptativo');
      r2 = { texto: t2, ...analizar(t2, opciones) };
    } catch (_) { return r1; }
    const [a, b] = puntos(r2) > puntos(r1) ? [r2, r1] : [r1, r2];
    return {
      ...a,
      comercio: a.comercio || b.comercio,
      fecha: a.fecha || b.fecha,
      categoria: a.categoria || b.categoria,
      ult4: a.ult4 || b.ult4,
      texto: r1.texto + '\n\n--- segunda lectura ---\n' + r2.texto
    };
  }

  return { leer, analizar, leerTexto };
})();

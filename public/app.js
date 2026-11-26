/* DNI en Wallet — frontend en JS puro.
 * Flujo: foto frente → foto dorso (el PDF417 se busca en las dos caras) → encuadre (arrastrar / pellizcar) → revisar datos → strip (frente|dorso) → POST → .pkpass
 * Todo ocurre en el teléfono, incluido el armado del .pkpass: al servidor solo se le manda el manifest (hashes)
 * para que lo firme con el certificado de Apple. La foto nunca sale del teléfono; si el armado local falla,
 * se muestra un error en vez de mandarla.
 */
import { buildPassJson, frontRowFields, COLORS } from './pass-json.js';
import { zipStore, sha1hex, utf8, fromBase64 } from './pkpass-build.js';
import { PASS_ASSETS_B64 } from './pass-assets.js';

(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  // ---------- Estado ----------
  // Cada lado: { img, zoom, cx, cy }. zoom ≥ 1 es relativo al encuadre "cover"; (cx, cy) es el centro del recorte
  // en coordenadas normalizadas de la imagen (0..1). Con zoom 1 y centro 0.5 es el recorte centrado de antes.
  const state = {
    front: null,
    back: null,
    frontOnly: true,    // la imagen del pase lleva solo el frente (por defecto; el checkbox aparece recién cuando hay dorso)
    scanning: false,    // buscando el PDF417
    building: false,    // armando el pase para Wallet
    datosEnviados: false, // el armado local ya pidió la firma: los datos del formulario viajaron
    cuilTouched: false, // el usuario editó el CUIL a mano: dejamos de calcularlo
    cuilAuto: false,
    nacTouched: false,  // ídem para la nacionalidad sugerida
    vencTouched: false, // ídem para el vencimiento calculado
    scanned: false,   // ya se leyó el código en alguna de las dos caras
    codeFormat: 'pdf417', // simbología del código leído: 'pdf417' (DNI tarjeta) o 'qr' (DNI electrónico 2026)
    fields: { apellido: '', nombres: '', dni: '', sexo: '', nacimiento: '', ejemplar: '', tramite: '', emision: '', vencimiento: '', nacionalidad: '', cuil: '', raw: '' },
  };

  // Strip de storeCard: 375×123 pt en 1x/2x/3x.
  // El recorte de cada cara mantiene la proporción real de la tarjeta (ID-1, 85.6×54 mm), así no se corta nada:
  // dos caras entran como 186×117 con una franja de 3 pt arriba y abajo; solo el frente entra como 195×123 centrado.
  // Las franjas se pintan del color de fondo del pase, así que no se ven.
  // El strip se pinta con el mismo color de fondo del pase: la foto queda sin fondo propio, flotando sobre el celeste.
  // Wallet recorta la fila de campos a 4 (probado en iPhone el 2026-09-12: con 6 campos descartó SEXO y REFERENCIA),
  // así que el resto de los datos vive en el dorso del pase, no encima de la foto.
  // `radius`: mismo redondeo que el recuadro del código de barras que dibuja Wallet abajo del pase (~8 pt).
  // `safe`: Wallet no encaja los 375 pt del strip en el ancho del pase; lo muestra a su alto y recorta los costados.
  // En la captura real del 2026-09-23 el pase mide 320 pt de ancho y se ven solo los 320 pt del medio, así que
  // todo lo que importa se compone dentro de esa franja.
  const STRIP = { w: 375, h: 123, safe: 320, gap: 4, pad: 6, radius: 8, bg: COLORS.background };
  const CARD_RATIO = 85.6 / 54; // 1.585…
  const ZOOM = { min: 1, max: 5 };

  // ---------- Utilidades de imagen ----------
  function loadImage(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => resolve(img); // Safari aplica la orientación EXIF al <img> al dibujar en canvas
      img.onerror = reject;
      img.src = url;
    });
  }

  /**
   * Región de la imagen (px de imagen) visible en una caja w×h según zoom y centro.
   * Si el recorte se sale del borde, corrige cx/cy en el estado para que el encuadre nunca muestre fondo.
   * Devuelve también `s`: px de caja por px de imagen.
   */
  function cropRect(side, w, h) {
    const iw = side.img.naturalWidth, ih = side.img.naturalHeight;
    const s = Math.max(w / iw, h / ih) * side.zoom;
    const vw = w / s, vh = h / s;
    const sx = clamp(side.cx * iw - vw / 2, 0, iw - vw);
    const sy = clamp(side.cy * ih - vh / 2, 0, ih - vh);
    side.cx = (sx + vw / 2) / iw;
    side.cy = (sy + vh / 2) / ih;
    return { sx, sy, vw, vh, s };
  }

  /** Camino rectangular con esquinas redondeadas; `roundRect` no está en Safari viejos. */
  function roundRectPath(ctx, x, y, w, h, r) {
    const rad = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    if (ctx.roundRect) { ctx.roundRect(x, y, w, h, rad); return; }
    ctx.moveTo(x + rad, y);
    ctx.arcTo(x + w, y, x + w, y + h, rad);
    ctx.arcTo(x + w, y + h, x, y + h, rad);
    ctx.arcTo(x, y + h, x, y, rad);
    ctx.arcTo(x, y, x + w, y, rad);
    ctx.closePath();
  }

  /** Dibuja el recorte de `side` en el rect (x,y,w,h) del contexto. `radius` redondea las esquinas. */
  function drawCrop(ctx, side, x, y, w, h, radius = 0) {
    const r = cropRect(side, w, h);
    if (!radius) { ctx.drawImage(side.img, r.sx, r.sy, r.vw, r.vh, x, y, w, h); return; }
    ctx.save();
    roundRectPath(ctx, x, y, w, h, radius);
    ctx.clip();
    ctx.drawImage(side.img, r.sx, r.sy, r.vw, r.vh, x, y, w, h);
    ctx.restore();
  }

  /** Rectángulo de proporción `ratio` centrado dentro de (x, y, w, h), sin recortar. */
  function fitRect(x, y, w, h, ratio) {
    const rw = Math.min(w, h * ratio), rh = rw / ratio;
    return { x: x + (w - rw) / 2, y: y + (h - rh) / 2, w: rw, h: rh };
  }

  /** True si el pase se arma solo con el frente (por elección o porque todavía no hay dorso). */
  const onlyFront = () => state.frontOnly || !state.back;

  /** Compone el strip: la foto (o las dos) centrada sobre blanco, sin nada encima. */
  function composeStrip(scale) {
    const c = document.createElement('canvas');
    c.width = STRIP.w * scale; c.height = STRIP.h * scale;
    const ctx = c.getContext('2d');
    ctx.fillStyle = STRIP.bg;
    ctx.fillRect(0, 0, c.width, c.height);
    const draw = (side, x, w) => {
      if (!side) return;
      const r = fitRect(x, 0, w, c.height, CARD_RATIO);
      drawCrop(ctx, side, r.x, r.y, r.w, r.h, STRIP.radius * scale);
    };
    if (onlyFront()) {
      draw(state.front, 0, c.width);
    } else {
      // Las dos caras van dentro de la franja que Wallet deja ver (`safe`), con un margen a cada lado para que
      // ninguna llegue pegada al borde del pase y se lea como recortada. Antes ocupaban los 375 pt enteros y
      // el recorte de Wallet se comía unos 21 pt del borde de afuera de cada tarjeta.
      const pad = Math.round(((STRIP.w - STRIP.safe) / 2 + STRIP.pad) * scale);
      const gap = Math.round(STRIP.gap * scale);
      const half = (c.width - pad * 2 - gap) / 2;
      draw(state.front, pad, half);
      draw(state.back, pad + half + gap, half);
    }
    return c;
  }

  function renderPreviewStrip() {
    const target = $('stripCanvas');
    const src = composeStrip(3);
    target.width = src.width; target.height = src.height;
    target.getContext('2d').drawImage(src, 0, 0);
  }

  /** Redibuja el marco de captura de un lado con el recorte actual, a resolución de pantalla. */
  function renderFrame(which) {
    const side = state[which];
    if (!side) return;
    const c = $(which + 'Canvas');
    const W = c.clientWidth, H = c.clientHeight;
    if (!W || !H) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const pw = Math.round(W * dpr), ph = Math.round(H * dpr);
    if (c.width !== pw || c.height !== ph) { c.width = pw; c.height = ph; }
    const ctx = c.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    drawCrop(ctx, side, 0, 0, W, H);
  }

  // Los gestos disparan muchos eventos por segundo; agrupo el redibujado por frame.
  const pendingFrames = new Set();
  let raf = 0;
  function scheduleRender(which) {
    pendingFrames.add(which);
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      for (const w of pendingFrames) renderFrame(w);
      pendingFrames.clear();
      renderPreviewStrip();
    });
  }

  // ---------- Encuadre: arrastrar / pellizcar / rueda ----------
  /** Desplaza el recorte `dx,dy` px CSS del marco (el dedo arrastra la imagen, el centro se mueve al revés). */
  function panBy(which, dx, dy) {
    const side = state[which];
    const c = $(which + 'Canvas');
    const { s } = cropRect(side, c.clientWidth, c.clientHeight);
    side.cx -= dx / (s * side.img.naturalWidth);
    side.cy -= dy / (s * side.img.naturalHeight);
  }

  /** Multiplica el zoom por `factor` manteniendo fijo el punto de la imagen que está bajo (mx,my) px CSS del marco. */
  function zoomAt(which, factor, mx, my) {
    const side = state[which];
    const c = $(which + 'Canvas');
    const W = c.clientWidth, H = c.clientHeight;
    const iw = side.img.naturalWidth, ih = side.img.naturalHeight;
    const before = cropRect(side, W, H);
    const px = before.sx + mx / before.s, py = before.sy + my / before.s;
    side.zoom = clamp(side.zoom * factor, ZOOM.min, ZOOM.max);
    const s = Math.max(W / iw, H / ih) * side.zoom;
    side.cx = (px - mx / s + W / (2 * s)) / iw;
    side.cy = (py - my / s + H / (2 * s)) / ih;
  }

  function resetCrop(which) {
    const side = state[which];
    if (!side) return;
    side.zoom = 1; side.cx = 0.5; side.cy = 0.5;
    scheduleRender(which);
  }

  function wireGestures(which) {
    const c = $(which + 'Canvas');
    const pts = new Map(); // pointerId → {x, y} en px CSS del marco
    const local = (e) => { const r = c.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };

    c.addEventListener('pointerdown', (e) => {
      if (!state[which]) return;
      pts.set(e.pointerId, local(e));
      try { c.setPointerCapture(e.pointerId); } catch { /* ids sintéticos (tests) no se pueden capturar; el gesto funciona igual */ }
      e.preventDefault();
    });
    c.addEventListener('pointermove', (e) => {
      if (!pts.has(e.pointerId)) return;
      const prev = pts.get(e.pointerId);
      const now = local(e);
      if (pts.size === 1) {
        panBy(which, now.x - prev.x, now.y - prev.y);
      } else if (pts.size === 2) {
        const other = [...pts.entries()].find(([id]) => id !== e.pointerId)[1];
        const d0 = Math.hypot(prev.x - other.x, prev.y - other.y);
        const d1 = Math.hypot(now.x - other.x, now.y - other.y);
        const m0 = { x: (prev.x + other.x) / 2, y: (prev.y + other.y) / 2 };
        const m1 = { x: (now.x + other.x) / 2, y: (now.y + other.y) / 2 };
        panBy(which, m1.x - m0.x, m1.y - m0.y);
        if (d0 > 0) zoomAt(which, d1 / d0, m1.x, m1.y);
      }
      pts.set(e.pointerId, now);
      scheduleRender(which);
    });
    const end = (e) => pts.delete(e.pointerId);
    c.addEventListener('pointerup', end);
    c.addEventListener('pointercancel', end);
    c.addEventListener('lostpointercapture', end);

    // Escritorio: rueda = zoom en el cursor. Doble clic/tap = volver al encuadre inicial.
    c.addEventListener('wheel', (e) => {
      if (!state[which]) return;
      e.preventDefault();
      const p = local(e);
      zoomAt(which, Math.exp(-e.deltaY * 0.002), p.x, p.y);
      scheduleRender(which);
    }, { passive: false });
    c.addEventListener('dblclick', () => resetCrop(which));
    // Safari: que el pellizco no haga zoom de página (touch-action:none ya lo cubre en iOS 13+; esto es cinturón y tiradores).
    c.addEventListener('gesturestart', (e) => e.preventDefault());
  }

  // ---------- PDF417 ----------
  /**
   * Dos formatos en circulación, con campos separados por "@". Se distinguen por la cantidad de campos,
   * no por la cara del documento: según la generación el código está en el frente o en el dorso, así que
   * la app escanea las dos fotos (ver scanSide).
   *
   *  - Nuevo (DNI tarjeta 2012+), 9 campos:
   *      tramite@apellido@nombres@sexo@dni@ejemplar@nacimiento@emision@cuil
   *    No trae fecha de vencimiento.
   *  - Viejo (DNI tarjeta 2009-2012), 16-17 campos, arranca con "@":
   *      @dni@ejemplar@?@apellido@nombres@nacionalidad@nacimiento@sexo@emision@?@?@vencimiento@...
   */
  const isDate = (s) => /^\d{2}\/\d{2}\/\d{4}$/.test(String(s || '').trim());
  /**
   * El formato nuevo cierra con 3 dígitos: los 2 del prefijo del CUIL y el dígito verificador.
   * Reconstruimos el CUIL completo y lo validamos con el módulo 11; si no cierra, no lo mostramos.
   */
  const CUIL_WEIGHTS = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2];
  /** Dígito verificador módulo 11. Devuelve `null` cuando el resto es 1: ahí el prefijo pasa a 23. */
  function cuilCheckDigit(pre, n) {
    const sum = (pre + n).split('').reduce((a, d, i) => a + Number(d) * CUIL_WEIGHTS[i], 0);
    const r = sum % 11;
    return r === 0 ? 0 : (r === 1 ? null : 11 - r);
  }

  function cuilFrom(tail, dni) {
    const t = String(tail || '').trim(), n = String(dni || '').padStart(8, '0');
    if (!/^\d{3}$/.test(t) || !/^\d{8}$/.test(n)) return '';
    const pre = t.slice(0, 2), dv = Number(t[2]);
    if (!['20', '23', '24', '27', '30', '33', '34'].includes(pre)) return '';
    const d = cuilCheckDigit(pre, n);
    if (d !== null && d !== dv) return ''; // con resto 1 hay casos especiales: aceptamos lo que diga el código
    return `${pre}-${n}-${dv}`;
  }
  const onlyLetter = (s) => (/^[A-Za-z]$/.test(String(s || '').trim()) ? String(s).trim().toUpperCase() : '');
  /**
   * El sexo no siempre viene como letra. El código del DNI Digital de Mi Argentina lo trae como número
   * (un usuario con "Sexo M" en su documento tenía un 1 en ese campo, 2026-09-12), que es el ISO 5218:
   * 1 = masculino, 2 = femenino. El 0 y el 9 del estándar son "desconocido" y "no aplica": los dejamos vacíos
   * para que se elija a mano.
   */
  const SEXO_TOKENS = { M: 'M', F: 'F', X: 'X', 1: 'M', 2: 'F' };
  const parseSexo = (v) => SEXO_TOKENS[String(v ?? '').trim().toUpperCase()] || '';

  const onlyDigits = (s) => String(s || '').replace(/\D/g, '');

  /**
   * El DNI electrónico 2026 cierra su código con un JWT firmado (RS256) por el emisor. Es la parte que
   * hace verificable al documento, así que **no entra en el pase**: esto es una copia de referencia, no
   * un facsímil, y un pase que un lector oficial pudiera dar por bueno sería justamente lo contrario.
   */
  const ES_JWT = /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\./;

  /** DD/MM/AA → DD/MM/AAAA: el código nuevo abrevia el año. Nadie nace ni tramita en el futuro. */
  function expandirAnio(v) {
    const m = /^(\d{2})\/(\d{2})\/(\d{2})$/.exec(String(v || '').trim());
    if (!m) return String(v || '').trim();
    const yy = Number(m[3]), actual = new Date().getFullYear();
    return `${m[1]}/${m[2]}/${2000 + yy <= actual ? 2000 + yy : 1900 + yy}`;
  }

  function parseDni(raw) {
    const t = String(raw || '').trim();
    if (!t.includes('@')) return null;
    const p = t.split('@').map((s) => s.trim());
    // Tres formatos. El viejo tiene muchos más campos; entre los dos de 8-9 decide la forma, no la cantidad:
    // el del DNI electrónico no trae sexo, abrevia los años y termina en un JWT.
    // 7 campos cuando ya se le quitó la firma (es lo que guardamos y lo que puede volver a pegarse a mano).
    const electronico = p.length >= 7 && (ES_JWT.test(p[7] || '') || (/^\d{7,9}$/.test(p[3] || '') && onlyLetter(p[4])));
    const f = p.length >= 14
      ? { dni: onlyDigits(p[1]), ejemplar: onlyLetter(p[2]), apellido: p[4], nombres: p[5], nacionalidad: p[6] || '', nacimiento: p[7], sexo: parseSexo(p[8]), emision: p[9], vencimiento: isDate(p[12]) ? p[12] : '', tramite: '', cuil: '' }
      : electronico
        ? { tramite: onlyDigits(p[0]), apellido: p[1], nombres: p[2], dni: onlyDigits(p[3]), ejemplar: onlyLetter(p[4]), nacimiento: expandirAnio(p[5]), emision: expandirAnio(p[6]), sexo: '', nacionalidad: '', cuil: '', vencimiento: '' }
        : p.length >= 8
          ? { tramite: onlyDigits(p[0]), apellido: p[1], nombres: p[2], sexo: parseSexo(p[3]), dni: onlyDigits(p[4]), ejemplar: onlyLetter(p[5]), nacimiento: p[6], emision: p[7], vencimiento: '', nacionalidad: '', cuil: cuilFrom(p[8], onlyDigits(p[4])) }
          : null;
    if (!f || !f.dni || !f.apellido || !f.nombres) return null;
    if (!isDate(f.nacimiento)) f.nacimiento = '';
    if (!isDate(f.emision)) f.emision = '';
    // Con dos dígitos de año, un nacimiento posterior a la emisión sólo puede ser del siglo anterior.
    if (electronico && f.nacimiento && f.emision && Number(f.nacimiento.slice(6)) > Number(f.emision.slice(6))) {
      f.nacimiento = f.nacimiento.slice(0, 6) + (Number(f.nacimiento.slice(6)) - 100);
    }
    // Sin la firma: lo que viaja al pase son los datos, no la parte que haría verificable a la copia.
    return { ...f, raw: electronico ? p.slice(0, 7).join('@') : t };
  }

  /** Las dos simbologías que puede traer un DNI: PDF417 hasta 2026, QR en el DNI electrónico nuevo. */
  const NATIVE_FORMATS = ['pdf417', 'qr_code'];

  async function decodeWithNative(canvas) {
    if (!('BarcodeDetector' in window)) return null;
    try {
      const supported = await window.BarcodeDetector.getSupportedFormats?.();
      const formats = supported ? NATIVE_FORMATS.filter((f) => supported.includes(f)) : NATIVE_FORMATS;
      if (!formats.length) return null;
      const det = new window.BarcodeDetector({ formats });
      const hit = (await det.detect(canvas))?.[0];
      return hit?.rawValue ? { text: hit.rawValue, format: hit.format === 'qr_code' ? 'qr' : 'pdf417' } : null;
    } catch { return null; }
  }

  /**
   * Decodifica leyendo el canvas directamente. La otra vía de la librería, decodeFromImageUrl, serializa un PNG
   * y lo vuelve a decodificar en cada intento, y son 16 intentos por foto (4 escalas × 4 rotaciones).
   * `reader.decode(canvas)` no sirve: arma su propio canvas de captura con tamaño 0 y tira IndexSizeError.
   */
  function decodeWithZXing(canvas, soloQR) {
    const Z = window.ZXing;
    if (!Z?.HTMLCanvasElementLuminanceSource || !Z?.MultiFormatReader) return null;
    try {
      const source = new Z.HTMLCanvasElementLuminanceSource(canvas);
      const bitmap = new Z.BinaryBitmap(new Z.HybridBinarizer(source));
      // Un solo barrido para las dos simbologías: la binarización es lo caro y así se hace una sola vez.
      // Pero en imágenes grandes el lector de PDF417 recorre todas las filas y tarda segundos, así que
      // donde sólo puede haber un QR (resolución nativa, rescate) se pide únicamente QR.
      const formatos = soloQR ? [Z.BarcodeFormat.QR_CODE] : [Z.BarcodeFormat.PDF_417, Z.BarcodeFormat.QR_CODE];
      const hints = new Map([[Z.DecodeHintType.POSSIBLE_FORMATS, formatos]]);
      const res = new Z.MultiFormatReader().decode(bitmap, hints);
      const text = res?.getText?.();
      return text ? { text, format: res.getBarcodeFormat() === Z.BarcodeFormat.QR_CODE ? 'qr' : 'pdf417' } : null;
    } catch { return null; }
  }

  /**
   * Devuelve el control al navegador entre intento e intento. Decodificar es trabajo sincrónico y largo:
   * sin esta pausa la página queda congelada mientras se busca el código y ni siquiera gira el indicador.
   */
  const respirar = (() => {
    // MessageChannel y no setTimeout: los timers de una pestaña en segundo plano se frenan a un segundo,
    // y con una docena de pausas la búsqueda pasaba de medio segundo a más de cinco (medido 2026-09-14).
    const canal = new MessageChannel();
    const cola = [];
    canal.port1.onmessage = () => { const seguir = cola.shift(); if (seguir) seguir(); };
    return () => new Promise((seguir) => { cola.push(seguir); canal.port2.postMessage(0); });
  })();

  /** Dibuja la foto (o un recorte) en un canvas propio. willReadFrequently: el decodificador lee todos los
   *  píxeles y sin esa bandera cada lectura vuelve de la GPU, lo que multiplica el tiempo del barrido. */
  function lienzo(img, { sx = 0, sy = 0, sw = img.naturalWidth || img.width, sh = img.naturalHeight || img.height, escala = 1, ancho = 0, rot = 0 }) {
    const e = ancho ? ancho / sw : escala;
    const w = Math.round(sw * e), h = Math.round(sh * e);
    const swap = rot === 90 || rot === 270;
    const c = document.createElement('canvas');
    c.width = swap ? h : w; c.height = swap ? w : h;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingQuality = 'high';
    ctx.translate(c.width / 2, c.height / 2);
    ctx.rotate((rot * Math.PI) / 180);
    ctx.drawImage(img, sx, sy, sw, sh, -w / 2, -h / 2, w, h);
    return c;
  }

  /**
   * Zonas con más textura fina de la foto, de mayor a menor. Sirve para encontrar el QR sin decodificar:
   * un símbolo denso concentra muchísimo más borde por área que el texto o el guilloché del documento.
   * Trabaja sobre una miniatura de 320 px, así que cuesta un par de milisegundos.
   */
  function zonasDensas(img, cuantas) {
    const w = 320, h = Math.max(1, Math.round((320 * img.naturalHeight) / img.naturalWidth));
    const ctx = lienzo(img, { escala: w / img.naturalWidth }).getContext('2d', { willReadFrequently: true });
    const p = ctx.getImageData(0, 0, w, h).data;
    const gris = new Float32Array(w * h);
    for (let i = 0, j = 0; i < p.length; i += 4, j++) gris[j] = 0.299 * p[i] + 0.587 * p[i + 1] + 0.114 * p[i + 2];
    const celda = 8, gw = Math.floor(w / celda), gh = Math.floor(h / celda);
    const acc = new Float32Array(gw * gh);
    for (let y = 1; y < gh * celda - 1; y++) {
      for (let x = 1; x < gw * celda - 1; x++) {
        const i = y * w + x;
        acc[Math.floor(y / celda) * gw + Math.floor(x / celda)] += Math.abs(gris[i] - gris[i + 1]) + Math.abs(gris[i] - gris[i + w]);
      }
    }
    const lado = Math.max(3, Math.round(gw * 0.22));
    const cand = [];
    for (let gy = 0; gy + lado <= gh; gy++) {
      for (let gx = 0; gx + lado <= gw; gx++) {
        let suma = 0;
        for (let j = 0; j < lado; j++) for (let i = 0; i < lado; i++) suma += acc[(gy + j) * gw + gx + i];
        cand.push({ gx, gy, suma });
      }
    }
    cand.sort((a, b) => b.suma - a.suma);
    const escala = img.naturalWidth / w, elegidas = [];
    for (const k of cand) {
      if (elegidas.some((o) => Math.abs(o.gx - k.gx) < lado * 0.7 && Math.abs(o.gy - k.gy) < lado * 0.7)) continue;
      elegidas.push(k);
      if (elegidas.length >= cuantas) break;
    }
    return elegidas.map((k) => ({
      cx: (k.gx + lado / 2) * celda * escala,
      cy: (k.gy + lado / 2) * celda * escala,
      lado: lado * celda * escala,
    }));
  }

  /**
   * Rescate para el QR del DNI electrónico 2026: muy denso (~85 módulos) e impreso sobre guilloché de color.
   * ZXing no lo encuentra en la foto entera, pero sí en un recorte alrededor del símbolo dibujado a un
   * **tamaño absoluto** concreto. Lo que decide es cuántos píxeles tiene cada módulo al decodificar, no
   * cuánto se amplió el recorte: una versión anterior ampliaba ×2, lo que daba lienzos de 2700 px, tardaba
   * segundos y dependía de la suerte del remuestreo. Con esta lista, medida sobre diez fotos (una real y
   * nueve sintéticas con impresión sobre guilloché, brillo, giro, ruido y desenfoque), siete aciertan en el
   * primer intento, ninguna pasa del cuarto, y el barrido entero sin código cuesta 0,8 s.
   */
  const RESCATE = [[800, 1.35], [1000, 1.35], [600, 1.35], [400, 1.6], [1200, 1.35], [800, 1.15],
    [1000, 1.6], [600, 2], [1600, 1.35], [800, 2], [1200, 1.6], [400, 1.35], [1600, 1.6], [1000, 1.15],
    [1200, 2], [600, 1.15]];

  async function rescateQR(img, zonas, desde, hasta) {
    for (const z of zonas) {
      for (let k = desde; k < hasta; k++) {
        const [ancho, margen] = RESCATE[k];
        await respirar();
        const lado = z.lado * margen;
        const sx = Math.max(0, Math.min(img.naturalWidth - 1, z.cx - lado / 2));
        const sy = Math.max(0, Math.min(img.naturalHeight - 1, z.cy - lado / 2));
        const sw = Math.min(lado, img.naturalWidth - sx), sh = Math.min(lado, img.naturalHeight - sy);
        const c = lienzo(img, { sx, sy, sw, sh, ancho });
        const hit = decodeWithZXing(c, true) || (await decodeWithNative(c));
        if (hit) return hit;
      }
    }
    return null;
  }

  /** Reintenta a varias escalas y rotaciones — las fotos de celular rara vez salen perfectas. Usa la foto completa, no el recorte. */
  async function decodeCodigo(img) {
    const base = Math.max(img.naturalWidth, img.naturalHeight);
    // 1) Resolución nativa, sólo para el detector del navegador: es el único que lee el QR denso de la
    //    foto entera, y necesita todos los píxeles. Donde no existe (Safari) esto no cuesta nada.
    const nativa = await decodeWithNative(lienzo(img, {}));
    if (nativa) return nativa;
    // 2) Barrido clásico para el PDF417, que se lee mejor reducido. Sólo dos giros: el lector de ZXing
    //    resuelve solo el 180° (comprobado con el mismo código impreso derecho y al revés), así que alcanza
    //    con 0° y 90°. Y sin el paso de 2200 px, que ya cubre el intento a resolución nativa.
    // El paso a 1600 px sale de la foto; los dos siguientes salen de ese mismo lienzo, que es mucho
    // más chico: reescalar un original de 12 Mpx tres veces cuesta más que decodificar.
    const medio = lienzo(img, { escala: Math.min(1, 1600 / base) });
    for (const px of [1600, 1200, 900]) {
      const escala = Math.min(1, px / medio.width);
      for (const rot of [0, 90]) {
        await respirar();
        const c = lienzo(medio, { escala, rot });
        const hit = (await decodeWithNative(c)) || decodeWithZXing(c);
        if (hit) return hit;
      }
    }
    // 3) Y si no había PDF417, el rescate del QR. Va al final a propósito: el detector de QR se atasca
    //    entre las barras de un PDF417 (una foto con código de barras tardaba veinte segundos acá),
    //    y el barrido de arriba ya descartó esa posibilidad por poco más de cien milisegundos.
    return await rescateQR(img, zonasDensas(img, 2), 0, RESCATE.length);
  }

  // ---------- Fechas: separadores automáticos ----------
  // HTML no tiene máscaras, y <input type="date"> en iOS abre una rueda incómoda para una fecha de nacimiento
  // (además su valor es AAAA-MM-DD y el DNI usa DD/MM/AAAA). Se escriben solo números y las barras se ponen solas.
  const dateIds = ['nacimiento', 'emision', 'vencimiento'];

  const maskDate = (v) => {
    const d = String(v).replace(/\D/g, '').slice(0, 8);
    return [d.slice(0, 2), d.slice(2, 4), d.slice(4, 8)].filter(Boolean).join('/');
  };

  /** Fecha real: rechaza 31/02, el mes 13 y los años fuera de rango. Vacío es válido: todos los campos son opcionales. */
  function dateError(v) {
    const s = String(v).trim();
    if (!s) return '';
    const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(s);
    if (!m) return 'Completá DD/MM/AAAA';
    const dd = Number(m[1]), mm = Number(m[2]), yyyy = Number(m[3]);
    const d = new Date(Date.UTC(yyyy, mm - 1, dd));
    if (d.getUTCDate() !== dd || d.getUTCMonth() !== mm - 1 || d.getUTCFullYear() !== yyyy) return 'Esa fecha no existe';
    if (yyyy < 1900 || yyyy > 2100) return 'Revisá el año';
    return '';
  }

  /** Mensaje debajo de un campo. `kind`: 'err' (rojo) o 'note' (gris). */
  function setFieldMsg(el, msg, kind = 'err') {
    el.setAttribute('aria-invalid', msg && kind === 'err' ? 'true' : 'false');
    let node = el.parentElement.querySelector('.err, .note');
    if (!msg) { node?.remove(); return; }
    if (!node) { node = document.createElement('span'); el.parentElement.append(node); }
    node.className = kind;
    node.textContent = msg;
  }

  function wireDateField(el) {
    // Borrar encima de una barra tiene que llevarse también el dígito anterior.
    el.addEventListener('beforeinput', (e) => {
      if (e.inputType !== 'deleteContentBackward' || el.selectionStart !== el.selectionEnd) return;
      const i = el.selectionStart;
      if (i > 1 && el.value[i - 1] === '/') {
        e.preventDefault();
        el.setRangeText('', i - 2, i, 'end');
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
    });
    el.addEventListener('input', () => {
      const caret = el.selectionStart ?? el.value.length;
      const digitsBefore = el.value.slice(0, caret).replace(/\D/g, '').length;
      const formatted = maskDate(el.value);
      if (formatted !== el.value) {
        el.value = formatted;
        let pos = 0, seen = 0;
        while (pos < formatted.length && seen < digitsBefore) { if (/\d/.test(formatted[pos])) seen += 1; pos += 1; }
        try { el.setSelectionRange(pos, pos); } catch { /* algunos navegadores no dejan mover el cursor acá */ }
      }
      // Mientras escribe no lo retamos: el error aparece recién con la fecha completa o al salir del campo.
      setFieldMsg(el, el.value.length === 10 ? dateError(el.value) : '');
    });
    el.addEventListener('blur', () => setFieldMsg(el, dateError(el.value)));
  }

  // ---------- CUIL calculado ----------
  /**
   * El CUIL sale de una fórmula pública, no de un padrón: prefijo por sexo (20 varón / 27 mujer) + DNI +
   * dígito verificador módulo 11, y si el resto da 1 el prefijo pasa a 23. Comprobado el 2026-09-12 contra el
   * generador oficial de hjunin.ms.gba.gov.ar: 8 de 8 casos iguales, incluido el salto a 23.
   * Es un valor probable: ANSES puede haber asignado otro prefijo en casos raros (duplicados, extranjeros).
   */
  function cuilFromDniSexo(dni, sexo) {
    const n = onlyDigits(dni).padStart(8, '0');
    if (n.length !== 8) return '';
    let pre = { M: '20', F: '27' }[onlyLetter(sexo)];
    if (!pre) return '';
    let d = cuilCheckDigit(pre, n);
    if (d === null) { pre = '23'; d = cuilCheckDigit(pre, n); }
    return d === null ? '' : `${pre}-${n}-${d}`;
  }

  /**
   * Nacionalidad sin OCR. El código nuevo no la trae (el viejo sí, y en ese caso no tocamos nada).
   * La numeración manda: la serie de 9x millones es la de extranjeros y naturalizados
   * (Wikipedia, "Argentine Foreigner's Identity card": «Number started with 9, instead of 8 and before as
   * nationals»; la prensa local ubica ahí los 92 millones), y los recién nacidos argentinos van por 70 millones.
   * Con un número por debajo de 90 millones sugerimos ARGENTINA; por encima no adivinamos el país y lo dejamos vacío.
   */
  const nacionalidadSugerida = (dni) => {
    const n = Number(onlyDigits(dni));
    return n && n < 90000000 ? 'ARGENTINA' : '';
  };

  function maybeFillNacionalidad() {
    const el = $('f_nacionalidad');
    if (state.nacTouched || el.value.trim()) return;
    const v = nacionalidadSugerida(state.fields.dni);
    if (!v) { setFieldMsg(el, ''); return; } // sin sugerencia no dejamos la nota colgada
    el.value = v;
    state.fields.nacionalidad = v;
    setFieldMsg(el, 'Sugerida por el número de DNI', 'note');
  }

  /**
   * Vencimiento cuando el código no lo trae (formato nuevo). Un DNI de mayores de 14 vale 15 años desde la
   * emisión (argentina.gob.ar y prensa local; el documento del autor lo confirma: vence a los 15 años de la emisión).
   *
   * Pero eso no vale para todos: la residencia temporaria se otorga por hasta 3 años y el DNI vence con ella.
   * Por eso solo calculamos cuando hay motivo para creer que es un DNI de argentino: número por debajo de la
   * serie 9x millones (que es la de extranjeros y naturalizados) y, si el código trajo nacionalidad, que diga
   * ARGENTINA. En cualquier otro caso se deja vacío: es mejor un campo en blanco que una fecha inventada.
   */
  function vencimientoSugerido(emision, nacimiento, dni, nacionalidad) {
    const n8 = Number(onlyDigits(dni));
    if (!n8 || n8 >= 90000000) return '';
    const nac = String(nacionalidad || '').trim().toUpperCase();
    if (nac && nac !== 'ARGENTINA') return '';
    const parse = (v) => { const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(String(v || '').trim()); return m ? { d: +m[1], mo: +m[2], y: +m[3] } : null; };
    const e = parse(emision), b = parse(nacimiento);
    if (!e || !b) return '';
    const edad = e.y - b.y - (e.mo < b.mo || (e.mo === b.mo && e.d < b.d) ? 1 : 0);
    if (edad < 14) return ''; // menores: la renovación va por edad (5-8 y 14 años)
    const y = e.y + 15;
    const existe = new Date(Date.UTC(y, e.mo - 1, e.d)).getUTCDate() === e.d; // 29/02 + 15 puede no existir
    return existe ? `${String(e.d).padStart(2, '0')}/${String(e.mo).padStart(2, '0')}/${y}` : '';
  }

  function maybeFillVencimiento() {
    const el = $('f_vencimiento');
    if (state.vencTouched || el.value.trim()) return;
    const v = vencimientoSugerido(state.fields.emision, state.fields.nacimiento, state.fields.dni, state.fields.nacionalidad);
    if (!v) { setFieldMsg(el, ''); return; }
    el.value = v;
    state.fields.vencimiento = v;
    setFieldMsg(el, 'Calculado: 15 años desde la emisión', 'note');
  }

  function maybeFillCuil() {
    const el = $('f_cuil');
    if (state.cuilTouched || el.value.trim()) return;
    const c = cuilFromDniSexo(state.fields.dni, state.fields.sexo);
    if (!c) { setFieldMsg(el, ''); return; }
    el.value = c;
    state.fields.cuil = c;
    state.cuilAuto = true;
    setFieldMsg(el, 'Calculado con el DNI y el sexo', 'note');
  }

  // ---------- UI ----------
  const fieldIds = ['apellido', 'nombres', 'dni', 'sexo', 'nacimiento', 'ejemplar', 'tramite', 'emision', 'vencimiento', 'nacionalidad', 'cuil', 'raw'];

  function setStatus(el, text, kind) {
    el.hidden = !text;
    el.textContent = text || '';
    el.className = 'status' + (kind ? ' ' + kind : '');
  }

  function fillForm(f) {
    for (const k of fieldIds) if (f[k] != null) $('f_' + k).value = f[k];
    readForm();
  }

  function readForm() {
    for (const k of fieldIds) state.fields[k] = $('f_' + k).value.trim();
    state.fields.codeFormat = state.codeFormat; // no es un input: lo dice el lector, no el usuario
    maybeFillCuil();
    maybeFillNacionalidad();
    maybeFillVencimiento();
    renderPreviewFields();
    updateCta();
  }

  /**
   * La vista previa se dibuja desde el mismo pass.json que después firma el servidor: los campos, las etiquetas,
   * los colores y el dorso salen de ahí. Así no se puede despegar de lo que muestra Wallet.
   * El QR es el de verdad (lo arma ZXing con el mismo mensaje); el PDF417 es un parecido, porque esa build de
   * ZXing no trae codificador de PDF417 y Wallet lo genera él mismo.
   */
  function renderPreviewFields() {
    const pass = buildPassJson({ passTypeId: '', teamId: '', orgName: '' }, state.fields, 'preview');
    const sc = pass.storeCard;
    $('pass').style.setProperty('--pass-bg', pass.backgroundColor);
    $('pass').style.setProperty('--pass-ink', pass.foregroundColor);
    $('pass').style.setProperty('--pass-label', pass.labelColor);
    $('pass').style.setProperty('--pass-accent', COLORS.accent);
    $('pv_logoText').textContent = pass.logoText;

    fillFieldRow($('pv_header'), sc.headerFields, 'hfield');
    fillFieldRow($('pv_fields'), frontRowFields(pass), 'fld');

    $('pv_back').innerHTML = '';
    for (const b of sc.backFields) {
      const row = document.createElement('div');
      row.className = 'bf';
      const lab = document.createElement('div'); lab.className = 'l'; lab.textContent = b.label;
      const val = document.createElement('div'); val.className = 'v';
      // Wallet muestra los enlaces del dorso; en la vista previa los mostramos igual, pero armados a mano.
      const link = /<a href="([^"]+)">([^<]+)<\/a>/.exec(b.attributedValue || '');
      if (link) { const a = document.createElement('a'); a.href = link[1]; a.rel = 'noopener'; a.textContent = link[2]; val.append(a); }
      else { val.textContent = b.value; }
      row.append(lab, val);
      $('pv_back').append(row);
    }

    const code = pass.barcodes[0];
    $('pv_altText').textContent = code.altText || '';
    drawPreviewCode(code);
    fitValues();
  }

  /**
   * Wallet achica un valor que no entra en su columna y recién después lo corta con puntos suspensivos.
   * El CSS no puede medir texto, así que el factor lo busca el script: 1, 0.9… hasta 0.6, que es lo que
   * midió la captura real (un apellido doble quedó a ~6,6 pt contra los 11 pt de una fecha).
   */
  function fitValues() {
    for (const v of document.querySelectorAll('#pv_fields .v')) {
      for (const k of [1, 0.9, 0.8, 0.7, 0.6]) {
        v.style.setProperty('--k', k);
        if (v.scrollWidth <= v.clientWidth) break;
      }
    }
  }

  /** Matriz del QR real: los mismos módulos que va a dibujar cualquier lector de la norma, sin margen. */
  function qrMatrix(text) {
    const Z = window.ZXing;
    if (!Z?.MultiFormatWriter) return null;
    try {
      const m = new Z.MultiFormatWriter().encode(text, Z.BarcodeFormat.QR_CODE, 1, 1, new Map([[Z.EncodeHintType.MARGIN, 0]]));
      return { w: m.getWidth(), h: m.getHeight(), on: (x, y) => m.get(x, y) };
    } catch { return null; }
  }

  /**
   * Un PDF417 de utilería: los patrones de inicio y de fin son los de la norma y cada palabra tiene sus
   * 17 módulos en 4 barras y 4 espacios, pero el contenido sale de un generador sembrado con el mensaje.
   * No se puede leer; sirve para que la vista previa tenga la forma y la densidad del código real.
   */
  function pdf417Lookalike(text) {
    let seed = 2166136261;
    for (let i = 0; i < text.length; i++) seed = Math.imul(seed ^ text.charCodeAt(i), 16777619);
    const rnd = () => { seed = Math.imul(seed ^ (seed >>> 15), 2246822507) + 0x9e3779b9 | 0; return ((seed ^ (seed >>> 13)) >>> 0) / 4294967296; };
    const word = () => { // 8 anchos de 1 a 6 que suman 17
      const ws = Array(8).fill(1);
      for (let left = 9; left > 0;) { const i = Math.floor(rnd() * 8); if (ws[i] < 6) { ws[i]++; left--; } }
      return ws;
    };
    const COLS = 7, rows = Math.max(8, Math.min(24, Math.round(text.length / 6)));
    const START = [8, 1, 1, 1, 1, 1, 1, 3], STOP = [7, 1, 1, 3, 1, 1, 1, 2, 1];
    const grid = [];
    for (let r = 0; r < rows; r++) {
      const line = [];
      const widths = [START, ...Array.from({ length: COLS + 2 }, word), STOP];
      for (const ws of widths) ws.forEach((n, i) => { for (let k = 0; k < n; k++) line.push(i % 2 === 0); });
      grid.push(line);
    }
    return { w: grid[0].length, h: rows * 3, on: (x, y) => grid[Math.floor(y / 3)][x] }; // cada fila mide 3 módulos de alto
  }

  let drawnCode = '';
  function drawPreviewCode(code) {
    const isPdf = code.format === 'PKBarcodeFormatPDF417';
    const key = code.format + '|' + code.message + '|' + Boolean(window.ZXing);
    if (key === drawnCode) return;
    drawnCode = key;
    $('pv_bar').classList.toggle('pdf417', isPdf);
    const m = (isPdf ? null : qrMatrix(code.message)) || pdf417Lookalike(code.message);
    if (!isPdf && m.h !== m.w) $('pv_bar').classList.add('pdf417'); // sin ZXing no hay QR: queda el parecido
    const c = $('pv_code'), s = 4; // 4 px por módulo; el CSS lo lleva al tamaño de la placa sin suavizar
    c.width = m.w * s; c.height = m.h * s;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
    ctx.fillStyle = '#000';
    for (let y = 0; y < m.h; y++) for (let x = 0; x < m.w; x++) if (m.on(x, y)) ctx.fillRect(x * s, y * s, s, s);
  }

  function fillFieldRow(host, fields, cls) {
    host.innerHTML = '';
    for (const f of fields) {
      const el = document.createElement('div');
      el.className = cls;
      const lab = document.createElement('div'); lab.className = 'l'; lab.textContent = f.label;
      const val = document.createElement('div'); val.className = 'v'; val.textContent = f.value;
      el.append(lab, val);
      host.append(el);
    }
  }

  /** Enumeración en castellano: "apellido, nombres y DNI". */
  const listEs = (xs) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} y ${xs[xs.length - 1]}`);

  /** Qué dice el botón: mientras no se puede tocar, explica qué falta o qué está haciendo. */
  function ctaState() {
    const f = state.fields;
    if (state.building) return { text: 'Armando el pase…', busy: true };
    if (state.scanning) return { text: 'Leyendo el código…', busy: true };
    if (!state.front) return { text: 'Falta la foto del frente' };
    if (!state.frontOnly && !state.back) return { text: 'Falta la foto del dorso' };
    const missing = [['apellido', 'apellido'], ['nombres', 'nombres'], ['dni', 'DNI']]
      .filter(([k]) => !f[k]).map(([, label]) => label);
    if (missing.length) return { text: `Completá ${listEs(missing)}` };
    return { text: 'Agregar a Apple Wallet', ready: true };
  }

  function updateCta() {
    const st = ctaState();
    const btn = $('addBtn');
    btn.disabled = !st.ready;
    btn.classList.toggle('busy', Boolean(st.busy));
    $('addBtnText').textContent = st.text;
  }

  /**
   * El paso del dorso siempre está a la vista: es opcional. Lo único que el CSS no puede saber es que
   * el frente no traía código y entonces conviene sacarlo igual; eso es `.needs-back`, y solo cambia el texto.
   * Que el checkbox de la vista previa esté tildado lo resuelve la hoja de estilos con el propio checkbox.
   */
  function updateBackStep() {
    $('step-back').classList.toggle('needs-back', Boolean(state.front && !state.scanned));
  }

  /** Modo "solo el frente": el dorso no entra en la imagen del pase (pero sí se usa para leer el código). */
  function setFrontOnly(on) {
    state.frontOnly = on;
    renderPreviewStrip();
    updateCta();
  }

  // ---------- Cámara en vivo con marco guía ----------
  // El video se muestra "cover" a pantalla completa; el marco guía tiene la proporción de media mitad del strip.
  // Al disparar, se recorta del frame de video exactamente el área del marco → misma imagen que va al pase.
  const cam = { stream: null, which: null };

  async function openCamera(which) {
    if (!navigator.mediaDevices?.getUserMedia) { $(which + 'File').click(); return; }
    cam.which = which;
    try {
      cam.stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 4096 }, height: { ideal: 2160 } },
        audio: false,
      });
    } catch (e) {
      setStatus($(which + 'Status'), 'No se pudo abrir la cámara (' + (e?.name || e) + '). Elegí una foto de la galería.', 'warn');
      $(which + 'File').click();
      return;
    }
    const v = $('camVideo');
    v.srcObject = cam.stream;
    $('cam').hidden = false;
    document.body.classList.add('cam-open');
    try { await v.play(); } catch { /* autoplay ya lo hace */ }
  }

  function closeCamera() {
    cam.stream?.getTracks().forEach((t) => t.stop());
    cam.stream = null;
    $('camVideo').srcObject = null;
    $('cam').hidden = true;
    document.body.classList.remove('cam-open');
  }

  /** Recorta del frame de video el rectángulo del marco guía (en px del video) y lo manda al flujo normal de foto. */
  function shoot() {
    const v = $('camVideo');
    const vw = v.videoWidth, vh = v.videoHeight;
    if (!vw || !vh) return;
    const vr = v.getBoundingClientRect(), gr = $('camGuide').getBoundingClientRect();
    const s = Math.max(vr.width / vw, vr.height / vh); // px CSS por px de video (object-fit: cover)
    const offX = vr.left + (vr.width - vw * s) / 2, offY = vr.top + (vr.height - vh * s) / 2;
    const sx = clamp((gr.left - offX) / s, 0, vw), sy = clamp((gr.top - offY) / s, 0, vh);
    const sw = Math.min(gr.width / s, vw - sx), sh = Math.min(gr.height / s, vh - sy);
    const c = document.createElement('canvas');
    c.width = Math.round(sw); c.height = Math.round(sh);
    c.getContext('2d').drawImage(v, sx, sy, sw, sh, 0, 0, c.width, c.height);
    const which = cam.which;
    closeCamera();
    c.toBlob((b) => onPhoto(which, new File([b], which + '.jpg', { type: 'image/jpeg' })), 'image/jpeg', 0.95);
  }

  async function onPhoto(which, file) {
    if (!file) return;
    setStatus($(which + 'Status'), '', '');
    const img = await loadImage(file);
    if (state[which]) URL.revokeObjectURL(state[which].img.src);
    state[which] = { img, zoom: 1, cx: 0.5, cy: 0.5 };
    $(which + 'Canvas').hidden = false; // el CSS se entera solo: .capture:has(canvas:not([hidden]))
    $(which + 'Cta').textContent = 'Volver a sacar'; // el icono lo cambia el CSS al ver el canvas
    renderFrame(which);
    renderPreviewStrip();
    updateCta();
    await scanSide(which, img);
  }

  /**
   * Busca el PDF417 en la foto recién tomada, sea cual sea la cara: en los DNI 2012+ el código suele estar
   * en el frente y en los 2009-2012 en el dorso, así que probamos las dos y nos quedamos con la primera lectura.
   * Se decodifica la foto completa, no el recorte del marco.
   */
  async function scanSide(which, img) {
    const st = $(which + 'Status');
    if (state.scanned) { setStatus(st, '', ''); return; }
    setStatus(st, 'Buscando el código del DNI…', 'busy');
    state.scanning = true;
    updateCta();
    const hit = await decodeCodigo(img);
    state.scanning = false;
    const parsed = hit && parseDni(hit.text);
    if (parsed) {
      state.codeFormat = hit.format;
      state.scanned = true;
      fillForm(parsed);
      setStatus(st, 'Código leído. Revisá los datos abajo.', 'ok');
      const other = which === 'front' ? 'back' : 'front';
      setStatus($(other + 'Status'), '', '');
    } else if (hit) {
      // El DNI electrónico 2026 trae un QR en lugar del PDF417 y su contenido todavía no está documentado:
      // se guarda tal cual para que viaje en el pase y los datos se completan a mano.
      state.codeFormat = hit.format;
      $('f_raw').value = hit.text;
      readForm();
      setStatus(st, 'Se leyó el código, pero no tiene el formato conocido. Completá los datos a mano; el código queda guardado abajo.', 'warn');
    } else if (state.front && state.back) {
      setStatus(st, 'No se pudo leer el código en ninguna de las dos caras. Probá con más luz, el DNI bien plano, o completá los datos a mano.', 'warn');
    } else {
      setStatus(st, 'No se encontró el código en esta cara. Puede estar en la otra: seguí con la siguiente foto.', '');
    }
    updateBackStep();
    updateCta(); // sin esto el botón queda en "Leyendo el código…" cuando la lectura falla
  }

  // Al tocar "Agregar": armo strips + campos y hago un POST de nivel superior.
  // Safari abre la hoja "Agregar a Wallet" al recibir application/vnd.apple.pkpass.
  // ---------- Armar el pase en el teléfono ----------
  // El pase se arma acá: al servidor viajan los datos del formulario y el hash de cada imagen, la foto no.
  // No hay camino de respaldo: si esto falla, se muestra un error en vez de subir la imagen.
  const PASS_ASSETS = Object.fromEntries(Object.entries(PASS_ASSETS_B64).map(([k, v]) => [k, fromBase64(v)]));

  const canvasBytes = (canvas) => new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b.arrayBuffer().then((a) => new Uint8Array(a))) : reject(new Error('canvas vacío'))), 'image/png');
  });

  async function buildPassLocally() {
    const [s1, s2, s3] = await Promise.all([canvasBytes(composeStrip(1)), canvasBytes(composeStrip(2)), canvasBytes(composeStrip(3))]);
    const images = { 'strip.png': s1, 'strip@2x.png': s2, 'strip@3x.png': s3 };
    // Al servidor van los campos y el sha1 de cada imagen. La foto no: de ella solo viaja el hash.
    const strips = Object.fromEntries(await Promise.all(Object.entries(images).map(async ([n, b]) => [n, await sha1hex(b)])));
    // Desde acá los datos del formulario ya pueden haber llegado al servidor, aunque después algo falle.
    state.datosEnviados = true;
    const res = await fetch('api/sign', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: state.fields, strips }),
    });
    if (!res.ok) throw new Error(`firma: ${res.status} ${await res.text()}`);
    const out = await res.json();
    // El pass.json lo arma el servidor (así nadie puede hacerle firmar un pase inventado): usamos sus bytes tal cual.
    const files = {
      ...PASS_ASSETS,
      ...images,
      'pass.json': utf8(out.passJson),
      'manifest.json': utf8(out.manifest),
      'signature': fromBase64(out.signature),
    };
    const manifest = JSON.parse(out.manifest);
    for (const [name, hash] of Object.entries(strips)) {
      if (manifest[name] !== hash) throw new Error('el manifest firmado no coincide con nuestras imágenes');
    }
    return { bytes: zipStore(files), serial: out.serial };
  }

  /**
   * Wallet se abre de forma confiable cuando la respuesta llega por red con el Content-Type correcto.
   * El service worker responde esa navegación con los bytes que armamos acá, sin salir del teléfono.
   */
  async function deliverToWallet(bytes, serial) {
    const sw = navigator.serviceWorker?.controller;
    if (!sw) throw new Error('sin service worker');
    const path = `${location.pathname.replace(/[^/]*$/, '')}pkpass/${serial}.pkpass`;
    await new Promise((resolve, reject) => {
      const ch = new MessageChannel();
      ch.port1.onmessage = (e) => (e.data?.ok ? resolve() : reject(new Error('el service worker no aceptó el pase')));
      setTimeout(() => reject(new Error('el service worker no respondió')), 3000);
      sw.postMessage({ type: 'pkpass', path, bytes }, [ch.port2]);
    });
    location.href = path;
  }

  async function submitPass() {
    readForm();
    setStatus($('buildStatus'), '', '');
    state.building = true;
    state.datosEnviados = false;
    updateCta();
    try {
      const { bytes, serial } = await buildPassLocally();
      await deliverToWallet(bytes, serial);
    } catch (e) {
      console.warn('[pase] armado local falló:', e?.message || e);
      state.building = false;
      updateCta();
      // La foto nunca sale del teléfono, así que un fallo acá no tiene camino de respaldo: solo reintentar.
      const msg = state.datosEnviados
        ? 'No se pudo armar el pase en el teléfono. Los datos del formulario ya habían viajado para pedir la firma y no se guardan. Probá de nuevo con «Agregar a Apple Wallet».'
        : 'No se pudo armar el pase en el teléfono. Probá de nuevo con «Agregar a Apple Wallet».';
      setStatus($('buildStatus'), msg, 'bad');
      return;
    }
    releaseAfterWallet();
  }

  // El POST de nivel superior no vuelve al JS: soltamos el botón cuando Wallet ya tuvo tiempo de abrirse.
  function releaseAfterWallet() {
    setTimeout(() => { state.building = false; updateCta(); }, 4000);
  }

  // ---------- Wiring ----------
  for (const which of ['front', 'back']) {
    $(which + 'File').addEventListener('change', (e) => onPhoto(which, e.target.files[0]));
    $(which + 'Cta').addEventListener('click', () => openCamera(which));
    // Sin foto, tocar el marco vacío también abre la cámara. Con foto, el marco es para encuadrar.
    $(which + 'Capture').addEventListener('click', (e) => {
      if (!state[which] && !e.target.closest('button, label')) openCamera(which);
    });
    wireGestures(which);
  }
  $('frontOnly').addEventListener('change', (e) => setFrontOnly(e.target.checked));
  // La tarjeta cambia de ancho con la pantalla y con ella el lugar de cada valor: se vuelve a ajustar.
  new ResizeObserver(fitValues).observe($('pass'));
  // Dar vuelta el pase: la tarjeta gira hasta quedar de canto, ahí se cambia la cara, y termina el giro del otro lado.
  // Las dos caras miden lo mismo: es una sola tarjeta que gira.
  let flipping = false;
  async function flipPass() {
    if (flipping) return;
    flipping = true;
    const card = $('pass');
    const showBack = $('passBack').hidden;
    const dir = showBack ? 1 : -1; // al volver gira para el otro lado, como una tarjeta de verdad
    const turn = (from, to, easing) => card.animate(
      [{ transform: `perspective(900px) rotateY(${from}deg)` }, { transform: `perspective(900px) rotateY(${to}deg)` }],
      { duration: 170, easing }).finished;
    const animate = !matchMedia('(prefers-reduced-motion: reduce)').matches && card.animate;
    try {
      if (animate) await turn(0, 90 * dir, 'ease-in');
      $('passBack').hidden = !showBack;
      $('passFront').hidden = showBack;
      $('flipBtn').setAttribute('aria-pressed', String(showBack));
      $('flipBtn').textContent = showBack ? 'Tocá la tarjeta para ver el frente' : 'Tocá la tarjeta para ver el dorso';
      if (animate) await turn(-90 * dir, 0, 'ease-out');
    } finally { flipping = false; }
  }
  $('flipBtn').addEventListener('click', flipPass);
  // Tocar la tarjeta la da vuelta, salvo sobre un enlace del dorso.
  $('pass').addEventListener('click', (e) => { if (!e.target.closest('a')) flipPass(); });
  // iOS ignora user-scalable en Safari, así que además frenamos el gesto de zoom de la página.
  // El pellizco dentro del marco de encuadre sigue funcionando: ese canvas maneja sus propios punteros.
  for (const type of ['gesturestart', 'gesturechange', 'gestureend']) {
    document.addEventListener(type, (e) => e.preventDefault(), { passive: false });
  }

  // ---------- Tirar para actualizar ----------
  // En modo pantalla de inicio no hay barra del navegador ni gesto nativo: sin esto no se puede recargar
  // la página (ni soltar los datos de la sesión anterior, ni tomar una versión nueva de la app).
  (() => {
    const bar = $('ptr'), txt = $('ptrTxt');
    const MAX = 90, TRIGGER = 64;
    let startY = null, pull = 0;

    const move = (y) => {
      pull = Math.min(MAX, y);
      bar.style.transform = `translateY(${pull}px)`;
      bar.classList.toggle('ready', pull >= TRIGGER);
      txt.textContent = pull >= TRIGGER ? 'Soltá para actualizar' : 'Tirá para actualizar';
    };
    const reset = () => { bar.style.transition = 'transform .2s'; bar.style.transform = ''; bar.classList.remove('ready'); setTimeout(() => { bar.style.transition = ''; }, 220); };

    document.addEventListener('touchstart', (e) => {
      // Solo desde arriba de todo, con un dedo, y nunca sobre el encuadre o la cámara.
      if (e.touches.length !== 1 || window.scrollY > 0 || document.body.classList.contains('cam-open')) { startY = null; return; }
      if (e.target.closest('.capture, .cam')) { startY = null; return; }
      startY = e.touches[0].clientY; pull = 0;
    }, { passive: true });

    document.addEventListener('touchmove', (e) => {
      if (startY === null) return;
      const dy = e.touches[0].clientY - startY;
      if (dy <= 0 || window.scrollY > 0) { if (pull) { reset(); } startY = null; return; }
      move(dy * 0.5); // resistencia, como el gesto nativo
    }, { passive: true });

    document.addEventListener('touchend', () => {
      if (startY === null) return;
      const go = pull >= TRIGGER;
      startY = null;
      if (!go) { reset(); return; }
      bar.classList.add('spin');
      txt.textContent = 'Actualizando…';
      location.reload();
    });
  })();

  $('camShot').addEventListener('click', shoot);
  $('camCancel').addEventListener('click', closeCamera);
  $('camPick').addEventListener('click', () => { const w = cam.which; closeCamera(); $(w + 'File').click(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('cam').hidden) closeCamera(); });
  window.addEventListener('resize', () => { for (const w of ['front', 'back']) if (state[w]) scheduleRender(w); });
  for (const id of dateIds) wireDateField($('f_' + id));
  // El DNI es solo números; apellido, nombres y ejemplar van en mayúsculas como en el documento.
  $('f_dni').addEventListener('input', (e) => { const el = e.target; const c = el.selectionStart; const v = el.value.replace(/\D/g, ''); if (v !== el.value) { el.value = v; try { el.setSelectionRange(c - 1, c - 1); } catch { /* ignorar */ } } });
  for (const id of ['apellido', 'nombres', 'ejemplar']) {
    $('f_' + id).addEventListener('blur', (e) => { const v = e.target.value.trim().toUpperCase(); if (v !== e.target.value) { e.target.value = v; readForm(); } });
  }
  $('f_cuil').addEventListener('input', () => { state.cuilTouched = true; state.cuilAuto = false; setFieldMsg($('f_cuil'), ''); });
  $('f_nacionalidad').addEventListener('input', () => { state.nacTouched = true; setFieldMsg($('f_nacionalidad'), ''); });
  $('f_vencimiento').addEventListener('input', () => { state.vencTouched = true; });
  $('dataForm').addEventListener('input', readForm);
  $('f_raw').addEventListener('change', () => { const p = parseDni($('f_raw').value); if (p) { state.scanned = true; fillForm(p); } });
  $('addBtn').addEventListener('click', submitPass);

  setFrontOnly($('frontOnly').checked);
  renderPreviewStrip();
  renderPreviewFields();

  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
})();

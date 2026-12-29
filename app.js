// GASTOS CASA J COSTA · App del celular
//
// Cómo funciona, en simple:
//   1. Cada gasto se guarda primero en el celular (la "cola") y por eso nunca se pierde.
//   2. Después se sube a Google. Si no hay señal, espera y se reintenta solo.
//   3. Corregir y eliminar también pasan por la cola, así que funcionan sin señal.

'use strict';

// ───────────── 1. Lo que se recuerda en el celular ─────────────

const LADO_FOTO = 1600; // píxeles del lado largo
const CALIDAD_FOTO = 0.8;
const ESPERA_MAXIMA = 90000; // milisegundos antes de dar por perdida una subida

const memoria = {
  leer(clave) { try { return JSON.parse(localStorage.getItem(clave)); } catch (e) { return null; } },
  guardar(clave, valor) { localStorage.setItem(clave, JSON.stringify(valor)); },
};
let perfil = memoria.leer('perfil'); // { usuario, llave }
let datos = memoria.leer('datos'); // { categorias, eventos, ultimos }

function dispositivo() {
  let id = memoria.leer('dispositivo');
  if (!id) { id = crypto.randomUUID(); memoria.guardar('dispositivo', id); }
  return id;
}

// La cola vive en IndexedDB, que aguanta fotos y sobrevive al cierre de la app.
let base;
function abrirBase() {
  base = base || new Promise((listo, falla) => {
    const p = indexedDB.open('gastos', 1);
    p.onupgradeneeded = () => p.result.createObjectStore('cola', { keyPath: 'id' });
    p.onsuccess = () => listo(p.result);
    p.onerror = () => { base = null; falla(p.error); };
  });
  return base;
}
async function enCola(modo, tarea) {
  const db = await abrirBase();
  return new Promise((listo, falla) => {
    const t = db.transaction('cola', modo);
    let resultado;
    tarea(t.objectStore('cola'), (r) => { resultado = r; });
    t.oncomplete = () => listo(resultado);
    t.onerror = t.onabort = () => falla(t.error);
  });
}
const cola = {
  todos: () => enCola('readonly', (c, da) => { c.getAll().onsuccess = (e) => da(e.target.result.sort((a, b) => a.fecha.localeCompare(b.fecha))); }),
  leer: (id) => enCola('readonly', (c, da) => { c.get(id).onsuccess = (e) => da(e.target.result); }),
  poner: (item) => enCola('readwrite', (c) => { c.put(item); }),
  borrar: (id) => enCola('readwrite', (c) => { c.delete(id); }),
  /** Lee, cambia y guarda de una sola vez. Si el gasto ya no está, no hace nada. */
  cambiar: (id, cambio) => enCola('readwrite', (c, da) => {
    c.get(id).onsuccess = (e) => {
      const item = e.target.result;
      if (!item) return;
      cambio(item);
      c.put(item);
      da(item);
    };
  }),
};

// ───────────── 2. Conversación con Google (Apps Script) ─────────────

/** Devuelve la respuesta del servidor. Si no hay señal o falla la conexión, lanza un error. */
async function llamar(accion, extra) {
  const corte = new AbortController();
  const reloj = setTimeout(() => corte.abort(), ESPERA_MAXIMA);
  try {
    const r = await fetch(API, {
      method: 'POST',
      // text/plain: Apps Script no acepta el permiso previo que el navegador pide con JSON.
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ accion, dispositivo: dispositivo(), usuario: perfil && perfil.usuario, llave: perfil && perfil.llave, ...extra }),
      signal: corte.signal,
    });
    const respuesta = await r.json();
    if (respuesta.codigo === 'error_interno') throw new Error(respuesta.error);
    return respuesta;
  } finally {
    clearTimeout(reloj);
  }
}

/** Trae categorías, eventos y últimos gastos. Sin señal se siguen usando los que había. */
async function refrescar() {
  if (!perfil) return;
  try {
    const r = await llamar('datos');
    if (r.codigo === 'sin_permiso') return pedirPinDeNuevo();
    if (!r.ok) return;
    datos = { categorias: r.categorias, eventos: r.eventos, ultimos: r.ultimos };
    memoria.guardar('datos', datos);
    repintar();
  } catch (e) { /* sin señal: no importa */ }
}

function pedirPinDeNuevo() {
  perfil = null;
  localStorage.removeItem('perfil');
  pantallaPin('Hay que escribir el PIN de nuevo. Tus gastos pendientes siguen guardados.');
}

// ───────────── 3. Subir la cola ─────────────
//
// Cada elemento tiene un "tipo":
//   registrar -> gasto nuevo
//   corregir  -> cambio a un gasto que ya está en Google
//   eliminar  -> borrar un gasto que ya está (o puede estar) en Google

let subiendo = false;
let otraVuelta = false;
const duplicados = new Set(); // gastos recién subidos cuya foto ya existía

async function sincronizar() {
  if (!perfil) return;
  if (subiendo) { otraVuelta = true; return; }
  subiendo = true;
  repintar();
  const paraLeer = [];
  let huboCambios = false;
  try {
    do {
      otraVuelta = false;
      for (const { id } of (await cola.todos()).filter((i) => !i.error)) {
        while (perfil) {
          const item = await cola.leer(id);
          if (!item || item.error) break;
          const resultado = await subirUno(item);
          huboCambios = true;
          if (resultado === 'registrado' && item.foto) paraLeer.push(id);
          if (resultado !== 'repetir') break;
        }
        repintar();
      }
    } while (otraVuelta && perfil);
  } catch (e) {
    // Sin señal o Google ocupado: todo sigue en la cola y se reintenta después.
  } finally {
    subiendo = false;
    repintar();
  }
  if (huboCambios) await refrescar();
  leerBoletas(paraLeer);
}

async function subirUno(item) {
  const { id, version } = item;
  // Se anota antes de enviar: si se corta la señal, el gasto pudo alcanzar a llegar.
  if (!await cola.cambiar(id, (i) => { i.intentado = true; })) return 'listo'; // lo eliminaron recién

  let r;
  if (item.tipo === 'eliminar') {
    r = await llamar('eliminar', { id });
    if (r.ok) olvidarUltimo(id);
  } else {
    const gasto = { id, fecha: item.fecha, usuario: item.usuario, categoria: item.categoria, eventos: item.eventos, monto: item.monto, nota: item.nota, aunRevisado: item.aunRevisado };
    if (item.tipo === 'corregir') {
      r = await llamar('corregir', { gasto });
    } else {
      r = await llamar('registrar', { gasto: { ...gasto, foto: item.foto } });
      if (r.ok && r.duplicado) duplicados.add(id);
      // Había llegado en un intento anterior y después se corrigió en el celular.
      if (r.ok && r.yaExistia && item.corregido) r = await llamar('corregir', { gasto });
    }
  }

  if (r.codigo === 'sin_permiso') { pedirPinDeNuevo(); return 'detenido'; }
  if (!r.ok) {
    if (item.tipo === 'registrar') {
      await cola.cambiar(id, (i) => { i.error = r.error; }); // no se borra: hay que corregirlo o eliminarlo
    } else {
      await cola.borrar(id);
      mensaje = r.error;
    }
    return 'rechazado';
  }

  // Mientras subía, alguien pudo corregirlo o eliminarlo: en ese caso falta otra pasada.
  let cambio = false;
  await enCola('readwrite', (c) => {
    c.get(id).onsuccess = (e) => {
      const ahora = e.target.result;
      if (!ahora) return;
      if (ahora.version === version) { c.delete(id); return; }
      cambio = true;
      if (ahora.tipo === 'registrar') {
        Object.assign(ahora, { tipo: 'corregir', conFoto: !!ahora.foto, foto: '' });
        c.put(ahora);
      }
    };
  });
  if (cambio) return 'repetir';
  if (item.tipo === 'registrar') {
    agregarUltimo(item);
    if (item.foto) recordarFoto(id, item.foto);
  }
  return item.tipo === 'registrar' ? 'registrado' : 'listo';
}

/** Pide leer la boleta al tiro. Si la app se cierra, Google la lee igual a los pocos minutos. */
async function leerBoletas(ids) {
  for (const id of ids) {
    try { await llamar('leer', { id }); } catch (e) { return; }
    await refrescar();
  }
}

function olvidarUltimo(id) {
  if (!datos) return;
  datos.ultimos = datos.ultimos.filter((g) => g.id !== id);
  memoria.guardar('datos', datos);
}

/** Lo muestra en la lista mientras Google responde con la versión completa. */
function agregarUltimo(item) {
  olvidarUltimo(item.id);
  const { id, fecha, usuario, categoria, eventos, monto, nota } = item;
  datos.ultimos.unshift({ id, fecha, usuario, categoria, eventos, monto, nota, total: '', proveedor: '', conFoto: !!item.foto, leyendo: !!item.foto, duplicado: duplicados.has(id), revisado: false });
  memoria.guardar('datos', datos);
}

window.addEventListener('online', sincronizar);
document.addEventListener('visibilitychange', () => { if (!document.hidden) actualizarTodo(); });
setInterval(async () => { if (!document.hidden && (await cola.todos()).some((i) => !i.error)) sincronizar(); }, 30000);

async function actualizarTodo() {
  await sincronizar();
  await refrescar();
}

// ───────────── 4. Foto ─────────────

/** Achica la foto y la deja en JPEG, lista para subir (texto base64). */
async function comprimir(archivo) {
  const url = URL.createObjectURL(archivo);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const escala = Math.min(1, LADO_FOTO / Math.max(img.naturalWidth, img.naturalHeight));
    const lienzo = document.createElement('canvas');
    lienzo.width = Math.round(img.naturalWidth * escala);
    lienzo.height = Math.round(img.naturalHeight * escala);
    const pincel = lienzo.getContext('2d');
    pincel.fillStyle = '#fff';
    pincel.fillRect(0, 0, lienzo.width, lienzo.height);
    pincel.drawImage(img, 0, 0, lienzo.width, lienzo.height);
    const texto = lienzo.toDataURL('image/jpeg', CALIDAD_FOTO);
    if (!texto.startsWith('data:image/jpeg')) throw new Error('No se pudo convertir la foto.');
    return texto.split(',')[1];
  } finally {
    URL.revokeObjectURL(url);
  }
}

function botonFoto(texto, icono, clase, conCamara, alElegir) {
  const entrada = el('input', { type: 'file', accept: 'image/*', 'aria-label': texto });
  if (conCamara) entrada.setAttribute('capture', 'environment');
  const rotulo = el('span', {}, texto);
  entrada.addEventListener('click', () => { eligiendoFoto = true; });
  entrada.addEventListener('cancel', () => { eligiendoFoto = false; repintar(); });
  entrada.addEventListener('change', async () => {
    const archivo = entrada.files[0];
    if (!archivo) return;
    rotulo.textContent = 'Preparando la foto…';
    try {
      alElegir(await comprimir(archivo));
    } catch (e) {
      console.error(e);
      mensaje = 'No se pudo abrir esa foto. Prueba con otra.';
      pantallaInicio();
    } finally {
      eligiendoFoto = false;
      rotulo.textContent = texto;
      entrada.value = '';
    }
  });
  return el('div', { class: 'boton ' + clase }, icono && el('span', { class: 'icono', 'aria-hidden': 'true' }, icono), rotulo, entrada);
}

// ───────────── 5. Herramientas para dibujar pantallas ─────────────

/** Crea un elemento. El texto siempre se inserta como texto, nunca como HTML. */
function el(tipo, atributos, ...hijos) {
  const e = document.createElement(tipo);
  for (const [k, v] of Object.entries(atributos || {})) {
    if (k === 'onclick') e.addEventListener('click', v);
    else if (v !== false && v !== null && v !== undefined) e.setAttribute(k, v === true ? '' : v);
  }
  e.append(...hijos.flat().filter((h) => h !== null && h !== undefined && h !== false && h !== ''));
  return e;
}
const boton = (texto, clase, onclick) => el('button', { type: 'button', class: clase, onclick }, texto);

let mensaje = ''; // aviso de la pantalla de inicio; se borra al pasar a otra
let actualizarPantalla = null; // vuelve a dibujar la pantalla actual, si muestra datos que cambian
let alVolver = null;
let pantalla = ''; // nombre de la pantalla actual
let cambios = 0; // cuántas veces se ha cambiado de pantalla
let eligiendoFoto = false; // con la cámara abierta no se redibuja, para no perder la foto

function repintar() {
  if (actualizarPantalla && !eligiendoFoto) actualizarPantalla();
}
document.addEventListener('pointerdown', () => { eligiendoFoto = false; }, true);

/** Cambia de pantalla. "volver" es lo que hace el botón Volver (y el botón atrás de Android). */
function mostrar(contenido, { volver = null, actualizar = null, nombre = '' } = {}) {
  const esOtra = !nombre || nombre !== pantalla;
  if (esOtra) {
    cambios++;
    if (pantalla === 'inicio') mensaje = '';
  }
  pantalla = nombre;
  actualizarPantalla = actualizar;
  alVolver = volver;
  if (volver && !(history.state && history.state.dentro)) history.pushState({ dentro: true }, '');
  const app = document.getElementById('app');
  app.replaceChildren(...[volver && boton('← Volver', 'volver', () => history.back()), ...contenido].filter(Boolean));
  if (esOtra) {
    window.scrollTo(0, 0);
    app.focus({ preventScroll: true });
  }
}
window.addEventListener('popstate', () => { if (alVolver) alVolver(); });

const conPuntos = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
const enPesos = (n) => '$' + conPuntos(n);
const soloNumero = (t) => { const n = t.replace(/\D/g, '').replace(/^0+/, ''); return n ? Number(n) : ''; };
const categoriaDe = (id) => datos.categorias.find((c) => c.id === id) || { nombre: id, icono: '📦' };
function fechaCorta(texto, conHora) {
  const opciones = { timeZone: 'America/Santiago', day: 'numeric', month: 'long', ...(conHora ? { hour: '2-digit', minute: '2-digit', hour12: false } : {}) };
  return new Intl.DateTimeFormat('es-CL', opciones).format(new Date(texto.length === 10 ? texto + 'T12:00:00Z' : texto));
}
const nombreEvento = (id) => { const e = datos.eventos.find((x) => x.id === id); return e ? e.nombre : id.replace(/^\d{4}-\d{2}-\d{2} /, ''); };

// ───────────── 6. Primera vez y cambio de usuario ─────────────

// En iPhone, la app instalada y Safari guardan sus datos por separado: conviene
// instalarla antes de escribir el PIN. Este aviso solo sale en el navegador del celular.
const instalada = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
let ofrecerInstalar = null; // Chrome avisa cuando se puede instalar
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  ofrecerInstalar = e;
  if (pantalla === 'pin') pantallaPin();
});

function avisoInstalar() {
  if (instalada) return null;
  if (ofrecerInstalar) {
    return el('div', { class: 'aviso' }, 'Primero instala la app en este celular.', boton('Instalar', 'principal', async () => {
      const oferta = ofrecerInstalar;
      ofrecerInstalar = null;
      await oferta.prompt();
      pantallaPin();
    }));
  }
  if (/iPhone|iPad/.test(navigator.userAgent)) {
    return el('div', { class: 'aviso' }, 'Primero instálala: toca Compartir (el cuadrado con la flecha hacia arriba) y luego “Agregar a inicio”. Después ábrela desde el ícono nuevo.');
  }
  return null;
}

/** Primero el PIN y después el nombre: la lista de personas solo la ve quien sabe el PIN. */
function pantallaPin(aviso) {
  const entrada = el('input', { type: 'password', class: 'pin', inputmode: 'numeric', maxlength: '6', autocomplete: 'off', 'aria-label': 'PIN de 6 números' });
  const error = el('p', { role: 'alert' });
  const avisar = (texto) => { error.textContent = texto; error.className = 'aviso error'; };
  const seguir = boton('Seguir', 'principal', async () => {
    const pin = entrada.value;
    if (!/^\d{6}$/.test(pin)) { avisar('El PIN tiene 6 números.'); return; }
    seguir.disabled = true;
    seguir.textContent = 'Revisando…';
    const antes = cambios;
    try {
      const r = await llamar('entrar', { usuario: '', pin });
      if (antes !== cambios) return;
      if (!r.ok) { entrada.value = ''; avisar(r.error); return; }
      pantallaPersona(pin, r.personas);
    } catch (e) {
      avisar('No hay conexión. Para escribir el PIN necesitas internet.');
    } finally {
      seguir.disabled = false;
      seguir.textContent = 'Seguir';
    }
  });
  entrada.addEventListener('keydown', (e) => { if (e.key === 'Enter') seguir.click(); });
  mostrar([
    el('h1', {}, perfil ? 'Cambiar usuario' : 'Hola'),
    aviso && el('p', { class: 'aviso' }, aviso),
    !perfil && avisoInstalar(),
    el('p', {}, 'Escribe el PIN de 6 números.' + (perfil ? '' : ' Se pide una sola vez.')),
    entrada, error, seguir,
  ], { volver: perfil ? pantallaInicio : null, nombre: 'pin' });
  entrada.focus();
}

function pantallaPersona(pin, personas) {
  const error = el('p', { role: 'alert' });
  const botones = personas.map((nombre) => boton(nombre, 'principal', async () => {
    botones.forEach((b) => { b.disabled = true; });
    const antes = cambios;
    let r;
    try { r = await llamar('entrar', { usuario: nombre, pin }); } catch (e) { r = { error: 'No hay conexión. Inténtalo de nuevo.' }; }
    if (antes !== cambios) return;
    if (!r.ok) {
      botones.forEach((b) => { b.disabled = false; });
      error.textContent = r.error;
      error.className = 'aviso error';
      return;
    }
    perfil = { usuario: r.usuario, llave: r.llave };
    memoria.guardar('perfil', perfil);
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); // pide que el celular no borre la cola
    pantallaInicio();
    actualizarTodo();
  }));
  mostrar([
    el('h1', {}, '¿Quién usa este celular?'),
    !personas.length && el('p', { class: 'aviso' }, 'No hay personas activas. Martín tiene que agregarlas en la hoja Personas de la planilla.'),
    ...botones, error,
  ], { volver: () => pantallaPin() });
}

// ───────────── 7. Inicio y últimos gastos ─────────────

async function pantallaInicio() {
  const antes = cambios;
  const pendientes = await cola.todos();
  if (antes !== cambios) return; // mientras tanto, la persona pasó a otra pantalla
  if (!perfil) return pantallaPin();
  if (!datos) {
    mostrar([el('h1', {}, 'Cargando…'), el('p', {}, 'Si demora, revisa tu conexión a internet.'), boton('Reintentar', '', refrescar)], { actualizar: pantallaInicio, nombre: 'cargando' });
    return;
  }
  const empezar = (foto) => pantallaCategoria({ foto });
  mostrar([
    el('div', { class: 'barra' }, el('strong', {}, 'Hola, ' + perfil.usuario), boton('Cambiar usuario', '', () => pantallaPin())),
    mensaje && el('p', { class: 'aviso', role: 'alert' }, mensaje),
    avisoPendientes(pendientes),
    el('h1', {}, '¿En qué gastaste?'),
    botonFoto('Foto de la boleta', '📷', 'principal enorme', true, empezar),
    el('p', { class: 'suave centro' }, 'Papel estirado, derecho y que llene la pantalla.'),
    botonFoto('Elegir una foto guardada', '🖼️', '', false, empezar),
    boton('✍️ Sin boleta', '', () => pantallaMonto({ foto: '' })),
    ...listaUltimos(pendientes),
  ], { actualizar: pantallaInicio, nombre: 'inicio' });
}

function avisoPendientes(pendientes) {
  const malos = pendientes.filter((i) => i.error).length;
  const n = pendientes.length - malos;
  return [
    malos > 0 && el('p', { class: 'aviso error' }, malos === 1 ? 'Hay 1 gasto que no se pudo subir. Revísalo más abajo.' : 'Hay ' + malos + ' gastos que no se pudieron subir. Revísalos más abajo.'),
    n > 0 && el('div', { class: 'aviso' },
      el('div', {}, '⏳ ' + (n === 1 ? '1 pendiente' : n + ' pendientes') + ' de subir'),
      el('div', { class: 'suave' }, subiendo ? 'Subiendo ahora…' : 'Se suben solos cuando hay señal y la app está abierta.'),
      !subiendo && boton('Subir ahora', '', sincronizar)),
  ].filter(Boolean).reduce((caja, e) => { caja.append(e); return caja; }, el('div', { 'aria-live': 'polite' }));
}

function listaUltimos(pendientes) {
  const enEspera = new Set(pendientes.map((i) => i.id));
  const lista = pendientes.filter((i) => i.tipo !== 'eliminar').reverse()
    .concat(datos.ultimos.filter((g) => !enEspera.has(g.id)));
  if (!lista.length) return [];
  return [el('h2', {}, 'Últimos gastos'), ...lista.map((g) => tarjeta(g))];
}

function tarjeta(g, detalle = false) {
  const c = categoriaDe(g.categoria);
  const monto = g.total || g.monto;
  const conFoto = g.conFoto || !!g.foto;
  let estado = '';
  if (g.error) estado = '⚠️ No se pudo subir: ' + g.error;
  else if (g.tipo) estado = '⏳ Pendiente de subir';
  else if (g.duplicado) estado = '⚠️ Puede estar repetido';
  else if (g.leyendo) estado = 'Leyendo la boleta…';
  // En la lista, tocar los datos abre el gasto. Dentro del detalle ya no hace falta.
  const datosGasto = [
    el('span', { class: 'linea' }, el('span', {}, c.icono + ' ' + c.nombre), el('span', {}, monto ? enPesos(monto) : conFoto && !detalle ? '📷' : '')),
    el('span', {}, g.eventos.map(nombreEvento).join(' + ')),
    el('span', { class: 'suave' }, fechaCorta(g.fecha, true) + (g.proveedor ? ' · ' + g.proveedor : '')),
    g.nota && el('span', { class: 'suave nota' }, '“' + g.nota + '”'),
    estado && el('span', { class: 'estado' }, estado),
    !detalle && el('span', { class: 'ver' }, (conFoto ? '📷 Ver la boleta' : 'Ver el gasto') + ' ›'),
  ];
  const volver = detalle ? () => pantallaDetalle(g) : pantallaInicio;
  return el('div', { class: 'gasto' },
    detalle ? el('div', { class: 'datos' }, datosGasto) : el('button', { type: 'button', class: 'datos', onclick: () => pantallaDetalle(g) }, datosGasto),
    detalle && conFoto && visorFoto(g),
    g.duplicado && !g.tipo && boton('Ver los dos y comparar', '', () => pantallaComparar(g)),
    g.revisado && !g.tipo
      ? [el('div', { class: 'suave' }, '✔ Revisado por Martín'), el('div', { class: 'acciones' }, boton('Hay un error', '', () => pantallaRevisado(g, volver)))]
      : el('div', { class: 'acciones' }, boton('Corregir', '', () => pantallaCorregir(g, volver)), boton('Eliminar', 'peligro', () => pantallaEliminar(g, volver))));
}

function pantallaDetalle(g) {
  mostrar([el('h1', {}, 'Tu gasto'), tarjeta(g, true)], { volver: pantallaInicio });
}

const fotosVistas = new Map(); // las últimas fotos bajadas, para no pedirlas dos veces
function recordarFoto(id, foto) {
  fotosVistas.set(id, foto);
  if (fotosVistas.size > 6) fotosVistas.delete(fotosVistas.keys().next().value);
}

/** Muestra la boleta de un gasto. Si ya subió, la trae de Google. Al tocarla se agranda. */
function visorFoto(g) {
  const caja = el('div', { class: 'visor' });
  const poner = (foto) => {
    const ayuda = el('p', { class: 'suave centro' }, 'Toca la foto para agrandarla.');
    const b = el('button', { type: 'button', 'aria-pressed': 'false', 'aria-label': 'Agrandar la boleta' }, el('img', { src: 'data:image/jpeg;base64,' + foto, alt: 'Foto de la boleta' }));
    const marco = el('div', { class: 'marco' }, b);
    b.addEventListener('click', (e) => {
      const antes = b.getBoundingClientRect();
      const x = e.detail ? (e.clientX - antes.left) / antes.width : 0.5;
      const y = e.detail ? (e.clientY - antes.top) / antes.height : 0;
      const grande = marco.classList.toggle('agrandada');
      b.setAttribute('aria-pressed', String(grande));
      ayuda.textContent = grande ? 'Muévela con el dedo. Tócala para achicarla.' : 'Toca la foto para agrandarla.';
      marco.scrollTo(b.offsetWidth * x - marco.clientWidth / 2, b.offsetHeight * y - marco.clientHeight / 2); // queda donde se tocó
    });
    caja.replaceChildren(marco, ayuda);
  };
  const traer = async () => {
    caja.replaceChildren(el('p', { class: 'suave', role: 'status' }, 'Buscando la foto…'));
    let aviso;
    try {
      const r = await llamar('comparar', { id: g.id }); // también sirve para pedir la foto de un solo gasto
      if (r.codigo === 'sin_permiso') { if (perfil) pedirPinDeNuevo(); return; }
      if (r.ok && r.este.foto) { recordarFoto(g.id, r.este.foto); poner(r.este.foto); return; }
      aviso = r.ok ? 'No se encontró la foto en Drive.' : r.error;
    } catch (e) {
      aviso = 'No se pudo traer la foto. Revisa la conexión.';
    }
    caja.replaceChildren(el('p', { class: 'aviso' }, aviso), boton('Reintentar', '', traer));
  };
  const foto = g.foto || fotosVistas.get(g.id);
  if (foto) poner(foto); else traer();
  return caja;
}

// ───────────── 8. Registrar: monto (sin boleta) → categoría → evento → guardar ─────────────

function campoMonto(valor, rotulo, detalle) {
  const entrada = el('input', { type: 'text', class: 'monto', inputmode: 'numeric', autocomplete: 'off', placeholder: '$' });
  const formato = () => { const n = soloNumero(entrada.value.slice(0, 16)); entrada.value = n === '' ? '' : enPesos(Math.min(n, 999999999)); };
  entrada.value = valor ? enPesos(valor) : '';
  entrada.addEventListener('input', formato);
  return { nodo: el('label', { class: 'campo' }, rotulo + ' ', detalle && el('span', {}, detalle), entrada), valor: () => soloNumero(entrada.value), entrada };
}

function campoNota(valor) {
  const entrada = el('textarea', { rows: '2', maxlength: '1000' });
  entrada.value = valor || '';
  return { nodo: el('label', { class: 'campo' }, 'Nota ', el('span', {}, '(si quieres)'), entrada), valor: () => entrada.value.trim() };
}

function pantallaMonto(g) {
  const monto = campoMonto(g.monto, '¿Cuánto pagaste?');
  const error = el('p', { role: 'alert' });
  mostrar([
    el('h1', {}, 'Gasto sin boleta'),
    monto.nodo, error,
    el('div', { class: 'fijo' }, boton('Seguir', 'principal', () => {
      if (!monto.valor()) { error.textContent = 'Escribe cuánto pagaste.'; error.className = 'aviso error'; return; }
      pantallaCategoria({ ...g, monto: monto.valor() });
    })),
  ], { volver: pantallaInicio });
  monto.entrada.focus();
}

function vistaFoto(g, alCambiar) {
  return el('div', { class: 'foto' },
    el('img', { src: 'data:image/jpeg;base64,' + g.foto, alt: 'Foto de la boleta' }),
    el('strong', {}, 'Foto lista ✔'),
    botonFoto('Sacar otra', '', '', true, alCambiar));
}

function grillaCategorias(elegida, alElegir) {
  return el('div', { class: 'categorias' }, datos.categorias.map((c) =>
    el('button', { type: 'button', 'aria-pressed': String(c.id === elegida), onclick: () => alElegir(c.id) },
      el('span', { class: 'icono', 'aria-hidden': 'true' }, c.icono), c.nombre)));
}

function pantallaCategoria(g) {
  mostrar([
    g.foto ? vistaFoto(g, (foto) => pantallaCategoria({ ...g, foto })) : el('p', {}, 'Sin boleta · ' + enPesos(g.monto)),
    el('h1', {}, '¿Qué compraste?'),
    grillaCategorias(g.categoria, (categoria) => pantallaEvento({ ...g, categoria })),
  ], { volver: g.foto ? pantallaInicio : () => pantallaMonto(g) });
}

/** Lista de eventos donde se puede marcar más de uno. */
function chipsEventos(elegidos) {
  const marcados = new Set(elegidos);
  // Un gasto antiguo puede tener un evento que ya no está activo: se muestra igual.
  const extra = [...marcados].filter((id) => !datos.eventos.some((e) => e.id === id)).map((id) => ({ id, nombre: nombreEvento(id), fecha: '' }));
  const nodo = el('div', { class: 'chips' }, extra.concat(datos.eventos).map((e) => {
    const marca = el('span', { class: 'marca', 'aria-hidden': 'true' }, marcados.has(e.id) ? '✓' : '');
    const b = el('button', { type: 'button', class: 'elegible', 'aria-pressed': String(marcados.has(e.id)) }, marca,
      el('span', {}, e.nombre, e.fecha && el('small', {}, fechaCorta(e.fecha))));
    b.addEventListener('click', () => {
      if (!marcados.delete(e.id)) marcados.add(e.id);
      b.setAttribute('aria-pressed', String(marcados.has(e.id)));
      marca.textContent = marcados.has(e.id) ? '✓' : '';
    });
    return b;
  }));
  return { nodo, valor: () => [...marcados] };
}

function pantallaEvento(g) {
  const c = categoriaDe(g.categoria);
  const eventos = chipsEventos(g.eventos || []);
  const monto = g.foto && campoMonto(g.monto, 'Monto', '(si quieres: se lee de la boleta)');
  const nota = campoNota(g.nota);
  const error = el('p', { role: 'alert' });
  const reunir = () => ({ ...g, eventos: eventos.valor(), monto: monto ? monto.valor() : g.monto, nota: nota.valor() });
  const guardar = boton('Guardar', 'principal', async () => {
    if (!eventos.valor().length) { error.textContent = 'Elige para qué evento es.'; error.className = 'aviso error'; return; }
    guardar.disabled = true; // evita guardar dos veces por tocar dos veces
    const item = { ...reunir(), id: crypto.randomUUID(), tipo: 'registrar', fecha: new Date().toISOString(), usuario: perfil.usuario, version: 1 };
    try {
      await cola.poner(item);
    } catch (e) {
      console.error(e);
      guardar.disabled = false;
      error.textContent = 'El celular no pudo guardar el gasto. Revisa si le queda espacio e inténtalo de nuevo.';
      error.className = 'aviso error';
      return;
    }
    pantallaGuardado(item.id);
    sincronizar();
  });
  mostrar([
    el('p', {}, c.icono + ' ' + c.nombre + (g.foto ? '' : ' · ' + enPesos(g.monto))),
    el('h1', {}, '¿Para qué evento?'),
    el('p', { class: 'suave' }, 'Puedes marcar más de uno.'),
    eventos.nodo, monto && monto.nodo, nota.nodo,
    el('div', { class: 'fijo' }, error, guardar),
  ], { volver: () => pantallaCategoria(reunir()) });
}

async function pantallaGuardado(id) {
  const antes = cambios;
  const item = await cola.leer(id);
  if (antes !== cambios) return;
  const repetido = duplicados.has(id);
  const estado = item && item.error ? '⚠️ ' + item.error
    : !item ? 'Ya está en la planilla.'
      : subiendo && navigator.onLine ? 'Subiendo… ya puedes seguir.'
        : 'Quedó en este celular. Se sube solo cuando haya señal y la app esté abierta.';
  mostrar([
    el('div', { class: 'centro' },
      el('div', { class: 'listo', 'aria-hidden': 'true' }, '✅'),
      el('h1', { role: 'status' }, 'Guardado'),
      el('p', {}, estado)),
    repetido && el('div', { class: 'aviso' }, '⚠️ Esta foto ya estaba guardada. ¿La registraste dos veces?',
      boton('Ver las dos fotos', '', () => { const g = datos.ultimos.find((u) => u.id === id); if (g) pantallaComparar(g); })),
    el('div', { class: 'fijo' }, boton('Listo', 'principal', pantallaInicio)),
  ], { volver: pantallaInicio, actualizar: () => pantallaGuardado(id), nombre: 'guardado ' + id });
}

// ───────────── 9. Repetidos, corregir y eliminar ─────────────

/** Muestra los dos gastos que parecen repetidos, uno debajo del otro, antes de decidir. */
async function pantallaComparar(g) {
  const nombre = 'comparar ' + g.id;
  mostrar([el('h1', {}, 'Buscando las fotos…')], { volver: pantallaInicio, nombre });
  const antes = cambios;
  let r;
  try { r = await llamar('comparar', { id: g.id }); } catch (e) { r = { error: 'No hay conexión. Para comparar necesitas internet.' }; }
  if (antes !== cambios) return;
  if (r.codigo === 'sin_permiso') return pedirPinDeNuevo();
  if (!r.ok) {
    mostrar([el('h1', {}, 'No se pudo comparar'), el('p', { class: 'aviso error', role: 'alert' }, r.error), boton('Reintentar', '', () => pantallaComparar(g))], { volver: pantallaInicio, nombre });
    return;
  }
  const error = el('p', { role: 'alert' });
  const dejar = boton('Son distintos, dejar los dos', '', async () => {
    dejar.disabled = true;
    try {
      const n = await llamar('noRepetido', { id: g.id });
      if (n.codigo === 'sin_permiso') return pedirPinDeNuevo();
      if (!n.ok) throw new Error(n.error);
    } catch (e) {
      dejar.disabled = false;
      error.textContent = 'No se pudo guardar. Revisa la conexión e inténtalo de nuevo.';
      error.className = 'aviso error';
      return;
    }
    duplicados.delete(g.id);
    const u = datos.ultimos.find((x) => x.id === g.id);
    if (u) { u.duplicado = false; memoria.guardar('datos', datos); }
    if (antes !== cambios) return;
    mensaje = '✅ Quedaron los dos gastos';
    pantallaInicio();
    refrescar();
  });
  const ficha = (titulo, x) => el('section', { class: 'gasto' },
    el('h2', {}, titulo),
    el('div', { class: 'linea' }, el('span', {}, x.categoria), el('span', {}, x.monto ? enPesos(x.monto) : '')),
    el('div', {}, x.eventos.map(nombreEvento).join(' + ')),
    el('div', { class: 'suave' }, x.usuario + ' · ' + fechaCorta(x.fecha, true) + (x.proveedor ? ' · ' + x.proveedor : '')),
    x.foto ? el('img', { class: 'grande', src: 'data:image/jpeg;base64,' + x.foto, alt: 'Foto: ' + titulo }) : el('p', { class: 'suave' }, 'Sin foto'));
  mostrar([
    el('h1', {}, '¿Son la misma compra?'),
    el('p', {}, r.otro ? r.motivo : 'El otro gasto ya fue eliminado, así que este ya no está repetido.'),
    r.otro && ficha('El que ya estaba', r.otro),
    ficha(r.otro ? 'El que puede sobrar' : 'Este gasto', r.este),
    error,
    r.otro && !g.revisado && boton('Es la misma: eliminar el que sobra', 'peligro', () => pantallaEliminar(g)),
    dejar,
  ], { volver: pantallaInicio, nombre });
  if (!r.otro) dejar.textContent = 'Dejar este gasto';
  window.scrollTo(0, 0);
}

/** Martín ya lo revisó: se puede corregir igual, pero él tendrá que revisarlo de nuevo. */
function pantallaRevisado(g, volver = pantallaInicio) {
  mostrar([
    el('h1', {}, 'Martín ya revisó este gasto'),
    el('p', {}, 'Si hay un error, puedes corregirlo. Le quedará un aviso a Martín para que lo revise de nuevo.'),
    boton('Corregir igual', 'principal', () => pantallaCorregir({ ...g, aunRevisado: true }, volver)),
    boton('Dejarlo como está', '', () => history.back()),
  ], { volver });
}

function pantallaCorregir(g, volver = pantallaInicio) {
  let categoria = g.categoria;
  const conFoto = g.conFoto || !!g.foto;
  const grilla = grillaCategorias(categoria, (id) => {
    categoria = id;
    [...grilla.children].forEach((b, i) => b.setAttribute('aria-pressed', String(datos.categorias[i].id === id)));
  });
  const eventos = chipsEventos(g.eventos);
  const monto = campoMonto(g.monto, 'Monto', g.total ? '(la boleta dice ' + enPesos(g.total) + ')' : conFoto ? '(si quieres)' : '');
  const nota = campoNota(g.nota);
  const error = el('p', { role: 'alert' });
  const avisar = (t) => { error.textContent = t; error.className = 'aviso error'; };
  const guardar = boton('Guardar cambios', 'principal', async () => {
    if (!eventos.valor().length) return avisar('Elige para qué evento es.');
    if (!conFoto && !monto.valor()) return avisar('Escribe cuánto pagaste.');
    guardar.disabled = true;
    const nuevos = { categoria, eventos: eventos.valor(), monto: monto.valor(), nota: nota.valor() };
    // Si todavía está en la cola se cambia ahí; si ya subió, se agrega una corrección a la cola.
    const enEspera = await cola.cambiar(g.id, (i) => { Object.assign(i, nuevos, { version: i.version + 1, corregido: true }); delete i.error; });
    if (!enEspera) {
      await cola.poner({ ...g, foto: '', conFoto, error: undefined, ...nuevos, tipo: 'corregir', version: 1 });
    }
    mensaje = '✅ Cambios guardados';
    pantallaInicio();
    sincronizar();
  });
  mostrar([
    el('h1', {}, 'Corregir gasto'),
    conFoto && visorFoto(g),
    el('h2', {}, '¿Para qué evento?'), eventos.nodo,
    monto.nodo, nota.nodo,
    el('h2', {}, '¿Qué compraste?'), grilla,
    el('div', { class: 'fijo' }, error, guardar),
  ], { volver });
}

function pantallaEliminar(g, volver = pantallaInicio) {
  const c = categoriaDe(g.categoria);
  const monto = g.total || g.monto;
  const si = boton('Sí, eliminar', 'principal peligro', async () => {
    si.disabled = true;
    await enCola('readwrite', (c) => {
      c.get(g.id).onsuccess = (e) => {
        const enEspera = e.target.result;
        if (enEspera && enEspera.tipo === 'registrar' && !enEspera.intentado) c.delete(g.id); // nunca salió del celular
        else c.put({ id: g.id, tipo: 'eliminar', fecha: g.fecha, version: (enEspera ? enEspera.version : 0) + 1 });
      };
    });
    mensaje = '🗑️ Gasto eliminado';
    pantallaInicio();
    sincronizar();
  });
  mostrar([
    el('h1', {}, '¿Eliminar este gasto?'),
    el('div', { class: 'gasto' },
      el('div', { class: 'linea' }, el('span', {}, c.icono + ' ' + c.nombre), el('span', {}, monto ? enPesos(monto) : '')),
      el('div', {}, g.eventos.map(nombreEvento).join(' + ')),
      el('div', { class: 'suave' }, fechaCorta(g.fecha, true))),
    si, boton('No, dejarlo', '', () => history.back()),
  ], { volver });
}

// ───────────── 10. Partida ─────────────

// Guarda la app en el celular para que abra sin señal (sw.js).
// En el PC de pruebas se activa solo agregando ?sw a la dirección.
if ('serviceWorker' in navigator && (location.hostname !== 'localhost' || location.search === '?sw')) {
  navigator.serviceWorker.register('sw.js').then((registro) => {
    document.addEventListener('visibilitychange', () => { if (!document.hidden) registro.update().catch(() => {}); });
  }).catch((e) => console.error(e));
}

if (!API) {
  mostrar([el('h1', {}, 'Falta conectar la app'), el('p', {}, 'Hay que poner la dirección del Apps Script en config.js.')]);
} else {
  pantallaInicio().then(actualizarTodo);
}

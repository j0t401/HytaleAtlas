'use strict';

/** Viewport, tile cache and Canvas rendering. Generation runs in separate workers. */
const $ = (id) => document.getElementById(id),
  canvas = $('canvas'),
  ctx = canvas.getContext('2d');
const fileMode = location.protocol === 'file:';
let strataCatalog = {},
  climateSeedState = null;
let worker,
  workerFailed = false;
try {
  worker = fileMode ? { postMessage() {} } : new Worker('worker.js?v=0.13.0');
} catch (e) {
  workerFailed = true;
  worker = { postMessage() {} };
  $('status').textContent = 'No se pudo iniciar el motor: ' + e.message;
}
if (fileMode) {
  const notice = document.createElement('div');
  notice.className = 'startup-notice';
  notice.innerHTML =
    '<strong>Abre el Atlas con su lanzador</strong><p>Este archivo se abrió directamente desde una carpeta. Para cargar el motor, abre <b>Iniciar Atlas.cmd</b> y mantén su ventana abierta.</p><a href="http://127.0.0.1:8766/">Abrir la dirección local del Atlas →</a>';
  $('map').appendChild(notice);
  $('status').textContent = 'Hace falta abrir la dirección HTTP local';
  $('progress').textContent = 'Abre Iniciar Atlas.cmd';
}
let MIN = -2147482784,
  MAX = 2147482783;
const N = 64,
  MAP_STEP = 16,
  TILE_SPAN = N * MAP_STEP,
  TILE_CACHE_BYTES = 48 * 1024 * 1024,
  PREFETCH_LIMIT = 4;
const clampZoom = (value) => Math.max(0.08, Math.min(0.75, value));
let cx = 0,
  cz = 0,
  zoom = 0.18,
  w = 0,
  h = 0,
  epoch = 0,
  initialized = false,
  seed = '12345',
  tiles = new Map(),
  catalog = new Map(),
  drawQueued = false,
  pointer = null,
  hover = 0,
  hoverTimer,
  viewTimer,
  viewQueued = false,
  cameraTimer,
  tileCacheBytes = 0,
  visibleKeys = new Set(),
  pendingTiles = new Set(),
  lastTileRequest = '',
  previousCenter,
  prefetchX = 0,
  prefetchZ = 0,
  strataColors = new Map(),
  structures = [],
  fixedSpawns = [];
const clamp = (v) => Math.max(MIN, Math.min(MAX, v)),
  pretty = (s) => s.replaceAll('_', ' ');
const url = new URLSearchParams(location.hash.slice(1));
if (url.has('seed')) $('seed').value = url.get('seed');
if (Number.isFinite(Number(url.get('x')))) cx = clamp(Number(url.get('x')));
if (Number.isFinite(Number(url.get('z')))) cz = clamp(Number(url.get('z')));
if (url.has('zoom') && Number.isFinite(Number(url.get('zoom'))))
  zoom = clampZoom(Number(url.get('zoom')));
function world(px, py) {
  return {
    x: clamp(Math.floor(cx + (px - w / 2) / zoom)),
    z: clamp(Math.floor(cz + (py - h / 2) / zoom)),
  };
}
function tileBounds(margin = 0) {
  return {
    left: Math.floor(Math.max(MIN, cx - w / 2 / zoom - margin) / TILE_SPAN),
    right: Math.floor(Math.min(MAX, cx + w / 2 / zoom + margin) / TILE_SPAN),
    top: Math.floor(Math.max(MIN, cz - h / 2 / zoom - margin) / TILE_SPAN),
    bottom: Math.floor(Math.min(MAX, cz + h / 2 / zoom + margin) / TILE_SPAN),
  };
}
function tileKey(x, z) {
  return `${MAP_STEP}/${x}/${z}`;
}
function plan(margin = 0) {
  const { left, right, top, bottom } = tileBounds(margin);
  const tasks = [];
  for (let z = top; z <= bottom; z++)
    for (let x = left; x <= right; x++)
      tasks.push({ key: tileKey(x, z), x: x * TILE_SPAN, z: z * TILE_SPAN, step: MAP_STEP, n: N });
  return tasks;
}
function byDistance(tasks, x, z) {
  const distance = (t) => (t.x + TILE_SPAN / 2 - x) ** 2 + (t.z + TILE_SPAN / 2 - z) ** 2;
  return tasks.sort((a, b) => distance(a) - distance(b));
}
function updateTileProgress() {
  const text = pendingTiles.size ? `${pendingTiles.size} teselas pendientes` : 'Vista calculada';
  if ($('progress').textContent !== text) $('progress').textContent = text;
}
function requestView() {
  clearTimeout(cameraTimer);
  if (!initialized) return;
  if (typeof queueCenterProbe === 'function') queueCenterProbe();
  if (typeof queueIntegration === 'function') queueIntegration();
  const visible = byDistance(plan(), cx, cz);
  visibleKeys = new Set(visible.map((t) => t.key));
  const needed = [];
  for (const t of visible) {
    const tile = tiles.get(t.key);
    if (tile) {
      tiles.delete(t.key);
      tiles.set(t.key, tile);
    }
    if (!tile || tile.preview) needed.push({ ...t, hasPreview: Boolean(tile) });
  }
  pendingTiles = new Set(needed.map((t) => t.key));
  if (previousCenter) {
    const dx = cx - previousCenter.x,
      dz = cz - previousCenter.z,
      length = Math.hypot(dx, dz);
    if (length) {
      prefetchX = dx / length;
      prefetchZ = dz / length;
    }
  }
  previousCenter = { x: cx, z: cz };
  const lead = TILE_SPAN + Math.max(w, h) / (2 * zoom);
  const ahead = byDistance(
    plan(TILE_SPAN).filter((t) => !visibleKeys.has(t.key)),
    cx + prefetchX * lead,
    cz + prefetchZ * lead,
  ).slice(0, PREFETCH_LIMIT);
  for (const t of ahead) {
    const tile = tiles.get(t.key);
    if (!tile || tile.preview) needed.push({ ...t, hasPreview: Boolean(tile), prefetch: true });
  }
  const signature = needed
    .map((t) => t.key + (t.prefetch ? '/ahead' : ''))
    .sort()
    .join('|');
  if (signature !== lastTileRequest) {
    lastTileRequest = signature;
    worker.postMessage({ type: 'view', generation: epoch, tasks: needed });
  }
  updateTileProgress();
  schedule();
  if (typeof updateOreGuide === 'function') updateOreGuide();
  clearTimeout(viewTimer);
  viewTimer = setTimeout(saveHash, 200);
}
function requestViewSoon() {
  schedule();
  if (typeof queueCenterProbe === 'function') queueCenterProbe();
  clearTimeout(cameraTimer);
  cameraTimer = setTimeout(() => {
    viewQueued = false;
    requestView();
  }, 90);
  viewQueued = true;
}
function saveHash() {
  const u = new URLSearchParams({
    seed,
    version: '0.8.0-pre.4',
    x: Math.round(cx),
    z: Math.round(cz),
    zoom: zoom.toPrecision(7),
  });
  history.replaceState(null, '', '#' + u);
}
function schedule() {
  if (!drawQueued) {
    drawQueued = true;
    requestAnimationFrame(draw);
  }
}
function structureLabel(s) {
  return s.spawn ? 'Punto de aparición' : 'Templo del portal';
}
function drawStructure(s) {
  if (typeof paintPOI === 'function')
    paintPOI({ ...s, key: s.spawn ? 'unique:spawn' : 'structure:portal', kind: 'structures' });
}
function drawFixedMob(s) {
  if (typeof paintPOI === 'function') paintPOI({ ...s, key: 'mob:' + s.mob, kind: 'mob' });
}
function draw() {
  drawQueued = false;
  if (typeof beginHabitatFrame === 'function') beginHabitatFrame();
  ctx.fillStyle = '#101922';
  ctx.fillRect(0, 0, w, h);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  const selected = $('highlight').value,
    underground = $('stratum').value === 'underground',
    depth = Number($('depth').value);
  const ordered = [];
  const { left, right, top, bottom } = tileBounds();
  for (let z = top; z <= bottom; z++)
    for (let x = left; x <= right; x++) {
      const tile = tiles.get(tileKey(x, z));
      if (tile) ordered.push(tile);
    }
  for (const t of ordered) {
    const span = t.n * t.step,
      x = (t.x - cx) * zoom + w / 2,
      z = (t.z - cz) * zoom + h / 2,
      size = span * zoom;
    if (x > w || z > h || x + size < 0 || z + size < 0) continue;
    let image = t.image;
    if (underground && t.strataOffsets) {
      if (t.strataY !== depth) {
        const pixels = new Uint8ClampedArray(t.n * t.n * 4);
        t.strataIds = new Set();
        for (let i = 0; i < t.n * t.n; i++) {
          const id = V1Strata.at(t.strataOffsets, t.strataValues, i, depth),
            color = strataColors.get(id) ?? 0x273843;
          t.strataIds.add(id);
          pixels[i * 4] = color >>> 16;
          pixels[i * 4 + 1] = (color >>> 8) & 255;
          pixels[i * 4 + 2] = color & 255;
          pixels[i * 4 + 3] = t.pixels[i * 4 + 3];
        }
        t.strataImage = document.createElement('canvas');
        t.strataImage.width = t.strataImage.height = t.n;
        t.strataImage.getContext('2d').putImageData(new ImageData(pixels, t.n, t.n), 0, 0);
        t.strataY = depth;
      }
      image = t.strataImage;
    }

    if (!underground && selected !== '') {
      const maskId = Number(selected);
      if (t.maskId !== maskId) {
        const pixels = new Uint8ClampedArray(t.pixels);
        for (let i = 0; i < t.ids.length; i++) {
          if (t.ids[i] !== maskId) {
            pixels[i * 4] = Math.round(pixels[i * 4] * 0.16);
            pixels[i * 4 + 1] = Math.round(pixels[i * 4 + 1] * 0.16);
            pixels[i * 4 + 2] = Math.round(pixels[i * 4 + 2] * 0.16);
          }
        }
        t.mask = document.createElement('canvas');
        t.mask.width = t.mask.height = t.n;
        t.mask.getContext('2d').putImageData(new ImageData(pixels, t.n, t.n), 0, 0);
        t.maskId = maskId;
      }
      image = t.mask;
    }
    ctx.drawImage(image, x, z, size + 0.2, size + 0.2);
    if (typeof paintHabitatTile === 'function') paintHabitatTile(t, x, z, size);
  }
  if (typeof updateStrataLegend === 'function') updateStrataLegend(ordered);
  if (typeof drawSelectedPOIs === 'function') drawSelectedPOIs();
  if (typeof drawIntegration === 'function') drawIntegration();
  if (typeof drawHabitatMarkers === 'function') drawHabitatMarkers();
  if ($('grid').checked) {
    const spacing = 2 ** Math.ceil(Math.log2(100 / zoom));
    ctx.strokeStyle = '#d9e8ef33';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (
      let x = Math.ceil((cx - w / 2 / zoom) / spacing) * spacing;
      x < cx + w / 2 / zoom;
      x += spacing
    ) {
      const px = (x - cx) * zoom + w / 2;
      ctx.moveTo(px, 0);
      ctx.lineTo(px, h);
    }
    for (
      let z = Math.ceil((cz - h / 2 / zoom) / spacing) * spacing;
      z < cz + h / 2 / zoom;
      z += spacing
    ) {
      const py = (z - cz) * zoom + h / 2;
      ctx.moveTo(0, py);
      ctx.lineTo(w, py);
    }
    ctx.stroke();
  }
  if ($('structures').checked && $('stratum').value === 'surface')
    for (const s of structures) drawStructure(s);
  if ($('fixed-mobs').checked && $('stratum').value === 'surface')
    for (const s of fixedSpawns) drawFixedMob(s);
  if (typeof drawMapPin === 'function') drawMapPin();
  const scale = 2 ** Math.floor(Math.log2(100 / zoom));
  $('scale').textContent = `${scale.toLocaleString('es')} bloques`;
  $('scale').style.width = Math.max(40, scale * zoom) + 'px';
}
worker.onmessage = ({ data: d }) => {
  if (d.type === 'error') {
    lastTileRequest = '';
    $('status').textContent = 'Error: ' + d.message;
    return;
  }
  if (d.generation !== epoch) {
    d.image?.close();
    return;
  }
  if (d.type === 'ready' || d.type === 'details') {
    if (d.environments) {
      strataCatalog = d.environments;
      strataColors = new Map(
        Object.entries(d.environments).map(([id, e]) => [
          Number(id),
          parseInt((e.color || '#273843').slice(1), 16),
        ]),
      );
    }
    if (d.seedState) climateSeedState = d.seedState;
    initialized = true;
    MIN = d.minCoordinate;
    MAX = d.maxCoordinate;
    cx = clamp(cx);
    cz = clamp(cz);
    structures = d.structures || [];
    fixedSpawns = d.fixedSpawns || [];
    for (const id of ['x', 'z']) {
      $(id).min = MIN;
      $(id).max = MAX;
    }
    $('structure-list').replaceChildren(
      ...structures.map((s) => {
        const button = document.createElement('button');
        button.className = 'structure-link';
        button.textContent = `${s.spawn ? '⚑' : '▰'} ${structureLabel(s)} · X ${s.x}, Z ${s.z}`;
        button.title = `Ancla de colocación: X ${s.x}, Y ${s.y}, Z ${s.z}`;
        button.onclick = () => {
          cx = s.x;
          cz = s.z;
          zoom = clampZoom(Math.max(zoom, 0.6));
          $('x').value = s.x;
          $('z').value = s.z;
          requestView();
        };
        return button;
      }),
    );
    $('mob-list').replaceChildren(
      ...fixedSpawns.map((s) => {
        const button = document.createElement('button');
        button.className = 'structure-link';
        button.textContent = '◈ Gólem del templo · Ir al punto fijo';
        button.title = `X ${s.x.toFixed(2)}, Z ${s.z.toFixed(2)}. Y del ancla ${s.y.toFixed(2)}; se ajusta al suelo.`;
        button.onclick = () => {
          cx = s.x;
          cz = s.z;
          zoom = clampZoom(4);
          $('x').value = Math.round(s.x);
          $('z').value = Math.round(s.z);
          requestView();
        };
        return button;
      }),
    );
    catalog = new Map(d.biomes.map((b) => [b.id, b]));
    const previous = $('highlight').value;
    $('highlight').replaceChildren(new Option('Todos los biomas', ''));
    const biomeGroups = new Map();
    for (const b of d.biomes.sort((a, b) => a.name.localeCompare(b.name))) {
      const group = b.zones?.join(' / ') || 'Otros biomas';
      if (!biomeGroups.has(group)) {
        const opt = document.createElement('optgroup');
        opt.label = group;
        biomeGroups.set(group, opt);
        $('highlight').appendChild(opt);
      }
      biomeGroups.get(group).appendChild(new Option(pretty(b.name), b.id));
    }
    $('highlight').value = previous;
    $('status').textContent = `V1 ${d.version} · biomas, estructuras y aparición fija`;
    requestView();
  }
  if (d.type === 'pin' && typeof receiveMapPin === 'function') receiveMapPin(d);
  if (d.type === 'tile') {
    let image = d.image;
    if (!image) {
      image = document.createElement('canvas');
      image.width = d.n;
      image.height = d.n;
      image.getContext('2d').putImageData(new ImageData(d.pixels, d.n, d.n), 0, 0);
    }
    const previous = tiles.get(d.key);
    previous?.image.close?.();
    tileCacheBytes -= previous?.weight || 0;
    tiles.delete(d.key);
    // Budget for the buffers, three map rasters and up to two habitat masks.
    const weight =
      d.pixels.byteLength +
      d.ids.byteLength +
      d.surfaceEnvironments.byteLength +
      d.strataOffsets.byteLength +
      d.strataValues.byteLength +
      d.n * d.n * 28;
    tiles.set(d.key, { ...d, image, weight });
    tileCacheBytes += weight;
    for (const [key, tile] of tiles) {
      if (tileCacheBytes <= TILE_CACHE_BYTES) break;
      if (visibleKeys.has(key)) continue;
      tiles.delete(key);
      tile.image.close?.();
      tileCacheBytes -= tile.weight;
    }
    if (!d.preview && pendingTiles.delete(d.key)) updateTileProgress();
    if (visibleKeys.has(d.key)) {
      if (typeof queueCenterProbe === 'function') queueCenterProbe();
      schedule();
    }
  }

  if (d.type === 'point' && d.request === hover) {
    $('biome').textContent = pretty(d.result.biome);
    $('position').textContent =
      `X: ${d.x.toLocaleString('es')} · Z: ${d.z.toLocaleString('es')} · Terreno base Y: ${d.result.height} · ${pretty(d.result.environment)}`;
  }
};
worker.onerror = (e) => {
  $('status').textContent = 'No se pudo iniciar el motor: ' + e.message;
};
function applySeed() {
  if (fileMode || workerFailed) return;
  try {
    const raw = $('seed').value.trim();
    if (!/^[+-]?\d{1,19}$/.test(raw)) throw Error('Introduce una semilla numérica de 64 bits.');
    const v = BigInt(raw);
    if (v < -(1n << 63n) || v >= 1n << 63n) throw Error('La semilla supera el rango de 64 bits.');
    seed = v.toString();
    $('seed').value = seed;
    epoch++;
    initialized = false;
    climateSeedState = null;
    structures = [];
    fixedSpawns = [];
    $('structure-list').replaceChildren();
    $('mob-list').replaceChildren();
    for (const tile of tiles.values()) tile.image.close?.();
    tiles.clear();
    tileCacheBytes = 0;
    lastTileRequest = '';
    previousCenter = null;
    prefetchX = prefetchZ = 0;
    visibleKeys.clear();
    pendingTiles.clear();
    if (typeof clearMapPin === 'function') clearMapPin();
    hover++;
    $('status').textContent = 'Preparando semilla…';
    $('biome').textContent = 'Mueve el cursor sobre el mapa';
    worker.postMessage({ type: 'seed', generation: epoch, seed });
    schedule();
    saveHash();
  } catch (e) {
    $('status').textContent = e.message;
  }
}
$('seed-form').onsubmit = (e) => {
  e.preventDefault();
  applySeed();
};
$('random').onclick = () => {
  const a = crypto.getRandomValues(new Uint32Array(2));
  $('seed').value = BigInt.asIntN(64, (BigInt(a[0]) << 32n) | BigInt(a[1])).toString();
  applySeed();
};
$('coords').onsubmit = (e) => {
  e.preventDefault();
  const x = Number($('x').value),
    z = Number($('z').value);
  if (!Number.isInteger(x) || !Number.isInteger(z) || x < MIN || x > MAX || z < MIN || z > MAX)
    return;
  cx = x;
  cz = z;
  requestView();
};
$('origin').onclick = () => {
  cx = cz = 0;
  $('x').value = $('z').value = '0';
  requestView();
};
$('grid').onchange = schedule;
$('structures').onchange = schedule;
$('fixed-mobs').onchange = schedule;
$('highlight').onchange = schedule;
function zoomAt(factor, px = w / 2, py = h / 2) {
  const before = { x: cx + (px - w / 2) / zoom, z: cz + (py - h / 2) / zoom };
  zoom = clampZoom(zoom * factor);
  cx = clamp(before.x - (px - w / 2) / zoom);
  cz = clamp(before.z - (py - h / 2) / zoom);
  requestViewSoon();
}
$('plus').onclick = () => zoomAt(2);
$('minus').onclick = () => zoomAt(0.5);
canvas.onwheel = (e) => {
  e.preventDefault();
  const r = canvas.getBoundingClientRect();
  zoomAt(2 ** (-e.deltaY / 350), e.clientX - r.left, e.clientY - r.top);
};
const mapGestures = new AtlasMapGestures({
  clampZoom,
  view: () => {
    const r = canvas.getBoundingClientRect();
    return { x: cx, z: cz, zoom, left: r.left, top: r.top, width: w, height: h };
  },
  change: (v) => {
    cx = clamp(v.x);
    cz = clamp(v.z);
    zoom = v.zoom;
    requestViewSoon();
  },
  tap: (e) => {
    if (typeof canvas.onMapTap === 'function') canvas.onMapTap(e);
  },
  commit: () => requestView(),
});
canvas.onpointerdown = (e) => {
  mapGestures.down(e);
  pointer = mapGestures.points.size ? mapGestures : null;
  if (pointer) canvas.setPointerCapture(e.pointerId);
  clearTimeout(hoverTimer);
  if (typeof setTouchInspection === 'function') setTouchInspection(e.pointerType === 'touch');
};
const endMapGesture = (e, cancel = false) => {
  mapGestures.up(e, cancel);
  pointer = mapGestures.points.size ? mapGestures : null;
};
canvas.onpointerup = (e) => endMapGesture(e);
canvas.onpointercancel = (e) => endMapGesture(e, true);
canvas.onlostpointercapture = (e) => endMapGesture(e, true);
canvas.onpointermove = (e) => {
  if (pointer) {
    mapGestures.move(e);
    return;
  }
  if (e.pointerType === 'touch') return;
  const box = canvas.getBoundingClientRect(),
    px = e.clientX - box.left,
    py = e.clientY - box.top;
  const mob = $('fixed-mobs').checked
    ? fixedSpawns.find(
        (s) =>
          Math.abs((s.x - cx) * zoom + w / 2 - px) <= 18 &&
          Math.abs((s.z - cz) * zoom + h / 2 - 22 - py) <= 20,
      )
    : null;
  if (mob) {
    hover++;
    clearTimeout(hoverTimer);
    $('biome').textContent = 'Gólem de cristal de tierra · punto fijo';
    $('position').textContent =
      `X: ${mob.x.toFixed(2)} · Z: ${mob.z.toFixed(2)} · Y del ancla: ${mob.y.toFixed(2)} · ajuste vertical hasta ${mob.verticalSearch} bloques`;
    return;
  }
  const rect = canvas.getBoundingClientRect(),
    p = world(e.clientX - rect.left, e.clientY - rect.top);
  $('position').textContent = `X: ${p.x.toLocaleString('es')} · Z: ${p.z.toLocaleString('es')}`;
  hover++;
  const request = hover;
  clearTimeout(hoverTimer);
  hoverTimer = setTimeout(() => {
    if (initialized) worker.postMessage({ type: 'point', generation: epoch, request, ...p });
  }, 65);
};
canvas.onkeydown = (e) => {
  const d = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
  if (d) {
    e.preventDefault();
    cx = clamp(cx + (d[0] * 150) / zoom);
    cz = clamp(cz + (d[1] * 150) / zoom);
    requestView();
  }
};
$('share').onclick = async () => {
  saveHash();
  try {
    await navigator.clipboard.writeText(location.href);
    $('share').textContent = 'Enlace copiado';
  } catch {
    $('status').textContent = 'Copia la dirección de esta página para compartir la vista.';
  }
};
$('download').onclick = (e) => {
  e.preventDefault();
  const a = document.createElement('a');
  a.href = canvas.toDataURL('image/png');
  a.download = `hytale-${seed}-${Math.round(cx)}-${Math.round(cz)}.png`;
  a.click();
};
new ResizeObserver(() => {
  const r = canvas.getBoundingClientRect();
  w = Math.round(r.width);
  h = Math.round(r.height);
  const ratio = Math.min(devicePixelRatio || 1, 2);
  canvas.width = w * ratio;
  canvas.height = h * ratio;
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  requestView();
  schedule();
}).observe(canvas);
if (!fileMode) applySeed();

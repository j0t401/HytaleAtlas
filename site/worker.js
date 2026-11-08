'use strict';

/** Surface tiles and all underground height bands, with persistent caching. */
importScripts(
  'engine/noise2d.js',
  'engine/core.js',
  'engine/terrain.js',
  'engine/materials.js',
  'engine/compiled-noise.js',
  'engine/strata.js',
  'engine/fixed-spawns.js',
  'engine/graph-data.js',
);
let kernel,
  strata,
  detailKernel,
  detailRaw,
  detailPromise,
  fixedProfiles,
  generation = 0,
  queue = [],
  running = false,
  active = null,
  wanted = new Map(),
  minCoordinate = -2147483648,
  maxCoordinate = 2147483647;
const colors = new Map(),
  pause = () => new Promise((r) => setTimeout(r, 0));
async function getFile(path) {
  const controller = new AbortController(),
    timeout = setTimeout(() => controller.abort(), 30000);
  try {
    const response = await fetch(path, { signal: controller.signal });
    if (!response.ok)
      throw Error('No se pudo descargar ' + path + ' (HTTP ' + response.status + ')');
    return await response.arrayBuffer();
  } finally {
    clearTimeout(timeout);
  }
}
const ready = Promise.all([
  V1GraphData.load('engine/map-kernel.json', getFile),
  getFile('engine/hash64.wasm').then((b) => WebAssembly.instantiate(b)),
  (typeof DecompressionStream === 'undefined'
    ? getFile('engine/strata.json')
    : getFile('engine/strata.json.gz').then((b) =>
        new Response(
          new Blob([b]).stream().pipeThrough(new DecompressionStream('gzip')),
        ).arrayBuffer(),
      )
  ).then((b) => JSON.parse(new TextDecoder().decode(b))),
]).then(([raw, wasm, strataRaw]) => {
  kernel = new V1Kernel(raw, wasm.instance.exports);
  strata = new V1Strata(kernel, strataRaw);
  raw.datasetId ??= strata.datasetId;
  minCoordinate = raw.minChunkCoord * 32;
  maxCoordinate = (raw.maxChunkCoord + 1) * 32 - 1;
  for (const b of raw.biomes) {
    colors.set(b.id, parseInt(b.color.slice(1), 16));
  }
  return { raw, hash: wasm.instance.exports };
});
ready.catch((e) =>
  postMessage({ type: 'error', message: 'No se pudo cargar el motor. ' + String(e.message || e) }),
);
function metadata(type, raw, extra = {}) {
  const zones = new Map();
  for (const z of kernel.data.zones)
    for (const id of [
      ...z.tiles.weighted.map((e) => e[0].$biome),
      ...z.custom.map((e) => e.$biome),
    ]) {
      const name = /Zone(\d)/.exec(z.name)?.[1];
      if (!zones.has(id)) zones.set(id, new Set());
      zones.get(id).add(name ? 'Zona ' + name : 'Océanos');
    }
  postMessage({
    type,
    generation,
    biomes: raw.biomes.map((b) => ({
      id: b.id,
      name: b.name,
      color: b.color,
      zones: [...(zones.get(b.id) || [])],
    })),
    version: raw.version,
    minCoordinate,
    maxCoordinate,
    environments: strata.catalog,
    seedState: { datasetId: strata.datasetId, seed32: kernel.seed, unique: kernel.unique },
    ...extra,
  });
}
function publishDetails() {
  detailKernel.seed = kernel.seed;
  detailKernel.unique = kernel.unique;
  detailKernel.biomeCache = kernel.biomeCache;
  detailKernel.terrainCache?.clear();
  const structures = detailKernel.uniqueStructures();
  metadata('details', detailRaw, {
    structures,
    fixedSpawns: detailKernel.fixedSpawnAnchors(fixedProfiles, structures),
  });
}
function details() {
  if (!detailPromise)
    detailPromise = Promise.all([
      ready,
      V1GraphData.load('engine/kernel.json', getFile),
      getFile('data/fixed-spawns.json'),
    ])
      .then(([base, raw, profiles]) => {
        detailRaw = raw;
        fixedProfiles = JSON.parse(new TextDecoder().decode(profiles));
        detailKernel = new V1Kernel(raw, base.hash);
        publishDetails();
        return detailKernel;
      })
      .catch((e) => {
        detailPromise = null;
        postMessage({
          type: 'error',
          generation,
          message: 'No se pudo cargar el detalle: ' + e.message,
        });
        throw e;
      });
  return detailPromise;
}

let tileSeed = '';
const previews = new Map();
const tileDisk =
  typeof indexedDB === 'undefined'
    ? Promise.resolve(null)
    : new Promise((resolve) => {
        const r = indexedDB.open('atlas-biome-tiles-v08', 1);
        r.onupgradeneeded = () => r.result.createObjectStore('tiles');
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => resolve(null);
      });
async function readTile(key) {
  const db = await tileDisk;
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const r = db.transaction('tiles').objectStore('tiles').get(key);
      r.onsuccess = () => resolve(r.result || null);
      r.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}
async function saveTile(key, value) {
  const db = await tileDisk;
  if (!db) return;
  try {
    const t = db.transaction('tiles', 'readwrite');
    t.objectStore('tiles').put(value, key);
    t.onerror = (e) => e.preventDefault();
  } catch {}
}
// Transfer buffers only after IndexedDB has serialized its own copy.
async function postTile(tile, obsolete) {
  const {
    key,
    x,
    z,
    step,
    n,
    pixels,
    ids,
    strataOffsets,
    strataValues,
    surfaceEnvironments,
    preview = false,
  } = tile;
  let image;
  if (typeof createImageBitmap === 'function' && typeof ImageData === 'function') {
    try {
      image = await createImageBitmap(new ImageData(pixels, n, n));
    } catch {
      // The page can create the raster from the transferred pixels.
    }
  }
  if (obsolete()) {
    image?.close();
    return;
  }
  const transfer = [
    pixels.buffer,
    ids.buffer,
    strataOffsets.buffer,
    strataValues.buffer,
    surfaceEnvironments.buffer,
  ];
  if (image) transfer.push(image);
  postMessage(
    {
      type: 'tile',
      generation: tile.generation,
      key,
      x,
      z,
      step,
      n,
      preview,
      pixels,
      ids,
      strataOffsets,
      strataValues,
      surfaceEnvironments,
      image,
    },
    transfer,
  );
}
async function render(task, preview) {
  const epoch = generation,
    factor = preview ? 4 : 1,
    n = Math.ceil(task.n / factor),
    step = task.step * factor,
    { key, x, z } = task;
  const obsolete = () => epoch !== generation || !wanted.has(key);
  const diskKey = 'strata-v3/' + tileSeed + '/' + key;
  if (task.restored && !preview) return;
  const coarse = !preview && previews.get(key);
  const saved = coarse ? null : await readTile(diskKey);
  if (obsolete()) return;
  if (saved) {
    task.restored = true;
    await postTile({ ...saved, generation: epoch, preview: false }, obsolete);
    return;
  }
  const pixels = new Uint8ClampedArray(n * n * 4),
    ids = new Uint16Array(n * n),
    surfaceEnvironments = new Uint16Array(n * n),
    strataOffsets = new Uint32Array(n * n + 1),
    strataRuns = [],
    strataColumn = new Uint16Array(320);
  let start = performance.now();
  for (let row = 0; row < n; row++) {
    for (let col = 0; col < n; col++) {
      const wx = x + col * step,
        wz = z + row * step,
        i = row * n + col;
      strataOffsets[i] = strataRuns.length;
      if (wx < minCoordinate || wx > maxCoordinate || wz < minCoordinate || wz > maxCoordinate)
        continue;
      if (coarse && row % 4 === 0 && col % 4 === 0) {
        const j = (row / 4) * coarse.n + col / 4;
        ids[i] = coarse.ids[j];
        surfaceEnvironments[i] = coarse.surfaceEnvironments[j];
        pixels.set(coarse.pixels.subarray(j * 4, j * 4 + 4), i * 4);
        for (let a = coarse.strataOffsets[j]; a < coarse.strataOffsets[j + 1]; a++)
          strataRuns.push(coarse.strataValues[a]);
        continue;
      }
      const b = kernel.at(wx, wz),
        color = colors.get(b.biomeId);
      ids[i] = b.biomeId;
      surfaceEnvironments[i] = kernel.environmentAt(wx, wz);
      pixels[i * 4] = color >>> 16;
      pixels[i * 4 + 1] = (color >>> 8) & 255;
      pixels[i * 4 + 2] = color & 255;
      pixels[i * 4 + 3] = 255;
      strataRuns.push(...strata.bands(wx, wz, b.biomeId, strataColumn, surfaceEnvironments[i]));
    }
    if (performance.now() - start > 12) {
      await pause();
      if (obsolete()) return;
      start = performance.now();
    }
  }
  strataOffsets[n * n] = strataRuns.length;
  const strataValues = new Uint16Array(strataRuns);
  if (obsolete()) return;
  const tile = {
    type: 'tile',
    generation: epoch,
    key,
    x,
    z,
    step,
    n,
    preview,
    pixels,
    ids,
    strataOffsets,
    strataValues,
    surfaceEnvironments,
  };
  if (preview) {
    // Keep the small preview until refinement. Transferring the original detaches its buffers.
    previews.set(key, {
      n,
      pixels: pixels.slice(),
      ids: ids.slice(),
      strataOffsets: strataOffsets.slice(),
      strataValues: strataValues.slice(),
      surfaceEnvironments: surfaceEnvironments.slice(),
    });
    if (previews.size > 512) previews.delete(previews.keys().next().value);
  } else {
    previews.delete(key);
    await saveTile(diskKey, tile);
  }
  if (!obsolete()) await postTile(tile, obsolete);
}
async function pump() {
  if (running) return;
  running = true;
  try {
    while (queue.length) {
      active = queue.shift();
      if (wanted.has(active.task.key)) {
        await render(active.task, active.stage === 0);
      }
      active = null;
    }
  } catch (e) {
    postMessage({ type: 'error', generation, message: String(e.message || e) });
  } finally {
    running = false;
    active = null;
  }
}
onmessage = async ({ data }) => {
  try {
    const { raw } = await ready;
    if (data.type === 'seed') {
      generation = data.generation;
      tileSeed = '0.8.0/' + raw.version + '/' + strata.datasetId + '/' + data.seed;
      queue = [];
      wanted.clear();
      previews.clear();
      kernel.setSeed(data.seed);
      metadata('ready', raw);
      if (detailKernel) publishDetails();
      else details().catch(() => {});
    }
    if (data.type === 'view' && data.generation === generation) {
      wanted = new Map(data.tasks.map((t) => [t.key, t]));
      for (const key of previews.keys()) if (!wanted.has(key)) previews.delete(key);
      const jobs = [];
      for (const stage of [0, 1])
        for (const task of data.tasks) {
          if (
            (stage === 0 && (task.hasPreview || task.prefetch || previews.has(task.key))) ||
            (stage === 1 && task.hasBiomes)
          )
            continue;
          if (
            active?.generation === generation &&
            active.task.key === task.key &&
            active.stage === stage
          )
            continue;
          jobs.push({ task, stage, generation });
        }
      queue = jobs;
      pump();
    }
    if ((data.type === 'point' || data.type === 'pin') && data.generation === generation) {
      const epoch = generation,
        k = await details();
      if (epoch !== generation) return;
      if (
        !Number.isInteger(data.x) ||
        !Number.isInteger(data.z) ||
        data.x < minCoordinate ||
        data.x > maxCoordinate ||
        data.z < minCoordinate ||
        data.z > maxCoordinate
      )
        throw Error('Coordenadas fuera del límite del generador V1');
      const col = k.terrainColumn(data.x, data.z),
        environment = k.environmentAt(data.x, data.z);
      postMessage({
        type: data.type,
        generation,
        request: data.request,
        x: data.x,
        z: data.z,
        result: {
          ...kernel.at(data.x, data.z),
          height: col.height,
          environment: detailRaw.environmentNames[String(environment)] || String(environment),
        },
      });
    }
  } catch (e) {
    postMessage({ type: 'error', generation, message: String(e.message || e) });
  }
};

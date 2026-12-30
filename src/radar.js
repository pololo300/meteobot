import { PNG } from 'pngjs';

export const RADAR_PAGE_URL = 'https://www.meteo.cat/observacions/radar';

const TILES_URL = 'https://static-m.meteo.cat/tiles';
const USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 MeteoBot/1.0';

const STEP_MS = 6 * 60_000;
const HOUR_MS = 60 * 60_000;
const INFO_TTL_MS = 60_000;
const TILE = 256;
const RADAR_OPACITY = 0.75;

export const RADAR_SIZE = 768;

// Tessel·les en numeració TMS (la y creix cap al nord). El fons és a zoom 8 i
// el radar a zoom 7, el màxim que publica Meteocat: es dibuixa a escala 2.
const BASE = { xs: [127, 128, 129, 130], ys: [162, 161, 160, 159] };
const RADAR = { xs: [63, 64, 65], ys: [81, 80, 79] };

// Cantonada de la vista dins del mosaic de fons, centrada a Catalunya.
const CROP_X = 190;
const CROP_Y = 220;
// La tessel·la de radar x=63 comença una tessel·la de fons abans que la 127;
// la y=81 comença exactament a la mateixa alçada que la 163, una abans.
const RADAR_OFFSET_X = BASE.xs[0] * TILE - RADAR.xs[0] * 2 * TILE + CROP_X;
const RADAR_OFFSET_Y = (RADAR.ys[0] * 2 + 1 - BASE.ys[0]) * TILE + CROP_Y;

const LEGEND_COLORS = [
  '8000FF', '4000FF', '0000FF', '00FFFF', '00FF80', '00FF00', '3FFF00',
  '7FFF00', 'BFFF00', 'FFFF00', 'FFAB00', 'FF8100', 'FF5700', 'FF2D00',
  'FF0000', 'FF003F', 'FF007F', 'FF00BF', 'FF00FF', 'F0F0F0',
].map((hex) => [0, 2, 4].map((i) => Number.parseInt(hex.slice(i, i + 2), 16)));
const LEGEND_LABELS = { 0: 'FEBLE', 6: 'MODERADA', 12: 'FORTA', 17: 'CALAMARSA' };

// Lletra de 5x7 píxels: evita dependre de les fonts instal·lades al servidor.
// Cada número és una fila de 5 bits.
const GLYPHS = {
  0: [14, 17, 19, 21, 25, 17, 14], 1: [4, 12, 4, 4, 4, 4, 14],
  2: [14, 17, 1, 2, 4, 8, 31], 3: [31, 2, 4, 2, 1, 17, 14],
  4: [2, 6, 10, 18, 31, 2, 2], 5: [31, 16, 30, 1, 1, 17, 14],
  6: [6, 8, 16, 30, 17, 17, 14], 7: [31, 1, 2, 4, 8, 8, 8],
  8: [14, 17, 17, 14, 17, 17, 14], 9: [14, 17, 17, 15, 1, 2, 12],
  A: [14, 17, 17, 31, 17, 17, 17], B: [30, 17, 17, 30, 17, 17, 30],
  C: [14, 17, 16, 16, 16, 17, 14], D: [28, 18, 17, 17, 17, 18, 28],
  E: [31, 16, 16, 30, 16, 16, 31], F: [31, 16, 16, 30, 16, 16, 16],
  I: [14, 4, 4, 4, 4, 4, 14], L: [16, 16, 16, 16, 16, 16, 31],
  M: [17, 27, 21, 21, 17, 17, 17], O: [14, 17, 17, 17, 17, 17, 14],
  P: [30, 17, 17, 30, 16, 16, 16], R: [30, 17, 17, 30, 20, 18, 17],
  S: [15, 16, 16, 14, 1, 1, 30], T: [31, 4, 4, 4, 4, 4, 4],
  V: [17, 17, 17, 17, 17, 10, 4], h: [16, 16, 22, 25, 17, 17, 17],
  Ó: [2, 4, 14, 17, 17, 17, 17, 17, 14], ':': [0, 4, 4, 0, 4, 4, 0],
  '/': [0, 1, 2, 4, 8, 16, 0], ' ': [0, 0, 0, 0, 0, 0, 0],
};

const LOCAL_FORMAT = new Intl.DateTimeFormat('ca-ES', {
  timeZone: 'Europe/Madrid',
  day: '2-digit',
  month: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

let infoCache = { at: 0, data: null };
let basePromise = null;

const pad = (value, length = 3) => String(value).padStart(length, '0');

export function formatRadarTime(time) {
  const parts = Object.fromEntries(
    LOCAL_FORMAT.formatToParts(new Date(time)).map((p) => [p.type, p.value]),
  );
  return {
    date: `${parts.day}/${parts.month}`,
    hour: `${parts.hour}:${parts.minute}`,
  };
}

async function fetchOk(url) {
  let lastError;

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': USER_AGENT, Referer: RADAR_PAGE_URL },
        signal: AbortSignal.timeout(15_000),
      });
      if (res.ok) return Buffer.from(await res.arrayBuffer());

      lastError = new Error(`HTTP ${res.status} en ${url}`);
      // La imatge no existeix: no cal insistir.
      if (res.status === 403 || res.status === 404) break;
    } catch (err) {
      lastError = err;
    }
  }

  throw lastError;
}

/**
 * Llegeix de la pàgina de Meteocat l'hora de l'última imatge i de l'última
 * predicció, i en dedueix els instants de l'animació: l'última hora observada
 * i, si n'hi ha, la predicció fins a una hora després.
 */
export async function getRadarInfo() {
  if (infoCache.data && Date.now() - infoCache.at < INFO_TTL_MS) {
    return infoCache.data;
  }

  const html = (await fetchOk(RADAR_PAGE_URL)).toString('utf8');
  const match = html.match(
    /dataDarreraRadar:\s*'(\d+)\/(\d+)\/(\d+) (\d+):(\d+)Z?'/,
  );
  if (!match) {
    throw new Error("La pàgina de Meteocat no indica l'última imatge del radar");
  }

  const [month, day, year, hour, minute] = match.slice(1).map(Number);
  const last = Date.UTC(year, month - 1, day, hour, minute);
  if (Date.now() - last > 1.5 * HOUR_MS) {
    throw new Error('Les dades del radar de Meteocat no estan actualitzades');
  }

  const forecastRun = Date.parse(
    html.match(/dataDarreraAdveccio:\s*'([^']+)'/)?.[1] ?? '',
  );

  const instants = [];
  for (let time = last - HOUR_MS; time <= last; time += STEP_MS) {
    instants.push({ time, forecast: false });
  }
  if (Number.isFinite(forecastRun)) {
    for (let time = last + STEP_MS; time <= forecastRun + HOUR_MS; time += STEP_MS) {
      instants.push({ time, forecast: true });
    }
  }

  const data = {
    last,
    forecastRun,
    instants,
    key: `radar_${last / 60_000}_${forecastRun / 60_000 || 0}`,
  };
  infoCache = { at: Date.now(), data };
  return data;
}

function framePath({ time, forecast }, forecastRun) {
  const split = (ms) => {
    const iso = new Date(ms).toISOString();
    return {
      date: iso.slice(0, 10).replaceAll('-', '/'),
      time: iso.slice(11, 16).replace(':', '/'),
    };
  };
  const valid = split(time);

  if (!forecast) return `radar/${valid.date}/${valid.time}`;

  const run = split(forecastRun);
  return `adveccio/${run.date}/${valid.date}/${run.time}/${valid.time}`;
}

async function fetchMosaic({ xs, ys }, urlFor) {
  return Promise.all(
    ys.map((y) =>
      Promise.all(xs.map(async (x) => PNG.sync.read(await fetchOk(urlFor(x, y))))),
    ),
  );
}

function fillRect(image, x0, y0, width, height, color, alpha = 1) {
  for (let y = y0; y < y0 + height; y++) {
    for (let x = x0; x < x0 + width; x++) {
      const i = (y * RADAR_SIZE + x) * 4;
      for (let c = 0; c < 3; c++) {
        image[i + c] = Math.round(image[i + c] * (1 - alpha) + color[c] * alpha);
      }
    }
  }
}

function drawText(image, text, x, y, scale, color) {
  for (const char of text) {
    // L'accent de la Ó sobresurt per dalt de les 7 files habituals.
    const rise = GLYPHS[char].length - 7;
    GLYPHS[char].forEach((row, dy) => {
      for (let dx = 0; dx < 5; dx++) {
        if (row & (16 >> dx)) {
          fillRect(image, x + dx * scale, y + (dy - rise) * scale, scale, scale, color);
        }
      }
    });
    x += 6 * scale;
  }
}

/** Mapa de fons amb la llegenda. No canvia: només es descarrega un cop. */
async function loadBase() {
  const tiles = await fetchMosaic(
    BASE,
    (x, y) =>
      `${TILES_URL}/fons/GoogleMapsCompatible/08/000/000/${pad(x)}/000/000/${pad(y)}.png`,
  );
  const image = Buffer.alloc(RADAR_SIZE * RADAR_SIZE * 4, 255);

  for (let y = 0; y < RADAR_SIZE; y++) {
    for (let x = 0; x < RADAR_SIZE; x++) {
      const mx = x + CROP_X;
      const my = y + CROP_Y;
      const tile = tiles[Math.floor(my / TILE)][Math.floor(mx / TILE)];
      const from = ((my % TILE) * TILE + (mx % TILE)) * 4;
      const to = (y * RADAR_SIZE + x) * 4;
      const alpha = tile.data[from + 3] / 255;
      for (let c = 0; c < 3; c++) {
        image[to + c] = Math.round(tile.data[from + c] * alpha + 255 * (1 - alpha));
      }
    }
  }

  const top = RADAR_SIZE - 36;
  const cell = 36;
  const left = (RADAR_SIZE - cell * LEGEND_COLORS.length) / 2;
  fillRect(image, 0, top, RADAR_SIZE, 36, [255, 255, 255], 0.85);
  LEGEND_COLORS.forEach((color, i) => {
    fillRect(image, left + i * cell, top + 4, cell, 10, color);
    if (LEGEND_LABELS[i]) {
      drawText(image, LEGEND_LABELS[i], left + i * cell, top + 18, 2, [30, 30, 30]);
    }
  });

  return image;
}

function getBase() {
  basePromise ??= loadBase().catch((err) => {
    basePromise = null;
    throw err;
  });
  return basePromise;
}

function renderFrame(base, tiles, instant, index, info) {
  const image = Buffer.from(base);

  // La franja de la llegenda queda per sobre del radar.
  for (let y = 0; y < RADAR_SIZE - 36; y++) {
    for (let x = 0; x < RADAR_SIZE; x++) {
      const rx = (x + RADAR_OFFSET_X) >> 1;
      const ry = (y + RADAR_OFFSET_Y) >> 1;
      const tile = tiles[Math.floor(ry / TILE)][Math.floor(rx / TILE)];
      const from = ((ry % TILE) * TILE + (rx % TILE)) * 4;
      const alpha = (tile.data[from + 3] / 255) * RADAR_OPACITY;
      if (alpha === 0) continue;

      const to = (y * RADAR_SIZE + x) * 4;
      for (let c = 0; c < 3; c++) {
        image[to + c] = Math.round(
          image[to + c] * (1 - alpha) + tile.data[from + c] * alpha,
        );
      }
    }
  }

  const color = instant.forecast ? [176, 82, 0] : [20, 60, 120];
  const white = [255, 255, 255];
  const { date, hour } = formatRadarTime(instant.time);
  fillRect(image, 0, 0, RADAR_SIZE, 40, color);
  drawText(image, `${date} ${hour} h`, 12, 9, 3, white);
  const label = instant.forecast ? 'PREDICCIÓ' : 'OBSERVACIÓ';
  drawText(image, label, RADAR_SIZE - 12 - label.length * 18, 9, 3, white);
  fillRect(
    image, 0, 40,
    Math.round((RADAR_SIZE * (index + 1)) / info.instants.length), 5, color,
  );

  return image;
}

/** Retorna els fotogrames RGBA de l'animació, en ordre cronològic. */
export async function getRadarFrames(info) {
  const base = await getBase();

  const frames = await Promise.all(
    info.instants.map(async (instant, index) => {
      const root = `${TILES_URL}/${framePath(instant, info.forecastRun)}`;
      try {
        const tiles = await fetchMosaic(
          RADAR,
          (x, y) => `${root}/07/000/000/${pad(x)}/000/000/${pad(y)}.png`,
        );
        return renderFrame(base, tiles, instant, index, info);
      } catch (err) {
        // De vegades falta algun instant: el saltem i seguim amb la resta.
        console.warn(`Radar: falta un fotograma (${err.message})`);
        return null;
      }
    }),
  );

  const available = frames.filter(Boolean);
  if (available.length < 2) {
    throw new Error('Meteocat no ha retornat prou imatges del radar');
  }
  return available;
}

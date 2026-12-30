import { setTimeout as sleep } from 'node:timers/promises';
import { getModel } from './models.js';

const AROME_TILES_URL = 'https://modeles7.meteociel.fr/modeles/arome/tiles';
const ECMWF_RUNS_URL =
  'https://modeles3.meteociel.fr/modeles/ecmwf2/runs';
const USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 MeteoBot/1.0';

const RUN_INFO_TTL_MS = 10 * 60 * 1000;
const LOCAL_TIME_FORMAT = new Intl.DateTimeFormat('ca-ES', {
  timeZone: 'Europe/Paris',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

/** Cau en memòria de les pàgines de Meteociel (una per model). */
const runInfoCache = new Map();

async function fetchOk(url, options = {}) {
  const { timeoutMs = 20_000, ...fetchOptions } = options;
  const res = await fetch(url, {
    ...fetchOptions,
    headers: {
      'User-Agent': USER_AGENT,
      'Accept-Language': 'ca,es;q=0.9,fr;q=0.8,en;q=0.7',
      ...fetchOptions.headers,
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} en ${url}`);
  }
  return res;
}

/**
 * Construeix el cos que entén el generador d'animacions d'AROME.
 * `s` i `e` són l'hora inicial i final (enteres, de 0 a 48).
 */
function aromeAnimationBody({
  mode,
  startHour,
  endHour,
  width = 768,
  height = 768,
  zoom = 0,
  x = 384,
  y = 384,
  city = 5000,
  citySize = 8,
  layer = '000',
}) {
  return new URLSearchParams({
    action: 'makeanim',
    debug: '0',
    width: String(width),
    height: String(height),
    model: 'arome',
    mode: String(mode),
    x: String(x),
    y: String(y),
    layer: String(layer),
    geox: '-1',
    geoy: '-1',
    skip: '0',
    zoom: String(zoom),
    city: String(city),
    citysize: String(citySize),
    cityx: '-1',
    cityy: '-1',
    s: String(startHour),
    e: String(endHour),
  });
}

/**
 * Extreu de la pàgina d'AROME el run i l'hora vàlida que corresponen a una ech.
 * Els camps rundate* són ASCII, així que no ens afecta el charset ISO-8859-1.
 */
function parseAromeRunInfo(html, hour) {
  const field = (name) => {
    const match = html.match(
      new RegExp(`${name}\\[${hour}\\]\\s*=\\s*"([^"]*)"`),
    );
    return match?.[1] ?? null;
  };

  return {
    run: field('rundate'), // "15Z du 03/11/2026"
    time: field('rundate3'), // "17:00 locale "
    runKey: field('rundate5'), // "2026110315"
    maxHour: 51,
  };
}

/**
 * Extreu d'ECMWF/CEP el run actual i l'hora vàlida. La pàgina no publica els
 * camps rundate: el run és a les URLs de les imatges i l'hora vàlida a
 * `imgEchDate`.
 */
function parseEcmwfRunInfo(html, hour) {
  const runKey = html.match(/runs\/(\d{10})\//)?.[1] ?? null;

  if (!runKey) {
    return { run: null, time: null, runKey: null, maxHour: 360 };
  }

  const year = Number(runKey.slice(0, 4));
  const month = Number(runKey.slice(4, 6));
  const day = Number(runKey.slice(6, 8));
  const runHour = Number(runKey.slice(8, 10));

  const match = html.match(
    new RegExp(`imgEchDate\\[${hour}\\]\\s*=\\s*(\\d+)`),
  );
  const epochMs = match
    ? Number(match[1]) * 1000
    : Date.UTC(year, month - 1, day, runHour) + hour * 3_600_000;

  // Els runs de 06Z i 18Z només arriben a +144h; els de 00Z i 12Z, a +360h.
  const maxHour = runHour === 6 || runHour === 18 ? 144 : 360;

  return {
    run: `${String(runHour).padStart(2, '0')}Z du ` +
      `${String(day).padStart(2, '0')}/${String(month).padStart(2, '0')}/${year}`,
    time: `${LOCAL_TIME_FORMAT.format(new Date(epochMs))} local`,
    runKey,
    maxHour,
  };
}

/**
 * Retorna el run actual i l'hora vàlida per a una ech concreta.
 * Si Meteociel falla, retorna els camps buits i el bot continua funcionant.
 */
export async function getRunInfo(modelKey, hour) {
  const model = getModel(modelKey);
  if (!model) {
    throw new Error(`Model desconegut: ${modelKey}`);
  }

  const now = Date.now();
  const cached = runInfoCache.get(model.key);

  if (!cached || now - cached.at > RUN_INFO_TTL_MS) {
    try {
      const res = await fetchOk(model.infoUrl);
      runInfoCache.set(model.key, { at: now, html: await res.text() });
    } catch (err) {
      console.warn(`No puc llegir la pàgina de ${model.name}: ${err.message}`);
      if (!cached) {
        return {
          run: null,
          time: null,
          runKey: null,
          maxHour: model.maxHour,
        };
      }
    }
  }

  const html = runInfoCache.get(model.key)?.html;
  if (!html) {
    return { run: null, time: null, runKey: null, maxHour: model.maxHour };
  }

  return model.key === 'arome'
    ? parseAromeRunInfo(html, hour)
    : parseEcmwfRunInfo(html, hour);
}

/**
 * Demana a Meteociel la captura d'AROME (mapa + títol + llegenda) i en
 * retorna el PNG. El seu generador d'animacions també serveix per a un sol
 * fotograma: li demanem el mateix instant com a inici i com a fi.
 */
async function generateAromeMap({
  mode,
  hour,
  width = 768,
  height = 768,
  zoom = 0,
  x = 384,
  y = 384,
  city = 5000,
  citySize = 8,
  layer = '000',
}) {
  const body = aromeAnimationBody({
    mode,
    startHour: hour,
    endHour: hour,
    width,
    height,
    zoom,
    x,
    y,
    city,
    citySize,
    layer,
  });

  const res = await fetchOk(`${AROME_TILES_URL}/createanim.php`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Referer: `https://www.meteociel.fr/modeles/aromezoom.php?mode=${mode}`,
      Origin: 'https://www.meteociel.fr',
    },
    body,
  });

  const html = await res.text();
  const tempDir = html.match(/temp\/temp\/\d+\//)?.[0];
  if (!tempDir) {
    throw new Error('Meteociel no ha retornat la ruta temporal de la imatge');
  }

  const frameUrl = `https://modeles7.meteociel.fr/${tempDir}0.png`;
  let lastError;

  // De vegades el PNG triga un moment a aparèixer al directori temporal.
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      const img = await fetch(frameUrl, {
        headers: {
          'User-Agent': USER_AGENT,
          Referer: `https://www.meteociel.fr/modeles/aromezoom.php?mode=${mode}`,
          Accept: 'image/png,image/*;q=0.8',
        },
        signal: AbortSignal.timeout(20_000),
      });

      if (img.ok) {
        const buffer = Buffer.from(await img.arrayBuffer());
        const isPng =
          buffer.length > 1000 &&
          buffer[0] === 0x89 &&
          buffer.toString('ascii', 1, 4) === 'PNG';

        if (isPng) {
          return buffer;
        }
      }

      lastError = new Error(
        `La imatge encara no està llesta (intent ${attempt + 1})`,
      );
    } catch (err) {
      lastError = err;
    }

    await sleep(500 + attempt * 250);
  }

  throw lastError ?? new Error('No he pogut descarregar la imatge de Meteociel');
}

/**
 * Descarrega una imatge d'ECMWF/CEP del run indicat. Les imatges són fixes
 * (tota Europa) i no admeten zoom ni coordenades.
 */
async function generateEcmwfMap({ mode, hour, runKey }) {
  if (!runKey) {
    throw new Error("No sé de quin run d'ECMWF he de descarregar la imatge");
  }

  const frameUrl =
    `${ECMWF_RUNS_URL}/${runKey}/ecmwf-${mode}-${hour}.png?0`;
  let lastError;

  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      const img = await fetch(frameUrl, {
        headers: {
          'User-Agent': USER_AGENT,
          Referer: 'https://www.meteociel.fr/modeles/ecmwf_ctrl.php',
          Accept: 'image/png,image/*;q=0.8',
        },
        signal: AbortSignal.timeout(20_000),
      });

      if (img.status === 404) {
        throw Object.assign(
          new Error(
            `Meteociel no té la imatge d'ECMWF per a +${hour}h en aquest run`,
          ),
          { fatal: true },
        );
      }

      if (img.ok) {
        const buffer = Buffer.from(await img.arrayBuffer());
        const isPng =
          buffer.length > 1000 &&
          buffer[0] === 0x89 &&
          buffer.toString('ascii', 1, 4) === 'PNG';

        if (isPng) {
          return buffer;
        }
      }

      lastError = new Error(
        `La imatge encara no està llesta (intent ${attempt + 1})`,
      );
    } catch (err) {
      if (err.fatal) throw err;
      lastError = err;
    }

    await sleep(500 + attempt * 250);
  }

  throw lastError ?? new Error('No he pogut descarregar la imatge de Meteociel');
}

export async function generateMap({
  model: modelKey = 'arome',
  mode,
  hour,
  runKey,
  width = 768,
  height = 768,
  zoom = 0,
  x = 384,
  y = 384,
  city = 5000,
  citySize = 8,
  layer = '000',
}) {
  const model = getModel(modelKey);
  if (!model) {
    throw new Error(`Model desconegut: ${modelKey}`);
  }

  if (model.key === 'ecmwf') {
    return generateEcmwfMap({ mode, hour, runKey });
  }

  return generateAromeMap({
    mode,
    hour,
    width,
    height,
    zoom,
    x,
    y,
    city,
    citySize,
    layer,
  });
}

/** Executa `task` per a cada element amb un màxim de `limit` alhora. */
async function mapLimit(items, limit, task) {
  const results = new Array(items.length);
  let next = 0;

  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await task(items[index]);
      }
    }),
  );

  return results;
}

/** Descarrega un fotograma PNG. Retorna null si `optional` i no existeix. */
async function fetchFrame(url, { referer, optional = false }) {
  let lastError;

  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt > 0) await sleep(250 * attempt);

    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': USER_AGENT,
          Referer: referer,
          Accept: 'image/png,image/*;q=0.8',
        },
        signal: AbortSignal.timeout(20_000),
      });

      if (optional && res.status === 404) return null;
      if (!res.ok) throw new Error(`HTTP ${res.status} en ${url}`);

      const buffer = Buffer.from(await res.arrayBuffer());
      if (buffer.length > 1000 && buffer.toString('latin1', 1, 4) === 'PNG') {
        return buffer;
      }
      throw new Error(`La resposta no és un PNG: ${url}`);
    } catch (err) {
      lastError = err;
    }
  }

  throw lastError;
}

/** Demana a Meteociel un tram d'hores i retorna les URL dels fotogrames. */
async function requestAromeFrames(options) {
  const res = await fetchOk(`${AROME_TILES_URL}/createanim.php`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Referer: `https://www.meteociel.fr/modeles/aromezoom.php?mode=${options.mode}`,
      Origin: 'https://www.meteociel.fr',
    },
    body: aromeAnimationBody(options),
    timeoutMs: 45_000,
  });

  const match = (await res.text()).match(/temp\/temp\/(\d+)\/\[0:(\d+):1\]\.png/);
  if (!match) {
    throw new Error("Meteociel no ha retornat els fotogrames de l'animació");
  }

  const [, dir, last] = match;
  return Array.from(
    { length: Number(last) + 1 },
    (_, i) => `https://modeles7.meteociel.fr/temp/temp/${dir}/${i}.png`,
  );
}

// Meteociel dibuixa els fotogrames d'una petició en sèrie. Repartir les hores
// en uns quants trams simultanis redueix molt l'espera.
const AROME_PARTS = 4;

async function generateAromeFrames({ startHour, endHour, ...options }) {
  const total = endHour - startHour + 1;
  const size = Math.ceil(total / AROME_PARTS);
  const parts = [];
  for (let start = startHour; start <= endHour; start += size) {
    parts.push({ start, end: Math.min(endHour, start + size - 1) });
  }

  let lastError;

  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await sleep(1200);

    try {
      const urls = (
        await Promise.all(
          parts.map(({ start, end }) =>
            requestAromeFrames({ ...options, startHour: start, endHour: end }),
          ),
        )
      ).flat();

      // La carpeta temporal és un número a l'atzar: si dos trams coincidissin,
      // un hauria sobreescrit l'altre.
      if (new Set(urls).size !== urls.length) {
        throw new Error('Dos trams han rebut la mateixa carpeta temporal');
      }

      const referer = `https://www.meteociel.fr/modeles/aromezoom.php?mode=${options.mode}`;
      return await mapLimit(urls, 12, (url) => fetchFrame(url, { referer }));
    } catch (err) {
      lastError = err;
    }
  }

  throw lastError;
}

async function generateEcmwfFrames({ mode, startHour, endHour, step = 3, runKey }) {
  if (!runKey) {
    throw new Error("No sé de quin run d'ECMWF he de generar l'animació");
  }

  // A partir de +144h Meteociel només publica una imatge cada 6h.
  const hours = [];
  for (let hour = startHour; hour <= endHour; hour += hour < 144 ? step : 6) {
    hours.push(hour);
  }

  // Mentre es publica un run, les últimes hores encara poden faltar.
  const frames = await mapLimit(hours, 12, (hour) =>
    fetchFrame(`${ECMWF_RUNS_URL}/${runKey}/ecmwf-${mode}-${hour}.png?0`, {
      referer: 'https://www.meteociel.fr/modeles/ecmwf_ctrl.php',
      optional: true,
    }),
  );

  return frames.filter(Boolean);
}

/** Retorna els fotogrames PNG de tota la sèrie, en ordre cronològic. */
export async function generateAnimationFrames({ model: modelKey, ...options }) {
  const model = getModel(modelKey);
  if (!model) {
    throw new Error(`Model desconegut: ${modelKey}`);
  }

  return model.key === 'ecmwf'
    ? generateEcmwfFrames(options)
    : generateAromeFrames(options);
}

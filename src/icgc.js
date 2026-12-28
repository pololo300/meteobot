import { setTimeout as sleep } from 'node:timers/promises';
import { PNG } from 'pngjs';

const PAGE_URL = 'https://app.icgc.cat/web/ca/allaus_gruix_neu_v3.php';
const GRAPH_BASE = 'https://app.icgc.cat/allauscomact/gruixos';
const USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 MeteoBot/1.0';

const INFO_TTL_MS = 60 * 60 * 1000;

const FALLBACK_STATIONS = [
  { code: 'sasseuva', label: 'Sasseuva' },
  { code: 'boi', label: 'Boí' },
  { code: 'bonaigua', label: 'Bonaigua' },
  { code: 'certascan', label: 'Certascan' },
  { code: 'cadi', label: 'Cadí Nord' },
  { code: 'malniu', label: 'Malniu' },
  { code: 'nuria', label: 'Núria' },
  { code: 'pastuira', label: 'Pastuïra' },
];

let infoCache = { at: 0, data: null };

function decodeEntities(text) {
  const entities = {
    '&amp;': '&',
    '&lt;': '<',
    '&gt;': '>',
    '&quot;': '"',
    '&#039;': "'",
    '&apos;': "'",
    '&nbsp;': ' ',
    '&iacute;': 'í',
    '&Iacute;': 'Í',
    '&uacute;': 'ú',
    '&Uacute;': 'Ú',
    '&iuml;': 'ï',
    '&Iuml;': 'Ï',
    '&agrave;': 'à',
    '&egrave;': 'è',
    '&ograve;': 'ò',
    '&ccedil;': 'ç',
    '&middot;': '·',
  };

  return text.replace(/&[a-zA-Z#0-9]+;/g, (entity) => entities[entity] ?? entity);
}

function seasonForDate(date = new Date()) {
  const year = date.getFullYear();
  const month = date.getMonth() + 1;
  const start = month >= 10 ? year : year - 1;

  return {
    code: `${String(start).slice(-2)}${String(start + 1).slice(-2)}`,
    label: `${start} - ${start + 1}`,
  };
}

function parseInfo(html) {
  const fallbackSeason = seasonForDate();
  const seasonMatch = html.match(
    /<option\s+selected\s+value=['"]([^'"]+)['"]\s*>([^<]+)<\/option>/,
  );

  const stationsBlock =
    html.split(/name=['"]e['"]/)[1]?.split('</select>')[0] ?? '';
  const stations = [
    ...stationsBlock.matchAll(
      /<option\s+value=['"]([^'"]+)['"]\s*>([^<]+)<\/option>/g,
    ),
  ]
    .map(([, code, label]) => ({
      code,
      label: decodeEntities(label.trim()),
    }))
    .filter((station) => station.code !== 'totes');

  return {
    seasonCode: seasonMatch?.[1] ?? fallbackSeason.code,
    seasonLabel: decodeEntities(seasonMatch?.[2]?.trim() ?? fallbackSeason.label),
    stations: stations.length > 0 ? stations : FALLBACK_STATIONS,
  };
}

/**
 * Retorna la temporada actual i la llista d'estacions de la pàgina de l'ICGC.
 * Si la pàgina falla, fa servir la temporada calculada i la llista coneguda.
 */
export async function getInfoGruixData() {
  const now = Date.now();

  if (infoCache.data && now - infoCache.at < INFO_TTL_MS) {
    return infoCache.data;
  }

  try {
    const res = await fetch(PAGE_URL, {
      headers: { 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(15_000),
    });

    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }

    const data = parseInfo(await res.text());
    infoCache = { at: now, data };
    return data;
  } catch (err) {
    console.warn(`No puc llegir InfoGruixNEU: ${err.message}`);

    if (infoCache.data) {
      return infoCache.data;
    }

    const season = seasonForDate();
    return {
      seasonCode: season.code,
      seasonLabel: season.label,
      stations: FALLBACK_STATIONS,
    };
  }
}

/**
 * Converteix el PNG amb fons transparent de l'ICGC en un PNG amb fons blanc,
 * perquè el gràfic es llegeixi bé a Telegram (també en mode fosc).
 */
function compositeOnWhite(raw) {
  const png = PNG.sync.read(raw);

  for (let i = 0; i < png.data.length; i += 4) {
    const alpha = png.data[i + 3] / 255;
    png.data[i] = Math.round(png.data[i] * alpha + 255 * (1 - alpha));
    png.data[i + 1] = Math.round(png.data[i + 1] * alpha + 255 * (1 - alpha));
    png.data[i + 2] = Math.round(png.data[i + 2] * alpha + 255 * (1 - alpha));
    png.data[i + 3] = 255;
  }

  return PNG.sync.write(png);
}

/**
 * Descarrega el gràfic d'una estació i en retorna el PNG.
 */
export async function getSnowGraph(stationCode) {
  const info = await getInfoGruixData();
  const station = info.stations.find((item) => item.code === stationCode);

  if (!station) {
    throw new Error(`Estació desconeguda: ${stationCode}`);
  }

  const graphUrl = `${GRAPH_BASE}/gruixos${info.seasonCode}_${station.code}.png`;
  let lastError;

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(graphUrl, {
        headers: {
          'User-Agent': USER_AGENT,
          'Referer': PAGE_URL,
          'Accept': 'image/png,image/*;q=0.8',
        },
        signal: AbortSignal.timeout(20_000),
      });

      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }

      const raw = Buffer.from(await res.arrayBuffer());
      const isPng =
        raw.length > 1000 &&
        raw[0] === 0x89 &&
        raw.toString('ascii', 1, 4) === 'PNG';

      if (!isPng) {
        throw new Error('La resposta no és un PNG');
      }

      let buffer;
      try {
        buffer = compositeOnWhite(raw);
      } catch (err) {
        // Si el PNG canvia de format, enviem l'original abans de fallar.
        console.warn(`No he pogut posar fons blanc al gràfic: ${err.message}`);
        buffer = raw;
      }

      return {
        buffer,
        station,
        seasonCode: info.seasonCode,
        seasonLabel: info.seasonLabel,
        pageUrl: `${PAGE_URL}?t=${encodeURIComponent(info.seasonCode)}&e=${encodeURIComponent(station.code)}`,
      };
    } catch (err) {
      lastError = err;
      await sleep(400 + attempt * 300);
    }
  }

  throw lastError ?? new Error('No he pogut descarregar el gràfic de l\'ICGC');
}

export { PAGE_URL as INFOGRUIX_PAGE_URL };

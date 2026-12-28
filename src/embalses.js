const PAGE_URL = 'https://www.embalses.net/cuenca-11-cataluna-interna.html';

const CHARTS = {
  anual: 'https://www.embalses.net/cache/cuenca-11.png',
  historic: 'https://www.embalses.net/cache/cuenca-11-historico.png',
};

const USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 MeteoBot/1.0';

// Les dades d'embalses.net s'actualitzen un cop per setmana. Guardem els
// gràfics en memòria mitja hora per no demanar-los a cada clic.
const CACHE_TTL_MS = 30 * 60 * 1000;

let cache = { at: 0, charts: null };

function isPng(buffer) {
  return (
    buffer.length > 1000 &&
    buffer[0] === 0x89 &&
    buffer.toString('ascii', 1, 4) === 'PNG'
  );
}

async function fetchChart(url) {
  let lastError;

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': USER_AGENT,
          'Referer': PAGE_URL,
          'Accept': 'image/png,image/*;q=0.8',
          'Accept-Language': 'ca,es;q=0.9,en;q=0.7',
        },
        signal: AbortSignal.timeout(20_000),
      });

      if (!res.ok) {
        throw new Error(`HTTP ${res.status} en ${url}`);
      }

      const buffer = Buffer.from(await res.arrayBuffer());
      if (!isPng(buffer)) {
        throw new Error(`La resposta de ${url} no és una imatge PNG`);
      }

      return buffer;
    } catch (err) {
      lastError = err;
    }
  }

  throw lastError ?? new Error(`No he pogut descarregar ${url}`);
}

/**
 * Descarrega els dos gràfics d'aigua embalsada de les Conques Internes de
 * Catalunya: el de l'any en curs i l'històric.
 */
export async function getReservoirCharts() {
  if (cache.charts && Date.now() - cache.at <= CACHE_TTL_MS) {
    return cache.charts;
  }

  const [anual, historic] = await Promise.all([
    fetchChart(CHARTS.anual),
    fetchChart(CHARTS.historic),
  ]);

  cache = { at: Date.now(), charts: { anual, historic } };
  return cache.charts;
}

export { PAGE_URL as RESERVOIR_PAGE_URL };

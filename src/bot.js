import process from 'node:process';
import path from 'node:path';
import { existsSync } from 'node:fs';
import {
  mkdir,
  readFile,
  readdir,
  rename,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Bot, InlineKeyboard, InputFile } from 'grammy';
import { generateAnimation, generateMap, getRunInfo } from './meteociel.js';
import {
  MODELS,
  VARIABLES,
  animationConfigFor,
  getModel,
  isValidHour,
  isValidVariableHour,
  resolveVariable as resolveModelVariable,
  snapHour,
  snapVariableHour,
  variableHours,
} from './models.js';
import { gifToTimelineVideo } from './video.js';
import { RESERVOIR_PAGE_URL, getReservoirCharts } from './embalses.js';
import {
  INFOGRUIX_PAGE_URL,
  getInfoGruixData,
  getSnowGraph,
} from './icgc.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const ENV_FILE = path.join(ROOT, '.env');

if (existsSync(ENV_FILE)) {
  try {
    process.loadEnvFile(ENV_FILE);
  } catch (err) {
    console.warn(`No he pogut llegir ${ENV_FILE}: ${err.message}`);
  }
}

// ---------------------------------------------------------------------------
// Configuració
// ---------------------------------------------------------------------------

function toInt(value, fallback) {
  const n = Number.parseInt(value ?? '', 10);
  return Number.isNaN(n) ? fallback : n;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

const BOT_TOKEN = process.env.BOT_TOKEN?.trim();
const DEFAULT_HOUR = clamp(toInt(process.env.DEFAULT_HOUR, 1), 1, 360);
const CITY_MODE = toInt(process.env.CITY_MODE, 5000);
const CITY_SIZE = clamp(toInt(process.env.CITY_SIZE, 8), 4, 20);
const LAYER = /^[01]{3}$/.test(process.env.LAYER ?? '') ? process.env.LAYER : '000';
const ZOOM = clamp(toInt(process.env.ZOOM, 0), 0, 4);
const OFFSET_X = toInt(process.env.OFFSET_X, 384);
const OFFSET_Y = toInt(process.env.OFFSET_Y, 384);
const CACHE_MINUTES = clamp(toInt(process.env.CACHE_MINUTES, 10), 0, 120);
const CACHE_RETAIN_DAYS = clamp(toInt(process.env.CACHE_RETAIN_DAYS, 3), 1, 30);
const allowedRaw = (process.env.ALLOWED_USER_IDS ?? '')
  .split(',')
  .map((id) => id.trim())
  .filter(Boolean);

const ALLOWED_USER_IDS = new Set(
  allowedRaw.map(Number).filter((id) => Number.isInteger(id)),
);

// Si hi ha qualsevol valor a ALLOWED_USER_IDS, el bot queda restringit encara
// que algun dels valors no sigui un ID numèric vàlid.
const RESTRICT_ACCESS = allowedRaw.length > 0;

if (RESTRICT_ACCESS && ALLOWED_USER_IDS.size === 0) {
  console.warn(
    'ALLOWED_USER_IDS no conté cap ID numèric vàlid. ' +
      'El bot no deixarà entrar ningú fins que el corregeixis.',
  );
}

if (!BOT_TOKEN) {
  console.error(
    'Falta BOT_TOKEN.\n' +
      'Copia .env.example a .env i posa-hi el token que et donarà @BotFather.',
  );
  process.exit(1);
}

const VIEW = {
  width: 768,
  height: 768,
  zoom: ZOOM,
  x: OFFSET_X,
  y: OFFSET_Y,
  city: CITY_MODE,
  citySize: CITY_SIZE,
  layer: LAYER,
};

const CACHE_DIR = path.join(ROOT, 'cache');
const DATA_DIR = path.join(ROOT, 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');

// ---------------------------------------------------------------------------
// Variables i botons
// ---------------------------------------------------------------------------

// 5 = 200 ms per fotograma al GIF (100 / 5 = 20 centèsimes).
// El vídeo de línia de temps fa servir el mateix factor perquè cada
// fotograma duri exactament 1 segon.
const ANIMATION_SPEED = 5;

const COMMAND_ALIASES = {
  pluja: 'pluja',
  precipitacio: 'pluja',
  precipitacions: 'pluja',
  rain: 'pluja',
  temp: 'temp',
  temperatura: 'temp',
  temperature: 'temp',
  vent: 'vent',
  ratxes: 'vent',
  wind: 'vent',
  nuvols: 'nuvols',
  nuvol: 'nuvols',
  clouds: 'nuvols',
  neu: 'neu',
  snow: 'neu',
  cape: 'cape',
  mucape: 'cape',
};

// ---------------------------------------------------------------------------
// Estat per xat (hora per defecte) i cau d'imatges
// ---------------------------------------------------------------------------

let state = {};
let stateWrite = Promise.resolve();

function chatKey(chatId) {
  return String(chatId);
}

function getDefaultHour(chatId, modelKey) {
  const model = getModel(modelKey);
  if (!model) return DEFAULT_HOUR;

  const entry = state[chatKey(chatId)] ?? {};
  const value = entry[modelKey] ?? entry.hour ?? DEFAULT_HOUR;
  return snapHour(model, toInt(value, model.defaultHour));
}

function setDefaultHour(chatId, modelKey, hour) {
  const model = getModel(modelKey);
  if (!model) return;

  const key = chatKey(chatId);
  const entry = { ...(state[key] ?? {}) };
  entry[modelKey] = snapHour(model, hour);
  delete entry.hour;
  state[key] = entry;

  const snapshot = JSON.stringify(state, null, 2);
  stateWrite = stateWrite
    .then(async () => {
      await mkdir(DATA_DIR, { recursive: true });
      const tmp = `${STATE_FILE}.tmp`;
      await writeFile(tmp, snapshot);
      await rename(tmp, STATE_FILE);
    })
    .catch((err) => console.warn(`No he pogut guardar l'estat: ${err.message}`));
}

async function loadState() {
  try {
    state = JSON.parse(await readFile(STATE_FILE, 'utf8')) ?? {};
  } catch {
    state = {};
  }

  // Migra l'antic `hour` global cap a l'hora per defecte d'AROME.
  for (const settings of Object.values(state)) {
    if (!settings || typeof settings !== 'object') continue;
    if (settings.hour !== undefined && settings.arome === undefined) {
      settings.arome = snapHour(
        MODELS.arome,
        toInt(settings.hour, MODELS.arome.defaultHour),
      );
    }
    delete settings.hour;
  }
}

async function readCached(file) {
  if (CACHE_MINUTES <= 0) return null;

  try {
    const info = await stat(file);
    if (Date.now() - info.mtimeMs <= CACHE_MINUTES * 60_000) {
      return await readFile(file);
    }
  } catch {
    // No hi ha cau: es generarà la imatge.
  }

  return null;
}

async function pruneCache() {
  try {
    const files = await readdir(CACHE_DIR);
    const cutoff = Date.now() - CACHE_RETAIN_DAYS * 86_400_000;

    await Promise.all(
      files
        .filter((name) => /\.(png|gif|mp4)$/i.test(name))
        .map(async (name) => {
          const file = path.join(CACHE_DIR, name);
          const info = await stat(file);
          if (info.mtimeMs < cutoff) {
            await unlink(file);
          }
        }),
    );
  } catch {
    // La carpeta encara no existeix o no es pot llegir: no passa res.
  }
}

// Una sola generació alhora evita fer moltes peticions seguides a Meteociel.
let generationQueue = Promise.resolve();

function enqueue(task) {
  const result = generationQueue.then(task, task);
  generationQueue = result.catch(() => {});
  return result;
}

// ---------------------------------------------------------------------------
// Teclats
// ---------------------------------------------------------------------------

function mainKeyboard() {
  const keyboard = new InlineKeyboard();

  for (const model of Object.values(MODELS)) {
    keyboard.text(`${model.emoji} ${model.name}`, `m:${model.key}`).row();
  }

  keyboard
    .text('💧 Embassaments', 'embassaments')
    .text('📈 Gruix de neu', 'snow')
    .row();

  return keyboard;
}

function modelKeyboard(chatId, modelKey) {
  const model = getModel(modelKey);
  const keyboard = new InlineKeyboard();
  let index = 0;

  for (const [key, variable] of Object.entries(VARIABLES)) {
    const available = variable.modes[modelKey] !== undefined;
    const label =
      `${variable.emoji} ${variable.shortName}` +
      (available ? '' : ' (no disp.)');

    keyboard.text(
      label,
      available ? `v:${modelKey}:${key}` : `unavailable:${key}`,
    );

    index += 1;
    if (index % 2 === 0) keyboard.row();
  }

  if (index % 2 !== 0) keyboard.row();

  keyboard
    .text(
      `⏱️ Hora per defecte: +${getDefaultHour(chatId, modelKey)}h`,
      `hours:${modelKey}`,
    )
    .row()
    .text('⬅️ Menú', 'menu')
    .url('🔗 Obre Meteociel', model.pageUrl);

  return keyboard;
}

function hoursKeyboard(modelKey, selectedHour) {
  const model = getModel(modelKey);
  const keyboard = new InlineKeyboard();

  model.hours.forEach((hour, index) => {
    keyboard.text(
      hour === selectedHour ? `✅ +${hour}h` : `+${hour}h`,
      `dh:${modelKey}:${hour}`,
    );
    if ((index + 1) % 4 === 0) keyboard.row();
  });

  if (model.hours.length % 4 !== 0) keyboard.row();
  keyboard.text('⬅️ Tornar', `m:${modelKey}`);

  return keyboard;
}

function imageKeyboard(variable, selectedHour) {
  const model = variable.model;
  const hours = variableHours(model, variable.key);
  const keyboard = new InlineKeyboard();

  hours.forEach((hour, index) => {
    keyboard.text(
      hour === selectedHour ? `✅ +${hour}h` : `+${hour}h`,
      `h:${model.key}:${variable.key}:${hour}`,
    );
    if ((index + 1) % 4 === 0) keyboard.row();
  });

  if (hours.length % 4 !== 0) keyboard.row();
  keyboard
    .text('▶️ Play', `anim:${model.key}:${variable.key}`)
    .text('🎚️ Cursor', `animvideo:${model.key}:${variable.key}`)
    .row()
    .text('⬅️ Variables', `m:${model.key}`)
    .url('🔗 Mapa', model.pageUrlFor(variable.mode, selectedHour));

  return keyboard;
}

function animationKeyboard(variable) {
  const model = variable.model;
  const startHour = animationConfigFor(model, variable.key).startHour;

  return new InlineKeyboard()
    .text('⬇️ Descarrega GIF', `animdoc:${model.key}:${variable.key}`)
    .text('🎚️ Cursor', `animvideo:${model.key}:${variable.key}`)
    .row()
    .text('⬅️ Variables', `m:${model.key}`)
    .url('🔗 Mapa', model.pageUrlFor(variable.mode, startHour));
}

function animationVideoKeyboard(variable) {
  const model = variable.model;
  const startHour = animationConfigFor(model, variable.key).startHour;

  return new InlineKeyboard()
    .text('🔁 Bucle', `anim:${model.key}:${variable.key}`)
    .text('⬇️ Descarrega GIF', `animdoc:${model.key}:${variable.key}`)
    .row()
    .text('⬅️ Variables', `m:${model.key}`)
    .url('🔗 Mapa', model.pageUrlFor(variable.mode, startHour));
}

function snowKeyboard(stations) {
  const keyboard = new InlineKeyboard();

  stations.forEach((station, index) => {
    keyboard.text(station.label, `g:${station.code}`);
    if (index % 2 === 1) keyboard.row();
  });

  if (stations.length % 2 !== 0) keyboard.row();

  keyboard
    .text('⬅️ Menú', 'menu')
    .url('🔗 ICGC', INFOGRUIX_PAGE_URL);

  return keyboard;
}

function snowGraphKeyboard(stations, currentCode) {
  const keyboard = new InlineKeyboard();

  stations.forEach((station, index) => {
    const label =
      station.code === currentCode ? `✅ ${station.label}` : station.label;
    keyboard.text(label, `g:${station.code}`);
    if (index % 2 === 1) keyboard.row();
  });

  if (stations.length % 2 !== 0) keyboard.row();

  keyboard.text('⬅️ Estacions', 'snowmenu').text('🏠 Menú', 'menu');

  return keyboard;
}

// ---------------------------------------------------------------------------
// Textos
// ---------------------------------------------------------------------------

function menuText() {
  return (
    '<b>MeteoBot</b>\n\n' +
    'Tria un model i després la variable que vulguis veure.\n\n' +
    '<i>AROME: +1h a +51h · ECMWF/CEP: +3h a +360h</i>\n\n' +
    '<i>Dades: Meteociel / Météo-France i ECMWF, ICGC i embalses.net</i>'
  );
}

function modelText(chatId, modelKey) {
  const model = getModel(modelKey);
  const capeNote =
    modelKey === 'ecmwf'
      ? '\n\n<i>CAPE no està disponible en aquest model a Meteociel.</i>'
      : '';

  return (
    `<b>${model.emoji} ${escapeHtml(model.name)}</b>\n\n` +
    "Tria una variable i t'enviaré la captura del model a l'hora per defecte " +
    `(<b>+${getDefaultHour(chatId, modelKey)}h</b>).\n\n` +
    `⏱️ ${model.hourRules}\n\n` +
    "Un cop t'arribi la imatge, pots canviar l'hora o veure l'animació amb " +
    '▶️ Play / 🎚️ Cursor.' +
    capeNote
  );
}

function hoursText(modelKey) {
  const model = getModel(modelKey);

  return (
    `<b>⏱️ Hora per defecte · ${model.emoji} ${escapeHtml(model.shortName)}</b>\n\n` +
    "Tria a quina hora vols les imatges quan premis una variable.\n" +
    model.hourRules
  );
}

const HELP_TEXT =
  '<b>MeteoBot · Ajuda</b>\n\n' +
  '<b>Models</b>\n' +
  'Des del menú principal tries <b>AROME 1.3 km</b> o <b>ECMWF/CEP 9 km</b> ' +
  'i després la variable.\n' +
  'AROME: de +1h a +51h.\n' +
  'ECMWF/CEP: de +3h a +360h (cada 3h fins a +144h i cada 6h després; ' +
  'les ratxes de vent, cada 6h).\n\n' +
  '<b>Comandes (AROME)</b>\n' +
  '/pluja [hora] – pluja acumulada (mode 125)\n' +
  '/temp [hora] – temperatura a 2 m\n' +
  '/vent [hora] – ratxes de vent\n' +
  '/nuvols [hora] – núvols\n' +
  '/neu [hora] – neu acumulada\n' +
  '/cape [hora] – MUCAPE\n' +
  '/embassaments – gràfics d\'aigua embalsada (embalses.net)\n' +
  '/gruix – gruix de neu observat (ICGC)\n' +
  '/mapa &lt;mode&gt; [hora] – mapa d\'un mode de Meteociel\n' +
  '/hora [arome|ecmwf] &lt;hora&gt; – canvia l\'hora per defecte\n' +
  '/id – mostra el teu ID de Telegram\n\n' +
  '<b>Animacions</b>\n' +
  'Sota de cada mapa tens <b>▶️ Play</b> (GIF en bucle) i <b>🎚️ Cursor</b> ' +
  '(vídeo amb barra de temps). També pots descarregar el GIF amb ' +
  '<b>⬇️ Descarrega GIF</b>.\n' +
  'A ECMWF/CEP cada fotograma és de 3h fins a +144h i de 6h després.\n\n' +
  '<b>Exemples</b>\n' +
  '/pluja 6\n' +
  '/temp 24\n' +
  '/hora ecmwf 96\n' +
  '/mapa 125 12\n\n' +
  "Les comandes de variables són dreceres d'AROME. Per ECMWF/CEP, fes servir " +
  "els botons del menú. Les hores d'AROME van de 1 a 51; les d'ECMWF de 3 a 360.\n\n" +
  '<i>Dades: Meteociel / Météo-France i ECMWF, embalses.net i ICGC. Bot no oficial.</i>';

const RESERVOIR_CAPTIONS = {
  anual:
    '💧 <b>Embassaments · Catalunya Interna</b>\n' +
    '<i>Dades setmanals: any en curs, dos anys anteriors i mitjana dels últims 10 anys.</i>\n\n' +
    `<a href="${RESERVOIR_PAGE_URL}">embalses.net</a>`,
  historic:
    '📈 <b>Embassaments · Històric</b>\n' +
    '<i>Volum mitjà mensual de les Conques Internes.</i>\n\n' +
    `<a href="${RESERVOIR_PAGE_URL}">embalses.net</a>`,
};

function snowText(info) {
  return (
    '<b>❄️ InfoGruixNEU · ICGC</b>\n\n' +
    'Evolució del gruix de neu mesurat a les estacions nivometeorològiques del Pirineu.\n' +
    `Temporada <b>${escapeHtml(info.seasonLabel)}</b>.\n\n` +
    '<i>El gràfic mostra el gruix mesurat i els percentils 10, 30, 50, 70 i 90 %.</i>\n\n' +
    'Tria una estació:'
  );
}

function snowCaption(info, station) {
  const pageUrl =
    `${INFOGRUIX_PAGE_URL}?t=${encodeURIComponent(info.seasonCode)}` +
    `&e=${encodeURIComponent(station.code)}`;

  return (
    `<b>❄️ Gruix de neu · ${escapeHtml(station.label)}</b>\n` +
    `<i>Temporada ${escapeHtml(info.seasonLabel)} · ICGC</i>\n` +
    `<a href="${escapeHtml(pageUrl)}">📈 Obre InfoGruixNEU</a>`
  );
}

// ---------------------------------------------------------------------------
// Utilitats
// ---------------------------------------------------------------------------

function resolveVariable(key, modelKey = 'arome') {
  const variable = resolveModelVariable(key, modelKey);
  if (variable) {
    return variable;
  }

  if (modelKey !== 'arome') {
    return null;
  }

  const match = /^m(\d{1,3})$/.exec(key);
  if (match) {
    const mode = Number(match[1]);
    if (Number.isInteger(mode) && mode >= 0 && mode <= 199) {
      return {
        key,
        mode,
        name: `Mapa mode ${mode}`,
        shortName: `Mode ${mode}`,
        emoji: '🗺️',
        model: MODELS.arome,
      };
    }
  }

  return null;
}

function parseHour(model, text) {
  const match = String(text ?? '').match(/-?\d+/);
  if (!match) return null;

  const hour = Number(match[0]);
  return isValidHour(model, hour) ? hour : null;
}

function parseVariableHour(model, variableKey, text) {
  const hour = parseHour(model, text);
  return hour !== null && isValidVariableHour(model, variableKey, hour)
    ? hour
    : null;
}

function hourFromCommand(ctx, model) {
  const text = String(ctx.match ?? '').trim();

  if (!text) {
    return { hour: getDefaultHour(ctx.chat.id, model.key) };
  }

  const hour = parseHour(model, text);
  if (hour === null) {
    return {
      error:
        `L'hora ha de ser dins del rang de ${model.shortName}. ` +
        `${model.hourRules} Exemple: /pluja 6`,
    };
  }

  return { hour };
}

function escapeHtml(text) {
  return String(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function formatRunLine(model, runInfo) {
  if (!runInfo?.run) {
    return `<i>${escapeHtml(model.name)} · Meteociel</i>`;
  }

  const run = runInfo.run.replace(' du ', ' · ').replace(/\s+/g, ' ').trim();
  const validTime = runInfo.time
    ? runInfo.time.replace('locale', 'local').trim()
    : null;

  return (
    `<i>${escapeHtml(model.shortName)} · Run ${escapeHtml(run)}` +
    `${validTime ? ` · ${escapeHtml(validTime)}` : ''}</i>`
  );
}

function mapLink(variable, hour) {
  return (
    `<a href="${variable.model.pageUrlFor(variable.mode, hour)}">` +
    '🔗 Obre el mapa interactiu</a>'
  );
}

function buildCaption(variable, hour, runInfo) {
  return [
    `${variable.emoji} <b>${escapeHtml(variable.name)}</b> · +${hour}h`,
    formatRunLine(variable.model, runInfo),
    mapLink(variable, hour),
    '<i>▶️ Play: bucle · 🎚️ Cursor: línia de temps</i>',
  ].join('\n');
}

function animationCaption(variable, animation) {
  const start = animation.startHour;
  const end = animation.endHour;
  const config = animationConfigFor(variable.model, variable.key);

  return [
    `🎞️ <b>Animació · ${escapeHtml(variable.name)}</b>`,
    `<i>+${start}h a +${end}h · bucle automàtic</i>`,
    formatRunLine(variable.model, animation.runInfo),
    `<i>${config.frameGuidance}</i>`,
    '<i>Per aturar-te en un instant, prem 🎚️ Cursor o descarrega el GIF.</i>',
    mapLink(variable, start),
  ].join('\n');
}

function animationVideoCaption(variable, animation) {
  const start = animation.startHour;
  const end = animation.endHour;
  const config = animationConfigFor(variable.model, variable.key);

  return [
    `🎬 <b>Línia de temps · ${escapeHtml(variable.name)}</b>`,
    `<i>+${start}h a +${end}h · arrossega la barra del vídeo</i>`,
    `<i>${config.timelineGuidance}</i>`,
    formatRunLine(variable.model, animation.runInfo),
    mapLink(variable, start),
  ].join('\n');
}

function animationDocumentCaption(variable, animation) {
  const start = animation.startHour;
  const end = animation.endHour;

  return (
    `⬇️ <b>GIF · ${escapeHtml(variable.name)}</b>\n` +
    `<i>Animació +${start}h a +${end}h, fitxer original.</i>`
  );
}

async function editOrIgnore(ctx, text, keyboard) {
  try {
    await ctx.editMessageText(text, {
      parse_mode: 'HTML',
      reply_markup: keyboard,
    });
  } catch (err) {
    const description = String(err?.description ?? err?.message ?? '');
    if (!description.includes('message is not modified')) {
      console.warn(`No he pogut editar el missatge: ${description}`);
    }
  }
}

async function showTextMenu(ctx, text, keyboard) {
  const message = ctx.callbackQuery?.message;

  if (message?.photo || message?.animation || message?.video || message?.document) {
    await ctx.reply(text, {
      parse_mode: 'HTML',
      reply_markup: keyboard,
    });
    return;
  }

  await editOrIgnore(ctx, text, keyboard);
}

// ---------------------------------------------------------------------------
// Enviament de la imatge
// ---------------------------------------------------------------------------

function imageViewKey(model) {
  return model.key === 'arome'
    ? `${VIEW.zoom}_${VIEW.x}_${VIEW.y}_${VIEW.city}_${VIEW.layer}`
    : 'europe';
}

function animationViewKey(model) {
  return model.key === 'arome'
    ? `${VIEW.zoom}_${VIEW.x}_${VIEW.y}_${VIEW.city}_${VIEW.citySize}_${VIEW.layer}`
    : 'europe';
}

async function sendMap(ctx, variable, hour) {
  const chatId = ctx.chat?.id;
  const model = variable.model;
  hour = snapVariableHour(model, variable.key, hour);
  const runInfo = await getRunInfo(model.key, hour);

  if (runInfo.maxHour && hour > runInfo.maxHour) {
    await ctx.reply(
      `El run actual de ${model.shortName} (${runInfo.run ?? 'desconegut'}) ` +
        `només arriba a +${runInfo.maxHour}h. Tria una hora menor o espera ` +
        'el pròxim run.',
    );
    return;
  }

  const cacheFile = path.join(
    CACHE_DIR,
    `${model.key}_${variable.mode}_${hour}_${runInfo.runKey ?? 'latest'}_` +
      `${imageViewKey(model)}.png`,
  );

  let buffer = await readCached(cacheFile);
  const fromCache = Boolean(buffer);

  if (!buffer) {
    try {
      await ctx.replyWithChatAction('upload_photo');
    } catch {
      // Si el xat no ho permet, seguim igualment.
    }

    buffer = await enqueue(async () => {
      // Potser una altra petició ha generat la mateixa imatge mentre esperàvem.
      const generatedMeanwhile = await readCached(cacheFile);
      if (generatedMeanwhile) return generatedMeanwhile;

      return generateMap({
        model: model.key,
        mode: variable.mode,
        hour,
        runKey: runInfo.runKey,
        ...VIEW,
      });
    });

    await mkdir(CACHE_DIR, { recursive: true });
    await writeFile(cacheFile, buffer);
  }

  console.log(
    `[${new Date().toISOString()}] xat=${chatId} usuari=${ctx.from?.id} ` +
      `model=${model.key} mode=${variable.mode} hora=+${hour} ` +
      `${fromCache ? 'cau' : 'generada'}`,
  );

  await ctx.replyWithPhoto(
    new InputFile(buffer, `${model.key}-${variable.mode}-${hour}h.png`),
    {
      caption: buildCaption(variable, hour, runInfo),
      parse_mode: 'HTML',
      reply_markup: imageKeyboard(variable, hour),
    },
  );
}

function animationKey(variable, runKey, endHour) {
  const model = variable.model;
  const config = animationConfigFor(model, variable.key);

  return [
    `${model.key}_anim`,
    variable.mode,
    config.startHour,
    endHour,
    ANIMATION_SPEED,
    animationViewKey(model),
    runKey ?? 'latest',
  ].join('_');
}

async function ensureAnimation(variable) {
  const model = variable.model;
  const config = animationConfigFor(model, variable.key);
  const startHour = config.startHour;
  const runInfo = await getRunInfo(model.key, startHour);
  const endHour = Math.min(
    config.endHour,
    runInfo.maxHour ?? config.endHour,
  );
  const key = animationKey(variable, runInfo.runKey, endHour);
  const gifFile = path.join(CACHE_DIR, `${key}.gif`);

  let gif = await readCached(gifFile);
  const fromCache = Boolean(gif);

  if (!gif) {
    gif = await enqueue(async () => {
      // Potser una altra petició l'ha generada mentre esperàvem.
      const generatedMeanwhile = await readCached(gifFile);
      if (generatedMeanwhile) return generatedMeanwhile;

      const animation = await generateAnimation({
        model: model.key,
        mode: variable.mode,
        startHour,
        endHour,
        step: config.step,
        runKey: runInfo.runKey,
        speed: ANIMATION_SPEED,
        ...VIEW,
      });

      await mkdir(CACHE_DIR, { recursive: true });
      await writeFile(gifFile, animation.buffer);
      return animation.buffer;
    });
  }

  return { gif, gifFile, key, runInfo, fromCache, startHour, endHour };
}

async function ensureAnimationVideo(variable, animation) {
  const model = variable.model;
  const mp4File = path.join(CACHE_DIR, `${animation.key}.mp4`);
  let mp4 = await readCached(mp4File);

  if (!mp4) {
    mp4 = await gifToTimelineVideo(animation.gif, {
      width: model.imageWidth,
      height: model.imageHeight,
      speed: ANIMATION_SPEED,
    });

    await mkdir(CACHE_DIR, { recursive: true });
    await writeFile(mp4File, mp4);
  }

  return mp4;
}

async function sendAnimation(ctx, variable) {
  const model = variable.model;

  try {
    await ctx.replyWithChatAction('upload_video');
  } catch {
    // Si el xat no ho permet, seguim igualment.
  }

  const animation = await ensureAnimation(variable);

  console.log(
    `[${new Date().toISOString()}] xat=${ctx.chat?.id} usuari=${ctx.from?.id} ` +
      `animacio model=${model.key} mode=${variable.mode} ` +
      `${animation.fromCache ? 'cau' : 'generada'}`,
  );

  await ctx.replyWithAnimation(
    new InputFile(
      animation.gif,
      `${model.key}-${variable.mode}-${animation.startHour}-${animation.endHour}h.gif`,
    ),
    {
      caption: animationCaption(variable, animation),
      parse_mode: 'HTML',
      reply_markup: animationKeyboard(variable),
      width: model.imageWidth,
      height: model.imageHeight,
    },
  );
}

async function sendAnimationVideo(ctx, variable) {
  const model = variable.model;

  try {
    await ctx.replyWithChatAction('upload_video');
  } catch {
    // Si el xat no ho permet, seguim igualment.
  }

  const animation = await ensureAnimation(variable);
  const mp4 = await ensureAnimationVideo(variable, animation);

  console.log(
    `[${new Date().toISOString()}] xat=${ctx.chat?.id} usuari=${ctx.from?.id} ` +
      `animacio-video model=${model.key} mode=${variable.mode}`,
  );

  await ctx.replyWithVideo(
    new InputFile(
      mp4,
      `${model.key}-${variable.mode}-${animation.startHour}-${animation.endHour}h.mp4`,
    ),
    {
      caption: animationVideoCaption(variable, animation),
      parse_mode: 'HTML',
      reply_markup: animationVideoKeyboard(variable),
      width: model.imageWidth,
      height: model.imageHeight,
      supports_streaming: true,
    },
  );
}

async function sendAnimationDocument(ctx, variable) {
  const model = variable.model;
  const animation = await ensureAnimation(variable);

  console.log(
    `[${new Date().toISOString()}] xat=${ctx.chat?.id} usuari=${ctx.from?.id} ` +
      `animacio-gif model=${model.key} mode=${variable.mode}`,
  );

  await ctx.replyWithDocument(
    new InputFile(
      animation.gif,
      `${model.key}-${variable.mode}-${animation.startHour}-${animation.endHour}h.gif`,
    ),
    {
      caption: animationDocumentCaption(variable, animation),
      parse_mode: 'HTML',
      reply_markup: animationVideoKeyboard(variable),
    },
  );
}

async function sendReservoirCharts(ctx) {
  try {
    await ctx.replyWithChatAction('upload_photo');
  } catch {
    // Si el xat no ho permet, seguim igualment.
  }

  const charts = await getReservoirCharts();

  console.log(
    `[${new Date().toISOString()}] xat=${ctx.chat?.id} usuari=${ctx.from?.id} embassaments`,
  );

  await ctx.replyWithMediaGroup([
    {
      type: 'photo',
      media: new InputFile(charts.anual, 'embassaments-catalunya-anual.png'),
      caption: RESERVOIR_CAPTIONS.anual,
      parse_mode: 'HTML',
    },
    {
      type: 'photo',
      media: new InputFile(charts.historic, 'embassaments-catalunya-historic.png'),
      caption: RESERVOIR_CAPTIONS.historic,
      parse_mode: 'HTML',
    },
  ]);
}

async function sendSnowGraph(ctx, stationCode) {
  const info = await getInfoGruixData();
  const station = info.stations.find((item) => item.code === stationCode);

  if (!station) {
    throw new Error(`Estació desconeguda: ${stationCode}`);
  }

  const cacheFile = path.join(
    CACHE_DIR,
    `icgc_gruixos_${info.seasonCode}_${station.code}.png`,
  );

  let buffer = await readCached(cacheFile);
  const fromCache = Boolean(buffer);

  if (!buffer) {
    try {
      await ctx.replyWithChatAction('upload_photo');
    } catch {
      // Si el xat no ho permet, seguim igualment.
    }

    const graph = await getSnowGraph(station.code);
    buffer = graph.buffer;

    await mkdir(CACHE_DIR, { recursive: true });
    await writeFile(cacheFile, buffer);
  }

  console.log(
    `[${new Date().toISOString()}] xat=${ctx.chat?.id} usuari=${ctx.from?.id} ` +
      `icgc=gruix estacio=${station.code} ${fromCache ? 'cau' : 'descarregat'}`,
  );

  await ctx.replyWithPhoto(
    new InputFile(buffer, `gruix-${station.code}.png`),
    {
      caption: snowCaption(info, station),
      parse_mode: 'HTML',
      reply_markup: snowGraphKeyboard(info.stations, station.code),
    },
  );
}

// ---------------------------------------------------------------------------
// Bot
// ---------------------------------------------------------------------------

const bot = new Bot(
  BOT_TOKEN,
  process.env.TELEGRAM_API_ROOT
    ? { client: { apiRoot: process.env.TELEGRAM_API_ROOT } }
    : undefined,
);

function userDetails(ctx) {
  const from = ctx.from ?? {};
  const username = from.username ? `@${from.username}` : 'sense @';
  const name =
    [from.first_name, from.last_name].filter(Boolean).join(' ') || 'sense nom';

  return `id=${from.id ?? 'desconegut'} username=${username} nom="${name}"`;
}

// /id ha de funcionar encara que l'usuari no estigui autoritzat.
bot.command('id', async (ctx) => {
  const userId = ctx.from?.id ?? 'desconegut';
  const chatId = ctx.chat?.id ?? 'desconegut';

  console.log(
    `[${new Date().toISOString()}] /id xat=${chatId} usuari=${userDetails(ctx)}`,
  );

  await ctx.reply(
    `ID d'usuari: <code>${userId}</code>\nID del xat: <code>${chatId}</code>`,
    { parse_mode: 'HTML' },
  );
});

// Autorització opcional per ID d'usuari.
bot.use(async (ctx, next) => {
  const userId = ctx.from?.id;

  if (!userId || !RESTRICT_ACCESS || ALLOWED_USER_IDS.has(userId)) {
    return next();
  }

  console.log(
    `[${new Date().toISOString()}] accés denegat xat=${ctx.chat?.id ?? 'desconegut'} ` +
      `usuari=${userDetails(ctx)}`,
  );

  if (ctx.callbackQuery) {
    await ctx
      .answerCallbackQuery({ text: 'No autoritzat', show_alert: true })
      .catch(() => {});
    return;
  }

  if (ctx.chat?.type === 'private') {
    await ctx
      .reply(
        `No autoritzat.\nEl teu ID és <code>${userId}</code>.\n` +
          'Afegeix-lo a ALLOWED_USER_IDS al fitxer .env.',
        { parse_mode: 'HTML' },
      )
      .catch(() => {});
  }
});

// Si el propietari comparteix una targeta de contacte, en traiem l'ID de
// Telegram. El número de telèfon sol no serveix: la Bot API no el pot resoldre.
bot.on('message:contact', async (ctx) => {
  const contact = ctx.message.contact;
  const name =
    [contact.first_name, contact.last_name].filter(Boolean).join(' ') ||
    'el contacte';

  console.log(
    `[${new Date().toISOString()}] contacte xat=${ctx.chat?.id ?? 'desconegut'} ` +
      `usuari=${userDetails(ctx)} contacte="${name}" ` +
      `id=${contact.user_id ?? 'desconegut'}`,
  );

  await ctx.reply(
    contact.user_id
      ? `ID de Telegram de <b>${escapeHtml(name)}</b>: ` +
          `<code>${contact.user_id}</code>\n` +
          'Afegeix-lo a ALLOWED_USER_IDS o passa-me’l.'
      : 'Aquest contacte no té cap ID de Telegram visible. ' +
          'Cal que la persona enviï /id al bot.',
    { parse_mode: 'HTML' },
  );
});

async function startHandler(ctx) {
  await ctx.reply(menuText(), {
    parse_mode: 'HTML',
    reply_markup: mainKeyboard(),
  });
}

for (const command of ['start', 'menu']) {
  bot.command(command, startHandler);
}

bot.command(['ajuda', 'help'], async (ctx) => {
  await ctx.reply(HELP_TEXT, { parse_mode: 'HTML' });
});

bot.command('hora', async (ctx) => {
  const args = String(ctx.match ?? '').trim().split(/\s+/).filter(Boolean);
  let model = MODELS.arome;
  let rawHour = args[0];

  if (args.length >= 2) {
    const candidate = getModel(args[0].toLowerCase());
    if (!candidate) {
      await ctx.reply('Ús: /hora [arome|ecmwf] <hora>\nExemple: /hora ecmwf 96');
      return;
    }
    model = candidate;
    rawHour = args[1];
  }

  const hour = parseHour(model, rawHour);

  if (hour === null) {
    await ctx.reply(
      `Ús: /hora [arome|ecmwf] <hora>\n${model.hourRules}\nExemple: /hora 6`,
    );
    return;
  }

  setDefaultHour(ctx.chat.id, model.key, hour);
  await ctx.reply(`Hora per defecte de ${model.shortName}: +${hour}h.`);
});

bot.command(['embassaments', 'embalses'], sendReservoirCharts);

bot.command(['gruix', 'infogruix'], async (ctx) => {
  const info = await getInfoGruixData();

  await ctx.reply(snowText(info), {
    parse_mode: 'HTML',
    reply_markup: snowKeyboard(info.stations),
  });
});

bot.command('mapa', async (ctx) => {
  const model = MODELS.arome;
  const args = String(ctx.match ?? '').trim().split(/\s+/).filter(Boolean);

  if (args.length === 0) {
    await ctx.reply(
      "Ús: /mapa <mode> [hora]\nExemple: /mapa 125 6\n\n" +
        'Els modes són els números de la pàgina de Meteociel (0-199).',
    );
    return;
  }

  const mode = Number(args[0]);
  if (!Number.isInteger(mode) || mode < 0 || mode > 199) {
    await ctx.reply('El mode ha de ser un número entre 0 i 199. Exemple: /mapa 125 6');
    return;
  }

  let hour = getDefaultHour(ctx.chat.id, model.key);
  if (args[1] !== undefined) {
    const parsed = parseHour(model, args[1]);
    if (parsed === null) {
      await ctx.reply(`L'hora ha de ser dins del rang d'${model.shortName}. ${model.hourRules}`);
      return;
    }
    hour = parsed;
  }

  if (args[1] !== undefined) {
    setDefaultHour(ctx.chat.id, model.key, hour);
  }

  const variable = resolveVariable(`m${mode}`, model.key);
  await sendMap(ctx, variable, hour);
});

for (const [command, key] of Object.entries(COMMAND_ALIASES)) {
  bot.command(command, async (ctx) => {
    const model = MODELS.arome;
    const parsed = hourFromCommand(ctx, model);
    if (parsed.error) {
      await ctx.reply(parsed.error);
      return;
    }

    if (String(ctx.match ?? '').trim()) {
      setDefaultHour(ctx.chat.id, model.key, parsed.hour);
    }

    await sendMap(ctx, resolveVariable(key, model.key), parsed.hour);
  });
}

bot.on('callback_query:data', async (ctx) => {
  const data = ctx.callbackQuery.data;
  const [kind, first, second, third] = data.split(':');
  const chatId = ctx.chat?.id;

  if (!chatId) {
    await ctx.answerCallbackQuery({ text: 'No puc identificar el xat' }).catch(() => {});
    return;
  }

  if (kind === 'm') {
    const model = getModel(first);

    if (!model) {
      await ctx.answerCallbackQuery({ text: 'Model desconegut' }).catch(() => {});
      return;
    }

    await ctx.answerCallbackQuery().catch(() => {});
    await showTextMenu(
      ctx,
      modelText(chatId, model.key),
      modelKeyboard(chatId, model.key),
    );
    return;
  }

  if (kind === 'unavailable') {
    const variable = VARIABLES[first];
    await ctx
      .answerCallbackQuery({
        text: `${variable?.name ?? 'Aquesta variable'} no està disponible en aquest model a Meteociel.`,
        show_alert: true,
      })
      .catch(() => {});
    return;
  }

  if (kind === 'embassaments') {
    await ctx.answerCallbackQuery().catch(() => {});
    await sendReservoirCharts(ctx);
    return;
  }

  if (kind === 'snow' || kind === 'snowmenu') {
    await ctx.answerCallbackQuery().catch(() => {});
    const info = await getInfoGruixData();
    await showTextMenu(ctx, snowText(info), snowKeyboard(info.stations));
    return;
  }

  if (kind === 'g') {
    await ctx.answerCallbackQuery({ text: 'Carregant el gràfic...' }).catch(() => {});

    try {
      await sendSnowGraph(ctx, first);
    } catch (err) {
      console.error(`No he pogut enviar el gràfic de ${first}:`, err);
      await ctx
        .reply('No he pogut obtenir aquest gràfic. Torna-ho a provar d\'aquí a un moment.')
        .catch(() => {});
    }
    return;
  }

  if (kind === 'anim' || kind === 'animvideo' || kind === 'animdoc') {
    const variable = resolveVariable(second, first);

    if (!variable) {
      await ctx.answerCallbackQuery({ text: 'Opció desconeguda' }).catch(() => {});
      return;
    }

    const toast =
      kind === 'animvideo'
        ? 'Generant el vídeo amb la línia de temps...'
        : kind === 'animdoc'
          ? 'Preparant el GIF...'
          : 'Generant l\'animació...';

    await ctx.answerCallbackQuery({ text: toast }).catch(() => {});

    try {
      if (kind === 'anim') {
        await sendAnimation(ctx, variable);
      } else if (kind === 'animvideo') {
        await sendAnimationVideo(ctx, variable);
      } else {
        await sendAnimationDocument(ctx, variable);
      }
    } catch (err) {
      console.error(
        `No he pogut generar l'animació de ${variable.model.key}/${variable.key}:`,
        err,
      );
      await ctx
        .reply(
          'No he pogut generar l\'animació. Torna-ho a provar d\'aquí a un moment.',
        )
        .catch(() => {});
    }
    return;
  }

  if (kind === 'v') {
    const variable = resolveVariable(second, first);

    if (!variable) {
      await ctx.answerCallbackQuery({ text: 'Opció desconeguda' }).catch(() => {});
      return;
    }

    await ctx.answerCallbackQuery().catch(() => {});
    await sendMap(ctx, variable, getDefaultHour(chatId, first));
    return;
  }

  if (kind === 'h') {
    const model = getModel(first);
    const variable = model ? resolveVariable(second, model.key) : null;
    const hour =
      model && variable ? parseVariableHour(model, variable.key, third) : null;

    if (!model || !variable || hour === null) {
      await ctx.answerCallbackQuery({ text: 'Opció desconeguda' }).catch(() => {});
      return;
    }

    setDefaultHour(chatId, model.key, hour);
    await ctx.answerCallbackQuery({ text: `+${hour}h` }).catch(() => {});
    await sendMap(ctx, variable, hour);
    return;
  }

  if (kind === 'dh') {
    const model = getModel(first);
    const hour = model ? parseHour(model, second) : null;

    if (!model || hour === null) {
      await ctx.answerCallbackQuery({ text: 'Hora incorrecta' }).catch(() => {});
      return;
    }

    setDefaultHour(chatId, model.key, hour);
    await ctx
      .answerCallbackQuery({ text: `Hora per defecte: +${hour}h` })
      .catch(() => {});
    await editOrIgnore(
      ctx,
      modelText(chatId, model.key),
      modelKeyboard(chatId, model.key),
    );
    return;
  }

  if (kind === 'hours') {
    const model = getModel(first);

    if (!model) {
      await ctx.answerCallbackQuery({ text: 'Model desconegut' }).catch(() => {});
      return;
    }

    await ctx.answerCallbackQuery().catch(() => {});
    await editOrIgnore(
      ctx,
      hoursText(model.key),
      hoursKeyboard(model.key, getDefaultHour(chatId, model.key)),
    );
    return;
  }

  if (kind === 'menu') {
    await ctx.answerCallbackQuery().catch(() => {});
    await showTextMenu(ctx, menuText(), mainKeyboard());
    return;
  }

  await ctx.answerCallbackQuery({ text: 'Opció desconeguda' }).catch(() => {});
});

bot.catch(async (err) => {
  const ctx = err.ctx;
  console.error(`Error en l'update ${ctx?.update?.update_id}:`, err.error);

  try {
    await ctx.reply('Ups, hi ha hagut un error. Torna-ho a provar d\'aquí a un moment.');
  } catch {
    // Si no es pot respondre, no fem res més.
  }
});

async function main() {
  await loadState();
  await pruneCache();

  try {
    await bot.api.setMyCommands([
      { command: 'start', description: 'Menú principal' },
      { command: 'pluja', description: 'Pluja acumulada (AROME)' },
      { command: 'temp', description: 'Temperatura a 2 m (AROME)' },
      { command: 'vent', description: 'Ratxes de vent (AROME)' },
      { command: 'nuvols', description: 'Núvols (AROME)' },
      { command: 'neu', description: 'Neu acumulada (AROME)' },
      { command: 'cape', description: 'MUCAPE (AROME)' },
      { command: 'embassaments', description: 'Aigua embalsada a Catalunya' },
      { command: 'gruix', description: 'Gruix de neu observat (ICGC)' },
      { command: 'mapa', description: 'Mapa d\'un mode d\'AROME' },
      { command: 'hora', description: 'Hora per defecte (AROME/ECMWF)' },
      { command: 'ajuda', description: 'Ajuda' },
      { command: 'id', description: 'Mostra el teu ID' },
    ]);
  } catch (err) {
    console.warn(`No he pogut configurar la llista de comandes: ${err.message}`);
  }

  const pruneTimer = setInterval(pruneCache, 6 * 60 * 60 * 1000);
  pruneTimer.unref();

  console.log('MeteoBot en marxa. Prem Ctrl+C per aturar-lo.');

  process.once('SIGINT', () => {
    console.log('Aturant MeteoBot...');
    bot.stop();
  });
  process.once('SIGTERM', () => {
    console.log('Aturant MeteoBot...');
    bot.stop();
  });

  await bot.start({
    drop_pending_updates: true,
    onStart: (info) => console.log(`Bot @${info.username} connectat.`),
  });
}

main().catch((err) => {
  console.error(`No he pogut arrencar el bot: ${err.message}`);
  process.exit(1);
});

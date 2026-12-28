// Configuració dels models de Meteociel que ofereix el bot.

function aromeValidHour(hour) {
  return Number.isInteger(hour) && hour >= 1 && hour <= 51;
}

function ecmwfValidHour(hour) {
  if (!Number.isInteger(hour) || hour < 3 || hour > 360) return false;
  return hour <= 144 ? hour % 3 === 0 : hour % 6 === 0;
}

function nearest(hour, values) {
  return values.reduce(
    (best, value) =>
      Math.abs(value - hour) < Math.abs(best - hour) ? value : best,
    values[0],
  );
}

function aromeSnapHour(hour) {
  const value = Number.isFinite(hour) ? Math.round(hour) : 1;
  return Math.min(51, Math.max(1, value));
}

function ecmwfSnapHour(hour) {
  const value = Number.isFinite(hour) ? Math.round(hour) : 3;
  if (value <= 3) return 3;
  if (value >= 360) return 360;

  const values = [];
  for (let h = 3; h <= 144; h += 3) values.push(h);
  for (let h = 150; h <= 360; h += 6) values.push(h);
  return nearest(value, values);
}

export const MODELS = {
  arome: {
    key: 'arome',
    name: 'AROME 1.3 km',
    shortName: 'AROME',
    emoji: '🇫🇷',
    pageUrl: 'https://www.meteociel.fr/modeles/aromezoom.php',
    infoUrl: 'https://www.meteociel.fr/modeles/aromezoom.php?mode=125',
    minHour: 1,
    maxHour: 51,
    hours: [1, 3, 6, 12, 24, 36, 48],
    defaultHour: 1,
    hourRules: 'De +1h a +51h (qualsevol hora sencera).',
    isValidHour: aromeValidHour,
    snapHour: aromeSnapHour,
    imageWidth: 768,
    imageHeight: 768,
    animation: {
      startHour: 1,
      endHour: 48,
      frameGuidance: 'Un fotograma per hora.',
      timelineGuidance: 'Cada segon és una hora de predicció.',
    },
    pageUrlFor: (mode) =>
      `https://www.meteociel.fr/modeles/aromezoom.php?mode=${mode}`,
  },
  ecmwf: {
    key: 'ecmwf',
    name: 'ECMWF/CEP 9 km',
    shortName: 'ECMWF',
    emoji: '🇪🇺',
    pageUrl: 'https://www.meteociel.fr/modeles/ecmwf_ctrl.php',
    infoUrl: 'https://www.meteociel.fr/modeles/ecmwf_ctrl.php?mode=0&ech=6',
    minHour: 3,
    maxHour: 360,
    hours: [
      3, 6, 12, 24, 48, 72, 96, 120, 144, 168, 192, 240, 288, 336, 360,
    ],
    defaultHour: 3,
    hourRules:
      'De +3h a +360h: cada 3h fins a +144h i cada 6h després. ' +
      'Les ratxes de vent només estan disponibles cada 6h.',
    isValidHour: ecmwfValidHour,
    snapHour: ecmwfSnapHour,
    imageWidth: 768,
    imageHeight: 512,
    animation: {
      startHour: 3,
      endHour: 360,
      step: 3,
      frameGuidance:
        'Un fotograma cada 3h fins a +144h i cada 6h després.',
      timelineGuidance:
        'Cada segon és un fotograma: pas de 3h fins a +144h i de 6h després.',
    },
    pageUrlFor: (mode, hour) =>
      `https://www.meteociel.fr/modeles/ecmwf_ctrl.php?ech=${hour}&mode=${mode}&carte=0`,
  },
};

export const VARIABLES = {
  pluja: {
    name: 'Pluja acumulada',
    shortName: 'Pluja',
    emoji: '🌧️',
    modes: { arome: 125, ecmwf: 25 },
  },
  temp: {
    name: 'Temperatura 2 m',
    shortName: 'Temperatura',
    emoji: '🌡️',
    modes: { arome: 0, ecmwf: 9 },
  },
  vent: {
    name: 'Ratxes de vent',
    shortName: 'Ratxes',
    emoji: '💨',
    modes: { arome: 11, ecmwf: 27 },
  },
  nuvols: {
    name: 'Núvols',
    shortName: 'Núvols',
    emoji: '☁️',
    modes: { arome: 38, ecmwf: 35 },
  },
  neu: {
    name: 'Neu acumulada',
    shortName: 'Neu',
    emoji: '❄️',
    modes: { arome: 45, ecmwf: 33 },
  },
  cape: {
    name: 'MUCAPE',
    shortName: 'CAPE',
    emoji: '⛈️',
    modes: { arome: 28 },
  },
};

export function getModel(key) {
  return MODELS[key] ?? null;
}

export function resolveVariable(key, modelKey) {
  const variable = VARIABLES[key];
  const model = MODELS[modelKey];
  const mode = variable?.modes?.[modelKey];

  if (!variable || !model || mode === undefined) {
    return null;
  }

  return {
    key,
    ...variable,
    mode,
    model,
  };
}

export function snapHour(model, hour) {
  return model.snapHour(hour);
}

export function isValidHour(model, hour) {
  return model.isValidHour(hour);
}

export function variableHours(model, variableKey) {
  if (model.key === 'ecmwf' && variableKey === 'vent') {
    // Meteociel només publica les ratxes d'ECMWF cada 6h.
    return model.hours.filter((hour) => hour % 6 === 0);
  }

  return model.hours;
}

export function isValidVariableHour(model, variableKey, hour) {
  if (model.key === 'ecmwf' && variableKey === 'vent') {
    return Number.isInteger(hour) && hour >= 6 && hour <= 360 && hour % 6 === 0;
  }

  return isValidHour(model, hour);
}

export function snapVariableHour(model, variableKey, hour) {
  if (isValidVariableHour(model, variableKey, hour)) {
    return hour;
  }

  return nearest(hour, variableHours(model, variableKey));
}

export function animationConfigFor(model, variableKey) {
  if (model.key === 'ecmwf' && variableKey === 'vent') {
    return {
      ...model.animation,
      startHour: 6,
      step: 6,
      frameGuidance: 'Un fotograma cada 6h.',
      timelineGuidance: 'Cada segon és un fotograma de 6h.',
    };
  }

  return model.animation;
}

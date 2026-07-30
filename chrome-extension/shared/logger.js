(() => {
  const g = globalThis;
  g.SMA = g.SMA || {};

  const LEVELS = /** @type {const} */ ({
    silent: 0,
    error: 1,
    warn: 2,
    info: 3,
    debug: 4
  });

  const state = {
    level: LEVELS.info,
    prefix: '[SMA]'
  };

  function pickConsole(level) {
    if (level <= LEVELS.error) return console.error.bind(console);
    if (level <= LEVELS.warn) return console.warn.bind(console);
    if (level <= LEVELS.info) return console.log.bind(console);
    return console.debug ? console.debug.bind(console) : console.log.bind(console);
  }

  function log(level, ...args) {
    if (state.level === LEVELS.silent) return;
    if (level > state.level) return;
    pickConsole(level)(state.prefix, ...args);
  }

  g.SMA.logger = {
    LEVELS,
    setLevel: (levelName) => {
      const next = LEVELS[levelName] ?? LEVELS.info;
      state.level = next;
    },
    setPrefix: (prefix) => {
      state.prefix = prefix || '[SMA]';
    },
    error: (...args) => log(LEVELS.error, ...args),
    warn: (...args) => log(LEVELS.warn, ...args),
    info: (...args) => log(LEVELS.info, ...args),
    debug: (...args) => log(LEVELS.debug, ...args)
  };
})();


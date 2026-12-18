// Telemetry sampler for the TELEMETRY panel of the Neon Deck page.
//
// It reads the machine counters (CPU clock, frames), the TOS system variables (phystop,
// membot, memtop, the screen address, the 200 Hz timer, the drives) and the TOS header
// (version, date, PAL or NTSC), and derives rates from two samples (js/deck/deck_logic.js).
// It only reads: it never writes to the machine. The panel calls sample() on every frame;
// sample() sends at most one request every SAMPLE_MS.
(function () {
  "use strict";

  const M = window.PCE_STDeckMachine;
  const Logic = window.PCE_STDeckLogic;
  const SAMPLE_MS = 250;
  const HISTORY = 120;                 // 30 s at SAMPLE_MS
  const CLOCK_MHZ = 8;                 // the ST's 68000 clock (the core counts 8 000 000 a second)
  const HEADER_LENGTH = 0x20;

  const data = {
    online: false,
    mhz: 0,
    speedPct: 0,
    fps: 0,
    tickHz: 0,
    mem: null,
    os: null,
    heap: null,
    history: [],
  };
  let previous = null;
  let lastRequest = 0;
  let pending = false;
  let headerAt = -1;                   // the sysbase the TOS header was read from

  function smooth(old, value) {
    return old ? old * 0.5 + value * 0.5 : value;
  }

  function hostHeap() {
    const mem = window.performance && window.performance.memory;
    if (!mem || !mem.jsHeapSizeLimit) return null;
    return { used: mem.usedJSHeapSize, limit: mem.jsHeapSizeLimit };
  }

  function update(counters, bytes, now) {
    const mem = Logic.readSystemVariables(bytes, M.state.ramKB * 1024);
    const sample = { t: now, clock: counters.clock, frames: counters.frames, ticks: mem.hz200 };
    const rates = Logic.rateStep(previous, sample);
    if (rates) {
      data.mhz = smooth(data.mhz, rates.mhz);
      data.fps = smooth(data.fps, rates.fps);
      data.tickHz = smooth(data.tickHz, mem.valid ? rates.tickHz : 0);
      data.speedPct = (data.mhz / CLOCK_MHZ) * 100;
      data.history.push(data.speedPct);
      if (data.history.length > HISTORY) data.history.shift();
    }
    previous = sample;
    data.mem = mem;
    data.online = true;
  }

  // The TOS header is read again only when sysbase changes (another ROM).
  function readHeader(app, mem) {
    if (!mem || !mem.valid || mem.sysbase === headerAt) return Promise.resolve();
    const at = mem.sysbase;
    return app.readMemory(at, HEADER_LENGTH).then(function (bytes) {
      headerAt = at;
      data.os = Logic.readOsHeader(bytes);
    });
  }

  function sample() {
    const now = performance.now();
    data.heap = hostHeap();
    const app = M.app();
    if (!app || !app.isReady()) {
      data.online = false;
      return data;
    }
    if (pending || now - lastRequest < SAMPLE_MS) return data;
    pending = true;
    lastRequest = now;
    Promise.all([app.getCounters(), app.readMemory(Logic.READ_START, Logic.READ_LENGTH)]).then(function (results) {
      const counters = results[0];
      const bytes = results[1];
      if (counters && counters.ready && bytes && bytes.length >= Logic.READ_LENGTH) update(counters, bytes, performance.now());
      return readHeader(app, data.mem);
    }).catch(function () {
      data.online = false;
    }).finally(function () {
      pending = false;
    });
    return data;
  }

  window.PCE_STDeckTelemetry = {
    HISTORY: HISTORY,
    CLOCK_MHZ: CLOCK_MHZ,
    sample: sample,
  };
})();

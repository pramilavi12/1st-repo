'use strict';

/* ============================================================
   CHRONOGRID — Pomodoro state engine
   ============================================================ */

const RING_CIRCUMFERENCE = 2 * Math.PI * 140; // matches r=140 in SVG

const els = {
  body: document.body,
  timeDisplay: document.getElementById('timeDisplay'),
  statusLabel: document.getElementById('statusLabel'),
  roundLabel: document.getElementById('roundLabel'),
  ringProgress: document.getElementById('ringProgress'),

  startPauseBtn: document.getElementById('startPauseBtn'),
  startPauseLabel: document.getElementById('startPauseLabel'),
  skipBtn: document.getElementById('skipBtn'),
  resetBtn: document.getElementById('resetBtn'),

  modeBtns: Array.from(document.querySelectorAll('[data-mode-btn]')),

  settingsToggle: document.getElementById('settingsToggle'),
  settingsPanel: document.getElementById('settingsPanel'),
  applySettings: document.getElementById('applySettings'),
  inputFocus: document.getElementById('inputFocus'),
  inputShort: document.getElementById('inputShort'),
  inputLong: document.getElementById('inputLong'),
  inputCycles: document.getElementById('inputCycles'),

  metricCycles: document.getElementById('metricCycles'),
  metricFocusTime: document.getElementById('metricFocusTime'),
  metricEfficiency: document.getElementById('metricEfficiency'),
  efficiencyBar: document.getElementById('efficiencyBar'),

  logList: document.getElementById('logList'),
};

const MODE_META = {
  focus:  { label: 'Focus Session',   statusMode: 'focus' },
  short:  { label: 'Short Break',     statusMode: 'short' },
  long:   { label: 'Long Break',      statusMode: 'long'  },
};

const state = {
  durations: { focus: 25, short: 5, long: 15 }, // minutes
  cyclesPerRound: 4,

  mode: 'focus',
  remaining: 25 * 60,      // seconds left in current session
  totalSeconds: 25 * 60,   // full length of current session (for ring math)
  isRunning: false,
  timerId: null,

  cycleInRound: 1,         // which focus slot we're on within the round (1-indexed)
  cyclesCompleted: 0,      // focus sessions fully completed (lifetime, this page load)
  totalFocusSeconds: 0,    // accumulated completed focus time
  focusStarted: 0,         // focus sessions started
  focusFinished: 0,        // focus sessions finished without being skipped
};

/* ============================================================
   Audio synthesis — retro cyberpunk alert beep (Web Audio API)
   ============================================================ */
let audioCtx = null;

function getAudioCtx(){
  if (!audioCtx){
    const Ctx = window.AudioContext || window.webkitAudioContext;
    audioCtx = new Ctx();
  }
  return audioCtx;
}

function playAlertTone(){
  try{
    const ctx = getAudioCtx();
    if (ctx.state === 'suspended') ctx.resume();

    const notes = [880, 660, 880, 1320]; // a short arpeggiated system-alert phrase
    const noteLength = 0.11;
    const gap = 0.02;

    notes.forEach((freq, i) => {
      const start = ctx.currentTime + i * (noteLength + gap);

      const osc = ctx.createOscillator();
      osc.type = 'square';
      osc.frequency.setValueAtTime(freq, start);

      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(0.18, start + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + noteLength);

      osc.connect(gain).connect(ctx.destination);
      osc.start(start);
      osc.stop(start + noteLength + 0.02);
    });
  } catch(err){
    // Web Audio unavailable — fail silently, UI alert still shows.
    console.warn('Audio alert unavailable:', err);
  }
}

/* ============================================================
   Rendering
   ============================================================ */

function formatTime(totalSeconds){
  const m = Math.floor(totalSeconds / 60).toString().padStart(2, '0');
  const s = Math.floor(totalSeconds % 60).toString().padStart(2, '0');
  return `${m}:${s}`;
}

function renderTime(){
  els.timeDisplay.textContent = formatTime(state.remaining);

  const progressFraction = state.totalSeconds > 0
    ? (state.totalSeconds - state.remaining) / state.totalSeconds
    : 0;
  const offset = RING_CIRCUMFERENCE * (1 - progressFraction);
  els.ringProgress.style.strokeDashoffset = offset.toFixed(2);

  document.title = `${formatTime(state.remaining)} · ${MODE_META[state.mode].label} — CHRONOGRID`;
}

function renderMode(){
  els.body.dataset.mode = state.mode;
  els.statusLabel.textContent = MODE_META[state.mode].label;

  els.modeBtns.forEach(btn => {
    const active = btn.dataset.modeBtn === state.mode;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-selected', String(active));
  });

  els.roundLabel.textContent = state.mode === 'focus'
    ? `Round ${state.cycleInRound} / ${state.cyclesPerRound}`
    : `Recovery Slot`;
}

function renderControls(){
  els.startPauseLabel.textContent = state.isRunning ? 'Pause' : (state.remaining === state.totalSeconds ? 'Initiate' : 'Resume');
  els.startPauseBtn.classList.toggle('is-running', state.isRunning);
}

function renderMetrics(){
  els.metricCycles.textContent = `${state.cyclesCompleted}/${state.cyclesPerRound}`;

  const h = Math.floor(state.totalFocusSeconds / 3600).toString().padStart(2, '0');
  const m = Math.floor((state.totalFocusSeconds % 3600) / 60).toString().padStart(2, '0');
  els.metricFocusTime.textContent = `${h}h ${m}m`;

  const efficiency = state.focusStarted === 0
    ? 100
    : Math.round((state.focusFinished / state.focusStarted) * 100);
  els.metricEfficiency.textContent = `${efficiency}%`;
  els.efficiencyBar.style.width = `${efficiency}%`;
}

function renderAll(){
  renderTime();
  renderMode();
  renderControls();
  renderMetrics();
}

function logEvent(message){
  const now = new Date();
  const stamp = now.toTimeString().slice(0, 8);
  const li = document.createElement('li');
  li.className = 'log__entry';
  li.innerHTML = `<span class="log__time">${stamp}</span>${message}`;
  els.logList.prepend(li);

  // Keep the log from growing unbounded
  while (els.logList.children.length > 30){
    els.logList.removeChild(els.logList.lastChild);
  }
}

/* ============================================================
   Timer control
   ============================================================ */

function setMode(mode, { resetRemaining = true } = {}){
  state.mode = mode;
  const minutes = state.durations[mode];
  state.totalSeconds = minutes * 60;
  if (resetRemaining) state.remaining = state.totalSeconds;
  renderAll();
}

function tick(){
  state.remaining -= 1;

  if (state.mode === 'focus'){
    state.totalFocusSeconds += 1;
  }

  if (state.remaining <= 0){
    completeSession();
    return;
  }
  renderTime();
  renderMetrics();
}

function startTimer(){
  if (state.isRunning) return;

  // Unlock / warm up audio context on first user gesture
  getAudioCtx();

  if (state.mode === 'focus' && state.remaining === state.totalSeconds){
    state.focusStarted += 1;
  }

  state.isRunning = true;
  state.timerId = setInterval(tick, 1000);
  renderControls();
  logEvent(`${MODE_META[state.mode].label} engaged.`);
}

function pauseTimer(){
  if (!state.isRunning) return;
  state.isRunning = false;
  clearInterval(state.timerId);
  state.timerId = null;
  renderControls();
  logEvent('Timer paused.');
}

function toggleStartPause(){
  if (state.isRunning) pauseTimer();
  else startTimer();
}

function resetTimer(){
  pauseTimer();
  state.remaining = state.totalSeconds;
  renderAll();
  logEvent('Session reset to full duration.');
}

function skipSession(){
  const wasFocus = state.mode === 'focus';
  pauseTimer();
  if (wasFocus && state.remaining > 0){
    // A skipped, unfinished focus session counts against efficiency.
    // (focusStarted was only incremented if the session had begun.)
  }
  advanceToNextMode({ skipped: true });
  logEvent('Session skipped by operator.');
}

function completeSession(){
  pauseTimer();
  playAlertTone();

  if (state.mode === 'focus'){
    state.focusFinished += 1;
    state.cyclesCompleted += 1;
    logEvent(`Focus block complete. Cycle ${state.cyclesCompleted} logged.`);
  } else {
    logEvent(`${MODE_META[state.mode].label} complete. Systems recharged.`);
  }

  advanceToNextMode({ skipped: false });
}

function advanceToNextMode({ skipped }){
  if (state.mode === 'focus'){
    const roundFull = state.cycleInRound >= state.cyclesPerRound;
    const nextMode = roundFull ? 'long' : 'short';
    if (roundFull) state.cycleInRound = 1; else state.cycleInRound += 1;
    setMode(nextMode);
  } else {
    // any break -> back to focus
    setMode('focus');
  }
  renderAll();
}

/* ============================================================
   Settings / session customizer
   ============================================================ */

function applySettings(){
  const focusMin = clampInt(els.inputFocus.value, 1, 180, state.durations.focus);
  const shortMin = clampInt(els.inputShort.value, 1, 60, state.durations.short);
  const longMin  = clampInt(els.inputLong.value, 1, 90, state.durations.long);
  const cycles   = clampInt(els.inputCycles.value, 2, 8, state.cyclesPerRound);

  state.durations.focus = focusMin;
  state.durations.short = shortMin;
  state.durations.long = longMin;
  state.cyclesPerRound = cycles;

  els.inputFocus.value = focusMin;
  els.inputShort.value = shortMin;
  els.inputLong.value = longMin;
  els.inputCycles.value = cycles;

  if (state.cycleInRound > cycles) state.cycleInRound = 1;

  pauseTimer();
  setMode(state.mode); // reload current mode's duration
  renderMetrics();
  logEvent('Configuration updated: durations recalibrated.');
}

function clampInt(value, min, max, fallback){
  const n = parseInt(value, 10);
  if (Number.isNaN(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/* ============================================================
   Event wiring
   ============================================================ */

els.startPauseBtn.addEventListener('click', toggleStartPause);
els.resetBtn.addEventListener('click', resetTimer);
els.skipBtn.addEventListener('click', skipSession);

els.modeBtns.forEach(btn => {
  btn.addEventListener('click', () => {
    const mode = btn.dataset.modeBtn;
    if (mode === state.mode) return;
    pauseTimer();
    setMode(mode);
    logEvent(`Manual override: switched to ${MODE_META[mode].label}.`);
  });
});

els.settingsToggle.addEventListener('click', () => {
  const isHidden = els.settingsPanel.hasAttribute('hidden');
  if (isHidden){
    els.settingsPanel.removeAttribute('hidden');
    els.settingsToggle.setAttribute('aria-expanded', 'true');
  } else {
    els.settingsPanel.setAttribute('hidden', '');
    els.settingsToggle.setAttribute('aria-expanded', 'false');
  }
});

els.applySettings.addEventListener('click', applySettings);

/* ============================================================
   Init
   ============================================================ */

function init(){
  els.ringProgress.style.strokeDasharray = `${RING_CIRCUMFERENCE}`;
  setMode('focus');
  renderAll();
}

init();

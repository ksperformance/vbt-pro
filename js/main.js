import { RepDetector, Session, setSummary, velocityLoss, meanPower, peakPower, DEFAULT_DETECTION } from './analysis.js';
import { BleSensor, DemoSensor, bluetoothAvailable } from './sensor.js';
import { METRICS, MAX_TILES, RING_METRICS, EXERCISES, fmt, loadSettings, saveSettings, batteryPercent } from './settings.js';
import {
  loadAthletes, addAthlete, deleteAthlete, athleteName, loadHistory, saveWorkout, updateWorkout, deleteWorkout,
  getWorkout, workoutsOf, workoutTotals, workoutCsv,
} from './history.js';
import { PRESET_ZONES, SLIDER_MAX, zoneStatus, ringFraction, percentInZone, formatRange } from './zones.js';
import {
  PROGRESS_METRICS, TREND_LABELS, loadVelocityProfile, exerciseSessions, exerciseLoads, mainLoad, trend, exerciseOverview,
  workoutByExercise, workoutMinutes,
} from './progress.js';
import { initSync, signIn, signOutUser, syncNow, onSyncState, state as syncState } from './sync.js';
import { eccOf } from './settings.js';
import { $, esc, icon, initials, formatDate, ring, barChart, lineChart, sparkline, colChart, lvChart } from './ui.js';

let settings = loadSettings();
let sensor = null;
let session = null;
let detector = null;
let battery = null;
let wakeLock = null;

// ============================================================ navigation
// Each tab keeps its own stack of screens, so switching tabs mid-workout and back lands where you were.

const TAB_ROOTS = { home: 'home', training: 'setup', zones: 'zones', athletes: 'athletes', settings: 'settings' };
const stacks = Object.fromEntries(Object.entries(TAB_ROOTS).map(([tab, root]) => [tab, [root]]));
let currentTab = 'home';
const renderers = {};

function showScreen(name) {
  document.querySelectorAll('main > .screen').forEach((s) => (s.hidden = s.id !== name));
  renderers[name]?.();
  window.scrollTo(0, 0);
}

function go(name) {
  stacks[currentTab].push(name);
  showScreen(name);
}

function back() {
  const stack = stacks[currentTab];
  if (stack.length > 1) stack.pop();
  showScreen(stack[stack.length - 1]);
}

function switchTab(tab) {
  cancelCountdown();
  currentTab = tab;
  showScreen(stacks[tab][stacks[tab].length - 1]);
}

document.querySelectorAll('[data-back], [data-home]').forEach((b) => {
  b.innerHTML = `${icon('back')} ${b.hasAttribute('data-home') ? 'Ekran główny' : 'Wróć'}`;
  b.addEventListener('click', b.hasAttribute('data-home') ? () => switchTab('home') : back);
});
document.querySelectorAll('[data-go]').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.go)));
document.querySelectorAll('[data-icon]').forEach((el) => (el.innerHTML = icon(el.dataset.icon, 34)));
$('open-settings').innerHTML = icon('settings', 24);
$('open-settings').addEventListener('click', () => switchTab('settings'));
$('open-zones').addEventListener('click', () => go('zones'));

// ============================================================ zones

const allZones = () => settings.zones ?? PRESET_ZONES;
// 'custom' is the from-to range set with the two sliders in the set sheet.
const activeZone = () => (settings.activeZoneId === 'custom' ? settings.customZone : allZones().find((z) => z.id === settings.activeZoneId)) ?? null;
const zoneSnapshot = (z) => (z ? { id: z.id, name: z.name, min: z.min, max: z.max } : null);

// ============================================================ training: setup

renderers.setup = () => {
  renderAthletePickers();
  $('resume').hidden = $('disconnect').hidden = !sensor;
  $('connect').hidden = !!sensor || !bluetoothAvailable();
  $('demo').hidden = !!sensor;
  $('setup-exercise').textContent = settings.exercise || '–';
  $('setup-load').textContent = settings.load ? `${fmt(settings.load, settings.load % 1 ? 1 : 0)} kg` : '–';
  $('setup-zone').textContent = activeZone()?.name ?? 'Brak';
};

$('setup-card').addEventListener('click', openSheet);

// Slow, controlled lowering moves the bar more gently than a concentric push, so eccentric mode
// accepts slower phases (still above bar wobble).
const ECC_DETECTION = { startVelocity: 80, minPeakVelocity: 120 };
function applyDetection() {
  if (!detector) return;
  Object.assign(detector.opts, DEFAULT_DETECTION, settings.phaseMode === 'ecc' ? ECC_DETECTION : {});
}
const ECC_TILES = ['eccPeak', 'brakingTime', 'brakingDecel'];
const DECEL_TILES = ['entryVelocity', 'brakingTime', 'brakingDistance'];

function newSession() {
  session = new Session({
    setGapSeconds: settings.setGapSeconds,
    direction: settings.direction,
    measure: settings.phaseMode,
    newSetInfo: () => ({
      mode: settings.phaseMode,
      athleteId: settings.athleteId,
      exercise: settings.exercise,
      load: settings.load,
      zone: zoneSnapshot(activeZone()),
      targetReps: settings.repsOn ? settings.repsTarget : null,
      lossLimit: settings.lossOn ? settings.lossWarnPercent : null,
    }),
  });
  measuringSince = null;
}

function openLive() {
  stacks.training = ['live'];
  switchTab('training');
  keepScreenOn();
}

// The sensor stays connected between workouts; only the workout is new.
$('resume').addEventListener('click', () => {
  newSession();
  openLive();
});

$('disconnect').addEventListener('click', async () => {
  await sensor?.disconnect();
  sensor = null;
  battery = null;
  wakeLock?.release().catch(() => {});
  wakeLock = null;
  renderSensorInfo();
  renderers.setup();
});

async function start(source) {
  $('connect-error').hidden = true;
  sensor = source;
  newSession();
  detector = new RepDetector(onPhase);
  applyDetection();
  sensor.addEventListener('state', renderConnection);
  sensor.addEventListener('battery', (e) => {
    battery = e.detail;
    renderSensorInfo();
  });
  sensor.addEventListener('samples', (e) => e.detail.forEach((s) => detector.push(s)));
  try {
    await sensor.connect();
  } catch (err) {
    sensor = null;
    session = null;
    if (err.name !== 'NotFoundError') {
      // NotFoundError = user closed the device picker
      $('connect-error').textContent = `Nie udało się połączyć: ${err.message}`;
      $('connect-error').hidden = false;
    }
    return;
  }
  openLive();
}

$('connect').addEventListener('click', () => start(new BleSensor()));
$('demo').addEventListener('click', () => start(new DemoSensor()));

function renderConnection() {
  if (!sensor) return;
  const labels = { connecting: 'Łączenie…', connected: 'Połączono', reconnecting: 'Utracono połączenie, łączę ponownie…', disconnected: 'Rozłączono' };
  $('conn-text').textContent = labels[sensor.state] ?? '';
  $('conn').classList.toggle('warn', sensor.state !== 'connected');
  renderSensorInfo();
}

function renderSensorInfo() {
  $('sensor-name').textContent = sensor?.name || '–';
  $('sensor-battery').textContent = battery ? `${fmt(battery, 2)} V (ok. ${batteryPercent(battery)}%)` : '–';
}

async function keepScreenOn() {
  try {
    wakeLock = await navigator.wakeLock?.request('screen');
  } catch {
    wakeLock = null;
  }
}

document.addEventListener('visibilitychange', () => {
  // The browser drops the wake lock whenever the page is hidden.
  if (document.visibilityState === 'visible' && sensor) keepScreenOn();
});

// ============================================================ training: live

function onPhase(phase) {
  // Sets are split on wall-clock gaps, so time spent disconnected still counts as rest.
  phase.startTime = performance.now() / 1000 - phase.duration;
  // Only movement started after the countdown counts; unracking and setting up are ignored.
  if (measuringSince === null || phase.startTime < measuringSince) return;
  showAccepted(session.addPhase(phase));
}

function showAccepted(accepted) {
  if (!accepted.length) return;
  for (const { set, rep } of accepted) {
    const best = Math.max(...set.reps.map((r) => r.meanVelocity));
    rep.velocityLoss = velocityLoss(best, rep.meanVelocity);
  }
  const last = accepted[accepted.length - 1];
  if (isWarn(last.rep)) warn();
  // Planned number of reps reached.
  if (accepted.some(({ set }) => set.targetReps && set.reps.length === set.targetReps)) {
    tone(1320, 0.5);
    if (settings.vibrate) navigator.vibrate?.([200, 100, 200]);
  }
  if (!$('live').hidden) renderLive({ flash: true });
}

const isWarn = (rep) => rep.phase !== 'ecc' && settings.lossOn && rep.velocityLoss * 100 >= settings.lossWarnPercent;

let audio = null;
function warn() {
  if (settings.vibrate) navigator.vibrate?.(250);
  if (settings.beep) {
    audio ??= new AudioContext();
    const osc = audio.createOscillator();
    const gain = audio.createGain();
    osc.frequency.value = 880;
    gain.gain.setValueAtTime(0.3, audio.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + 0.3);
    osc.connect(gain).connect(audio.destination);
    osc.start();
    osc.stop(audio.currentTime + 0.3);
  }
}

/** Colour class of a rep: zone position when a zone is set, otherwise the velocity-loss warning. */
const repClass = (rep, zone) => (zone ? zoneStatus(zone, rep.meanVelocity) : isWarn(rep) ? 'warn' : '');

const isVelocityMetric = (metric) => metric === 'meanVelocity' || metric === 'peakVelocity';

const loadText = (load) => (load ?`${fmt(load, load % 1 ? 1 : 0)} kg` : '–');

function renderLive({ flash = false } = {}) {
  if (!session) return;
  renderConnection();
  // After "Nowa seria" the next set exists only once its first rep arrives; show it empty until then.
  const set = session.startNextSet ? null : session.currentSet;
  const reps = set?.reps ?? [];
  const last = reps[reps.length - 1];
  const zone = set ? set.zone : zoneSnapshot(activeZone());
  const setNumber = set ? set.number : session.sets.length + 1;

  const mode = set ? set.mode ?? 'con' : settings.phaseMode;
  const eccLive = mode !== 'con';
  const decelLive = mode === 'decel';
  renderAthletePickers();
  $('live-who').textContent = `Ćwiczenie i ciężar: ${loadText(set ? set.load : settings.load)}`;
  renderControls();
  $('live-exercise').textContent = `${(set ? set.exercise : settings.exercise) || 'Trening'}${decelLive ? ' · hamowanie' : eccLive ? ' · ekscentryka' : ''}`;
  const target = set ? set.targetReps : settings.repsOn ? settings.repsTarget : null;
  const limit = eccLive ? null : set ? set.lossLimit : settings.lossOn ? settings.lossWarnPercent : null;
  $('live-progress').textContent = `Seria ${setNumber} | Powt. ${reps.length}${target ? ` / ${target}` : ''}${limit ? ` | Limit spadku ${limit}%` : ''}`;

  // ---- ring
  const metric = decelLive ? 'brakingDecel' : eccLive ? 'eccDuration' : settings.ringMetric;
  let value = '–';
  let unit = 'm/s';
  let fraction = 0;
  let status = null;
  if (metric === 'zonePercent') {
    unit = '%';
    if (zone && reps.length) {
      const p = percentInZone(zone, reps);
      value = fmt(p * 100, 0);
      fraction = p;
      status = 'in';
    } else if (!zone) {
      unit = 'wybierz strefę';
    }
  } else {
    const m = METRICS[metric];
    unit = m.needsLoad && !(set ?? settings).load ? 'podaj ciężar' : m.unit;
    if (last) {
      value = m.format(last, set);
      // Zones are velocities, so only velocity fills the ring against the zone; the others against the set's best.
      fraction = isVelocityMetric(metric)
        ? ringFraction(zone, m.value(last, set))
        : m.value(last, set) / (Math.max(...reps.map((r) => m.value(r, set))) || 1);
      status = eccLive ? 'in' : zone ? zoneStatus(zone, last.meanVelocity) : isWarn(last) ? 'below' : null;
    }
  }
  const tickAt = zone && isVelocityMetric(metric) ? zone.min / zone.max : null;
  $('ring').innerHTML = ring({ fraction, status, tickAt });
  $('ring-label').textContent = RING_METRICS[metric].short;
  $('ring-value').textContent = value;
  $('ring-unit').textContent = unit;
  $('ring-zone').textContent = decelLive ? (last ? `${fmt((last.brakingDecel ?? 0) / 9.81, 1)} g · czas zatrzymania ${fmt(last.brakingTime ?? 0, 2)} s` : 'Trening hamowania') : eccLive ? 'Trening ekscentryczny' : zone ? `${zone.name} · ${formatRange(zone, fmt)}` : 'Bez strefy prędkości';
  if (flash) {
    $('ring-value').classList.remove('flash');
    void $('ring-value').offsetWidth;
    $('ring-value').classList.add('flash');
  }

  // ---- stats under the ring
  $('tiles').innerHTML = (decelLive ? DECEL_TILES : eccLive ? ECC_TILES : settings.tiles)
    .map((key) => {
      const m = METRICS[key];
      const warnClass = key === 'velocityLoss' && last && isWarn(last) ? ' warn' : '';
      return `<div class="stat">${icon(m.icon, 22)}<span class="v${warnClass}">${last ? m.format(last, set) : '–'}<small>${m.unit}</small></span></div>`;
    })
    .join('');

  // ---- set card
  const avg = reps.length ? reps.reduce((a, r) => a + r.meanVelocity, 0) / reps.length : null;
  const max = reps.length ? Math.max(...reps.map((r) => r.peakVelocity)) : null;
  $('set-avg').textContent = `ŚR: ${avg === null ? '–' : fmt(avg, 2)} m/s`;
  $('set-max').textContent = `MAX: ${max === null ? '–' : fmt(max, 2)} m/s`;
  $('reps').innerHTML = decelLive ? decelRows(reps) : eccLive ? eccRows(reps) : repRows(reps, zone);
  $('waiting').hidden = reps.length > 0;
  $('waiting').textContent = measuringSince === null ? 'Naciśnij Start, żeby mierzyć.' : 'Czekam na pierwsze powtórzenie…';
  $('reps-wrap').scrollTop = $('reps-wrap').scrollHeight;
}
renderers.live = () => renderLive();

function repRows(reps, zone) {
  const top = Math.max(...reps.map((r) => r.meanVelocity), zone?.max ?? 0, 0.0001);
  return reps
    .map((r, i) => {
      const width = Math.max(4, (r.meanVelocity / top) * 100);
      return `<li class="${repClass(r, zone)}" data-rep="${i}" title="Kliknij, żeby usunąć"><span class="n">POWT. ${i + 1}</span><span class="track"><span class="fill" style="width:${width}%"></span></span><span class="v">${fmt(r.meanVelocity, 2)} m/s</span></li>`;
    })
    .join('');
}

function decelRows(reps) {
  const top = Math.max(...reps.map((r) => r.brakingDecel ?? 0), 0.0001);
  return reps
    .map((r, i) => `<li class="in" data-rep="${i}" title="Kliknij, żeby usunąć"><span class="n">POWT. ${i + 1}</span><span class="track"><span class="fill" style="width:${Math.max(4, ((r.brakingDecel ?? 0) / top) * 100)}%"></span></span><span class="v">${fmt(r.brakingDecel ?? 0, 1)} m/s² · ${fmt(r.brakingTime ?? 0, 2)} s</span></li>`)
    .join('');
}

function eccRows(reps) {
  const top = Math.max(...reps.map((r) => r.duration), 0.0001);
  return reps
    .map((r, i) => `<li class="in" data-rep="${i}" title="Kliknij, żeby usunąć"><span class="n">POWT. ${i + 1}</span><span class="track"><span class="fill" style="width:${Math.max(4, (r.duration / top) * 100)}%"></span></span><span class="v">${fmt(r.duration, 2)} s · ${fmt(r.brakingDecel ?? 0, 1)} m/s²</span></li>`)
    .join('');
}

$('live-who').addEventListener('click', openSheet);

// ---- delete a rep the sensor counted by mistake (an extra movement, re-racking the bar)

const confirmRepDelete = (i, rep) => confirm(`Usunąć powtórzenie ${i + 1} (${fmt(rep.meanVelocity, 2)} m/s)?`);

/** Velocity loss of each rep against the set's fastest one, after the set changed. */
function recomputeLoss(set) {
  const best = Math.max(...set.reps.map((r) => r.meanVelocity));
  for (const r of set.reps) r.velocityLoss = velocityLoss(best, r.meanVelocity);
}

$('reps').addEventListener('click', (e) => {
  const li = e.target.closest('[data-rep]');
  const set = session && !session.startNextSet ? session.currentSet : null;
  if (!li || !set) return;
  const i = +li.dataset.rep;
  if (!confirmRepDelete(i, set.reps[i])) return;
  set.reps.splice(i, 1);
  if (set.reps.length) recomputeLoss(set);
  else {
    // Nothing left: drop the set; the next rep starts it again.
    session.sets.pop();
    session.startNextSet = true;
  }
  renderLive();
});

// ---- start with countdown, save the set

let measuringSince = null; // seconds (performance clock); null = not measuring
let countdownTimer = null;
let setsAtStart = 0;

function renderControls() {
  const measuring = measuringSince !== null;
  $('start-set').hidden = measuring;
  $('save-set').hidden = !measuring;
  $('delay-row').hidden = measuring;
  $('finish').disabled = measuring;
  $('live-who').disabled = measuring;
  document.querySelectorAll('#live .athlete-pick').forEach((el) => (el.disabled = measuring));
  document.querySelectorAll('[data-delay]').forEach((b) => b.setAttribute('aria-checked', +b.dataset.delay === settings.countdownSeconds));
}

function tone(frequency, seconds) {
  if (!audio) return;
  const osc = audio.createOscillator();
  const gain = audio.createGain();
  osc.frequency.value = frequency;
  gain.gain.setValueAtTime(0.3, audio.currentTime);
  gain.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + seconds);
  osc.connect(gain).connect(audio.destination);
  osc.start();
  osc.stop(audio.currentTime + seconds);
}

function cancelCountdown() {
  clearInterval(countdownTimer);
  countdownTimer = null;
  $('countdown').hidden = true;
}

$('start-set').addEventListener('click', () => {
  // Created on a tap, otherwise the browser keeps it muted.
  audio ??= new AudioContext();
  audio.resume();
  const end = performance.now() + settings.countdownSeconds * 1000;
  let shown = null;
  const tick = () => {
    const left = Math.ceil((end - performance.now()) / 1000);
    if (left <= 0) {
      cancelCountdown();
      session.newSet();
      setsAtStart = session.sets.length;
      measuringSince = performance.now() / 1000;
      tone(1320, 0.5);
      if (settings.vibrate) navigator.vibrate?.(400);
      renderLive();
    } else if (left !== shown) {
      shown = left;
      $('countdown-value').textContent = left;
      tone(660, 0.15);
    }
  };
  $('countdown').hidden = false;
  tick();
  countdownTimer = setInterval(tick, 100);
});

$('countdown-cancel').addEventListener('click', cancelCountdown);

$('save-set').addEventListener('click', () => {
  showAccepted(session.newSet());
  measuringSince = null;
  renderLive();
  showSetDone(session.sets.slice(setsAtStart));
});

function showSetDone(sets) {
  $('set-done-body').innerHTML = sets.length
    ? sets.map((set) => {
        if (set.mode === 'decel') return `<div class="done-set"><div class="display-sm">Seria ${set.number} zapisana</div>${decelBlock(set)}</div>`;
        const s = setSummary(set);
        const line = (label, value) => `<div class="summary-line"><span class="muted">${label}</span><span class="num">${value}</span></div>`;
        const over = set.lossLimit && s.velocityLoss * 100 >= set.lossLimit;
        return `<div class="done-set">
          <div class="display-sm">Seria ${set.number} zapisana</div>
          ${line('Powtórzenia', `${s.reps}${set.targetReps ? ` / ${set.targetReps}` : ''}`)}
          ${line('Prędkość średnia', `${fmt(s.avgMean, 2)} m/s`)}
          ${line('Najszybsze powtórzenie', `${fmt(s.bestMean, 2)} m/s`)}
          ${line('Prędkość max', `${fmt(s.peak, 2)} m/s`)}
          ${set.load ? line('Moc średnia', `${fmt(meanPower({ meanVelocity: s.avgMean }, set.load), 0)} W`) : ''}
          ${(() => {
            const es = set.reps.map(eccOf).filter((e) => e && e.brakingTime !== undefined);
            if (!es.length) return '';
            const avg = (k) => es.reduce((a, e) => a + e[k], 0) / es.length;
            return line('Śr. czas zejścia', `${fmt(avg('duration'), 2)} s`) + line('Śr. hamowanie', `${fmt(avg('brakingTime'), 2)} s · ${fmt(avg('brakingDecel'), 1)} m/s²`);
          })()}
          ${set.lossLimit && (set.mode ?? 'con') === 'con' ? line(`Spadek prędkości (limit ${set.lossLimit}%)`, `<span class="${over ? 'over' : ''}">${fmt(Math.max(0, s.velocityLoss) * 100, 0)}%</span>`) : ''}
        </div>`;
      }).join('')
    : '<p class="center">Nie zarejestrowano żadnego powtórzenia.</p>';
  $('set-done').hidden = false;
}
const closeSetDone = () => ($('set-done').hidden = true);
$('set-done-close').addEventListener('click', closeSetDone);

$('delay').addEventListener('click', (e) => {
  const b = e.target.closest('[data-delay]');
  if (!b) return;
  settings.countdownSeconds = +b.dataset.delay;
  saveSettings(settings);
  renderControls();
});

// ---- athlete picker at the top of the training screens

function renderAthletePickers() {
  const options = [
    `<option value="">Bez zawodnika</option>`,
    ...loadAthletes().map((a) => `<option value="${esc(a.id)}">${esc(a.name)}</option>`),
    `<option value="__new">+ Nowy zawodnik…</option>`,
  ].join('');
  document.querySelectorAll('.athlete-pick').forEach((el) => {
    el.innerHTML = options;
    el.value = settings.athleteId ?? '';
  });
}

document.querySelectorAll('.athlete-pick').forEach((el) => el.addEventListener('change', () => {
  let id = el.value || null;
  if (id === '__new') {
    const name = prompt('Imię i nazwisko zawodnika')?.trim();
    id = name ? addAthlete(name).id : settings.athleteId;
  }
  if (id !== settings.athleteId) {
    settings.athleteId = id;
    saveSettings(settings);
    if (session) showAccepted(session.newSet());
  }
  renderers[stacks[currentTab][stacks[currentTab].length - 1]]?.();
}));

$('finish').addEventListener('click', async () => {
  if (session.sets.some((s) => s.reps.length) && !confirm('Zakończyć trening i zapisać wyniki?')) return;
  session.closeSet();
  measuringSince = null;
  const sets = session.sets.filter((s) => s.reps.length);
  session = null;
  stacks.training = ['setup'];

  // One workout per athlete: a coach can alternate athletes within one session.
  const byAthlete = new Map();
  for (const set of sets) {
    const key = set.athleteId ?? null;
    if (!byAthlete.has(key)) byAthlete.set(key, []);
    byAthlete.get(key).push(set);
  }
  let lastSaved = null;
  for (const [athleteId, athleteSets] of byAthlete) {
    lastSaved = saveWorkout({ athleteId, sets: athleteSets.map((s, i) => ({ ...s, number: i + 1 })) });
  }
  if (lastSaved) {
    stacks.training.push('summary');
    summaryId = lastSaved.id;
  }
  switchTab('training');
});

// ============================================================ set sheet (athlete / exercise / load)

function openSheet() {
  const used = loadHistory().flatMap((w) => w.sets.map((s) => s.exercise)).filter(Boolean);
  $('exercise-list').innerHTML = [...new Set([...used, ...EXERCISES])].map((e) => `<option value="${esc(e)}">`).join('');
  $('sheet-exercise').value = settings.exercise;
  $('sheet-load').value = settings.load || '';
  const midSet = session && !session.startNextSet && session.currentSet?.reps.length;
  $('sheet-note').textContent = midSet ? 'Zmiana zacznie nową serię.' : '';
  sheetPhase = settings.phaseMode;
  showPhase();
  $('sheet-reps-on').checked = settings.repsOn;
  $('sheet-reps').value = settings.repsTarget;
  $('sheet-loss-on').checked = settings.lossOn;
  $('sheet-loss').value = settings.lossWarnPercent;
  showTargets();
  const zone = activeZone();
  pickedZone = zone ? { ...zone } : null;
  showSheetZone();
  $('sheet').hidden = false;
}

// Zone chosen in the sheet: a ready one, or a custom from-to range; null = none.
let pickedZone = null;

function showSheetZone() {
  const z = pickedZone;
  $('sheet-zone-name').textContent = z ? `${z.name} · ${formatRange(z, fmt)}` : 'Brak';
  $('sheet-zones').innerHTML = [{ id: '', name: 'Brak' }, ...allZones()]
    .map((c) => `<button type="button" data-pick="${esc(c.id)}" aria-pressed="${c.id === (z?.id ?? '')}">${esc(c.name)}${c.id ? `<small>${formatRange(c, fmt)}</small>` : ''}</button>`)
    .join('');
  const min = z?.min ?? 0;
  const max = z?.max ?? SLIDER_MAX;
  $('sheet-min').value = min;
  $('sheet-max').value = max;
  $('sheet-zone-fill').style.left = `${(min / SLIDER_MAX) * 100}%`;
  $('sheet-zone-fill').style.right = `${100 - (max / SLIDER_MAX) * 100}%`;
}

$('sheet-zones').addEventListener('click', (e) => {
  const b = e.target.closest('[data-pick]');
  if (!b) return;
  const zone = allZones().find((z) => z.id === b.dataset.pick);
  pickedZone = zone ? { ...zone } : null;
  showSheetZone();
});

for (const which of ['min', 'max']) {
  $(`sheet-${which}`).addEventListener('input', (e) => {
    let min = +$('sheet-min').value;
    let max = +$('sheet-max').value;
    // The slider being dragged stops short of the other one.
    if (which === 'min') min = Math.min(+e.target.value, round2(max - MIN_WIDTH));
    else max = Math.max(+e.target.value, round2(min + MIN_WIDTH));
    pickedZone = { id: 'custom', name: 'Własny zakres', min: round2(min), max: round2(max) };
    showSheetZone();
  });
}

const closeSheet = () => ($('sheet').hidden = true);
$('sheet-cancel').addEventListener('click', closeSheet);
$('sheet').addEventListener('click', (e) => e.target === $('sheet') && closeSheet());

let sheetPhase = 'con';
const PHASE_NOTES = {
  con: '',
  ecc: 'Trening ekscentryczny: liczy zejścia. Mierzy czas zejścia i hamowanie przed zmianą kierunku.',
  decel: 'Trening hamowania (drop catch, zeskoki, lądowania): liczy szybkie ruchy w dół i mierzy, jak szybko zostały zatrzymane. Jako masę wpisz to, co hamuje: ciężar sztangi przy drop catchu albo masę ciała przy zeskokach (czujnik na pasie). Wtedy aplikacja policzy też siłę i moc absorpcji.',
};
function showPhase() {
  document.querySelectorAll('[data-phase]').forEach((b) => b.setAttribute('aria-checked', b.dataset.phase === sheetPhase));
  $('sheet-phase-note').textContent = PHASE_NOTES[sheetPhase];
  $('sheet-phase-note').hidden = sheetPhase === 'con';
  $('sheet-load-label').textContent = sheetPhase === 'decel' ? 'Masa, która hamuje [kg]' : 'Ciężar [kg]';
}
$('sheet-phase').addEventListener('click', (e) => {
  const b = e.target.closest('[data-phase]');
  if (!b) return;
  sheetPhase = b.dataset.phase;
  showPhase();
});

function showTargets() {
  $('sheet-reps-row').hidden = !$('sheet-reps-on').checked;
  $('sheet-loss-row').hidden = !$('sheet-loss-on').checked;
}
$('sheet-reps-on').addEventListener('change', showTargets);
$('sheet-loss-on').addEventListener('change', showTargets);

// A tap changes the value by one step; holding repeats, and for the load speeds up to 10 kg jumps.
document.querySelectorAll('[data-step]').forEach((b) => {
  const input = $(b.dataset.for);
  const step = +b.dataset.step;
  b.innerHTML = icon(step > 0 ? 'plus' : 'minus');
  const bump = (by) => {
    const v = (+input.value || 0) + by;
    input.value = Math.min(+input.max, Math.max(+input.min, v));
  };
  let timer = null;
  const stop = () => clearTimeout(timer);
  b.addEventListener('pointerdown', (e) => {
    if (e.button) return;
    stop();
    bump(step);
    let count = 0;
    const repeat = () => {
      const fast = input.id === 'sheet-load' && ++count > 6;
      bump(fast ? Math.sign(step) * 10 : step);
      timer = setTimeout(repeat, fast ? 180 : 140);
    };
    timer = setTimeout(repeat, 450);
  });
  for (const type of ['pointerup', 'pointerleave', 'pointercancel']) b.addEventListener(type, stop);
  b.addEventListener('contextmenu', (e) => e.preventDefault());
  // Keyboard activation has no pointer events.
  b.addEventListener('click', (e) => e.detail === 0 && bump(step));
});

$('sheet-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const next = {
    exercise: $('sheet-exercise').value.trim(),
    load: Math.max(0, Math.round((+$('sheet-load').value || 0) * 2) / 2),
  };
  const changed = next.exercise !== settings.exercise || next.load !== settings.load;
  const targets = {
    repsOn: $('sheet-reps-on').checked,
    repsTarget: Math.round(clamp(+$('sheet-reps').value || 5, 1, 100, 5)),
    lossOn: $('sheet-loss-on').checked,
    lossWarnPercent: clamp(+$('sheet-loss').value || 20, 5, 60, 20),
  };
  Object.assign(settings, targets);
  const phaseChanged = sheetPhase !== settings.phaseMode;
  settings.phaseMode = sheetPhase;
  applyDetection();
  if (session) session.opts.measure = sheetPhase;
  // The set in progress was measured in the other phase: close it, the next rep starts a new one.
  if (phaseChanged && session && !session.startNextSet && session.currentSet?.reps.length) showAccepted(session.newSet());
  if (session && !session.startNextSet && session.currentSet) {
    session.currentSet.targetReps = targets.repsOn ? targets.repsTarget : null;
    session.currentSet.lossLimit = targets.lossOn ? targets.lossWarnPercent : null;
  }
  const zoneId = pickedZone?.id ?? null;
  const zoneChanged = JSON.stringify(zoneSnapshot(pickedZone)) !== JSON.stringify(zoneSnapshot(activeZone()));
  if (zoneId === 'custom') settings.customZone = pickedZone;
  Object.assign(settings, next, { activeZoneId: zoneId });
  saveSettings(settings);
  if (zoneChanged && session && !session.startNextSet && session.currentSet) session.currentSet.zone = zoneSnapshot(activeZone());
  closeSheet();
  // A new load or exercise is a new set.
  if (changed && session && !session.startNextSet && session.currentSet?.reps.length) showAccepted(session.newSet());
  renderers[stacks[currentTab][stacks[currentTab].length - 1]]?.();
});

// ============================================================ summary

let summaryId = null;

renderers.summary = () => {
  const workout = getWorkout(summaryId);
  if (!workout) return back();
  const name = athleteName(workout.athleteId);
  $('summary-title').textContent = name ? `Zawodnik: ${name}` : 'Podsumowanie';
  $('summary-date').textContent = formatDate(workout.date, { weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });
  renderIntel(workout);
  $('summary-sets').innerHTML = workout.sets.map((set, i) => setBlock(set, i)).join('');
  $('summary-comment').value = workout.comment ?? '';
  renderApprove(workout);
};

/** Workout at a glance, per exercise (coach's "session intel"); set details follow below. */
function renderIntel(workout) {
  const groups = workoutByExercise(workout);
  const minutes = workoutMinutes(workout);
  const duration = minutes === null ? '–' : minutes >= 60 ? `${Math.floor(minutes / 60)} h ${minutes % 60} min` : `${minutes} min`;
  $('summary-intel').innerHTML = `<div class="intel">
    <div class="display-sm">ĆWICZENIA</div>
    ${groups.map((g) => `<div class="intel-row">
      <span class="name">${esc(g.exercise || 'Bez nazwy')}</span><span class="num">${fmt(g.avg, 2)} m/s</span>
      <span class="muted">${g.sets.length} ${plural(g.sets.length, 'seria', 'serie', 'serii')} · ${g.reps} powt.${g.loads.length ? ` · ${g.loads.map(loadText).join(', ')}` : ''}</span><span class="muted">średnia</span>
    </div>`).join('')}
    <div class="intel-foot"><span>Czas treningu: <b>${duration}</b></span><span id="intel-status" class="${workout.approved ? 'approved' : ''}">${workout.approved ? 'Zatwierdzony' : 'Niezatwierdzony'}</span></div>
  </div>`;
}

function setBlock(set, index) {
  const s = setSummary(set);
  const zone = set.zone;
  const title = [set.exercise, set.load ? loadText(set.load) : null].filter(Boolean).map(esc).join(' · ');
  const rows = set.reps
    .map((r, i) => `<tr data-rep="${i}" title="Kliknij, żeby usunąć"><td>${i + 1}</td><td class="${zone ? zoneStatus(zone, r.meanVelocity) : ''}">${fmt(r.meanVelocity, 2)}</td><td>${fmt(r.peakVelocity, 2)}</td><td>${fmt(r.timeToPeak * 1000, 0)}</td></tr>`)
    .join('');
  const eccTitle = set.mode === 'decel' ? ' · hamowanie' : set.mode === 'ecc' ? ' · ekscentryka' : '';
  return `<div class="card set-block" data-set="${index}">
    <div class="head"><span class="display-sm">Seria ${set.number}${title ? ` · ${title}` : ''}${eccTitle}</span><span class="muted">${s.reps} powt.</span></div>
    ${zone ? `<div class="muted">Strefa: ${esc(zone.name)} ${formatRange(zone, fmt)}</div>` : ''}
    ${barChart(set.reps.map((r) => r.meanVelocity), { zone, statusOf: (v) => (zone ? zoneStatus(zone, v) : '') })}
    <p class="muted hint">Kliknij powtórzenie na wykresie lub w tabeli, żeby je usunąć.</p>
    <table class="reps-table">
      <thead><tr><th>Powt.</th><th>Średnia m/s</th><th>Max m/s</th><th>Do max ms</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
    ${set.mode === 'decel' ? decelBlock(set) : eccBlock(set)}
    <div class="summary-line"><span class="muted">Średnia serii</span><span class="num">${fmt(s.avgMean, 2)} m/s</span></div>
    <div class="summary-line"><span class="muted">Spadek prędkości</span><span class="num">${s.velocityLoss > 0 ? '-' : ''}${fmt(s.velocityLoss * 100, 0)}%</span></div>
    ${set.load ? `<div class="summary-line"><span class="muted">Moc średnia</span><span class="num">${fmt(meanPower({ meanVelocity: s.avgMean }, set.load), 0)} W</span></div>
    <div class="summary-line"><span class="muted">Moc max</span><span class="num">${fmt(Math.max(...set.reps.map((r) => peakPower(r, set.load))), 0)} W</span></div>` : ''}
  </div>`;
}

$('summary-sets').addEventListener('click', (e) => {
  const target = e.target.closest('[data-rep]');
  const block = e.target.closest('[data-set]');
  if (!target || !block) return;
  const workout = getWorkout(summaryId);
  const si = +block.dataset.set;
  const ri = +target.dataset.rep;
  if (!confirmRepDelete(ri, workout.sets[si].reps[ri])) return;
  $('tip').hidden = true;
  const sets = workout.sets
    .map((s, i) => (i === si ? { ...s, reps: s.reps.filter((_, j) => j !== ri) } : s))
    .filter((s) => s.reps.length)
    .map((s, i) => ({ ...s, number: i + 1 }));
  sets.forEach(recomputeLoss);
  if (!sets.length) {
    if (!confirm('To było ostatnie powtórzenie. Usunąć cały trening?')) return;
    deleteWorkout(summaryId);
    back();
    return;
  }
  updateWorkout(summaryId, { sets });
  renderers.summary();
});

/**
 * Deceleration training (drop catch, drop landings): how fast the movement was stopped. Force and absorbed
 * power need the braking mass (the set's load: bar for a drop catch, body mass for landings).
 */
function decelBlock(set) {
  const rows = set.reps.map((r, i) => [i, r]).filter(([, r]) => r.brakingTime !== undefined);
  if (!rows.length) return '';
  const m = set.load || 0;
  const avg = (k) => rows.reduce((a, [, r]) => a + r[k], 0) / rows.length;
  const max = (k) => Math.max(...rows.map(([, r]) => r[k]));
  const best = rows.reduce((a, b) => (b[1].brakingDecel > a[1].brakingDecel ? b : a));
  const G = 9.81;
  const line = (label, value) => `<div class="summary-line"><span class="muted">${label}</span><span class="num">${value}</span></div>`;
  return `<div class="ecc-block">
    <div class="display-sm">HAMOWANIE</div>
    <table class="reps-table ecc-table">
      <thead><tr><th>Powt.</th><th>Wejście m/s</th><th>Czas s</th><th>Droga cm</th><th>Śr. m/s²</th><th>Max g</th></tr></thead>
      <tbody>${rows.map(([i, r]) => `<tr data-rep="${i}"><td>${i + 1}</td><td>${fmt(r.peakVelocity, 2)}</td><td>${fmt(r.brakingTime, 2)}</td><td>${fmt(r.brakingDistance, 0)}</td><td>${fmt(r.brakingDecel, 1)}</td><td>${fmt(r.peakBrakingDecel / G, 1)}</td></tr>`).join('')}</tbody>
    </table>
    ${line('Śr. prędkość wejścia', `${fmt(avg('peakVelocity'), 2)} m/s`)}
    ${line('Śr. czas zatrzymania', `${fmt(avg('brakingTime'), 2)} s · ${fmt(avg('brakingDistance'), 0)} cm`)}
    ${line('Śr. opóźnienie', `${fmt(avg('brakingDecel'), 1)} m/s² (${fmt(avg('brakingDecel') / G, 1)} g)`)}
    ${line('Najlepsze hamowanie', `powt. ${best[0] + 1}: ${fmt(best[1].brakingDecel, 1)} m/s² w ${fmt(best[1].brakingTime, 2)} s`)}
    ${m ? line('Siła hamowania śr. / max', `${fmt(m * (G + avg('brakingDecel')), 0)} / ${fmt(m * (G + max('peakBrakingDecel')), 0)} N`)
      + line('Moc absorpcji max', `${fmt(m * max('brakingPowerPerKg'), 0)} W`) : line('Siła i moc absorpcji', 'wpisz masę w ustawieniach serii')}
  </div>`;
}

/** Lowering phase of each rep: duration, top speed, and how the bar was braked before turning around. */
function eccBlock(set) {
  const rows = set.reps.map((r, i) => [i, eccOf(r)]).filter(([, e]) => e && e.brakingTime !== undefined);
  if (!rows.length) return '';
  const avg = (k) => rows.reduce((a, [, e]) => a + e[k], 0) / rows.length;
  return `<div class="ecc-block">
    <div class="display-sm">EKSCENTRYKA (ZEJŚCIE)</div>
    <table class="reps-table ecc-table">
      <thead><tr><th>Powt.</th><th>Zejście s</th><th>Max m/s</th><th>Hamow. s</th><th>Hamow. m/s²</th></tr></thead>
      <tbody>${rows.map(([i, e]) => `<tr data-rep="${i}"><td>${i + 1}</td><td>${fmt(e.duration, 2)}</td><td>${fmt(e.peakVelocity, 2)}</td><td>${fmt(e.brakingTime, 2)}</td><td>${fmt(e.brakingDecel, 1)}</td></tr>`).join('')}</tbody>
    </table>
    <div class="summary-line"><span class="muted">Śr. czas zejścia</span><span class="num">${fmt(avg('duration'), 2)} s</span></div>
    <div class="summary-line"><span class="muted">Śr. czas hamowania</span><span class="num">${fmt(avg('brakingTime'), 2)} s (${fmt(avg('brakingDistance'), 0)} cm)</span></div>
    <div class="summary-line"><span class="muted">Śr. siła hamowania</span><span class="num">${fmt(avg('brakingDecel'), 1)} m/s² · max ${fmt(Math.max(...rows.map(([, e]) => e.peakBrakingDecel)), 1)}</span></div>
  </div>`;
}

function renderApprove(workout) {
  $('approve').innerHTML = workout.approved ? `${icon('check')} Zatwierdzono` : 'Zatwierdź wynik';
  $('approve').classList.toggle('approved', !!workout.approved);
  const status = $('intel-status');
  if (status) {
    status.textContent = workout.approved ? 'Zatwierdzony' : 'Niezatwierdzony';
    status.classList.toggle('approved', !!workout.approved);
  }
}

// ---- edit a saved workout: athlete, and exercise and load of each set

$('edit-workout').innerHTML = icon('edit');
const closeEdit = () => ($('edit-sheet').hidden = true);

$('edit-workout').addEventListener('click', () => {
  const workout = getWorkout(summaryId);
  $('edit-athlete').innerHTML = [
    `<option value="">Bez zawodnika</option>`,
    ...loadAthletes().map((a) => `<option value="${esc(a.id)}">${esc(a.name)}</option>`),
    `<option value="__new">+ Nowy zawodnik…</option>`,
  ].join('');
  $('edit-athlete').value = workout.athleteId ?? '';
  const used = loadHistory().flatMap((w) => w.sets.map((s) => s.exercise)).filter(Boolean);
  $('edit-exercises').innerHTML = [...new Set([...used, ...EXERCISES])].map((e) => `<option value="${esc(e)}">`).join('');
  $('edit-sets').innerHTML = workout.sets
    .map((s) => `<fieldset class="edit-set"><legend class="muted">Seria ${s.number} · ${s.reps.length} powt.</legend>
      <input name="exercise" list="edit-exercises" maxlength="40" autocomplete="off" placeholder="Ćwiczenie" aria-label="Ćwiczenie, seria ${s.number}" value="${esc(s.exercise ?? '')}">
      <input name="load" type="number" min="0" max="500" step="0.5" inputmode="decimal" placeholder="kg" aria-label="Ciężar w kg, seria ${s.number}" value="${s.load || ''}">
    </fieldset>`)
    .join('');
  $('edit-sheet').hidden = false;
});

$('edit-athlete').addEventListener('change', (e) => {
  if (e.target.value !== '__new') return;
  const name = prompt('Imię i nazwisko zawodnika')?.trim();
  if (!name) {
    e.target.value = getWorkout(summaryId).athleteId ?? '';
    return;
  }
  const athlete = addAthlete(name);
  e.target.add(new Option(athlete.name, athlete.id));
  e.target.value = athlete.id;
});

$('edit-cancel').addEventListener('click', closeEdit);

$('edit-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const rows = $('edit-sets').querySelectorAll('.edit-set');
  const sets = getWorkout(summaryId).sets.map((s, i) => ({
    ...s,
    exercise: rows[i].querySelector('[name="exercise"]').value.trim(),
    load: Math.max(0, +rows[i].querySelector('[name="load"]').value || 0),
  }));
  updateWorkout(summaryId, { athleteId: $('edit-athlete').value || null, sets });
  closeEdit();
  renderers.summary();
});

$('summary-comment').addEventListener('change', (e) => updateWorkout(summaryId, { comment: e.target.value.trim() }));

$('approve').addEventListener('click', () => {
  const w = getWorkout(summaryId);
  renderApprove(updateWorkout(summaryId, { approved: !w.approved, comment: $('summary-comment').value.trim() }));
});

$('delete-workout').innerHTML = icon('trash');
$('delete-workout').addEventListener('click', () => {
  const workout = getWorkout(summaryId);
  const when = formatDate(workout.date, { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });
  if (!confirm(`Usunąć trening z ${when}? Tego nie da się cofnąć.`)) return;
  deleteWorkout(summaryId);
  back();
});

$('export').innerHTML = icon('share');
$('export').addEventListener('click', async () => {
  const workout = getWorkout(summaryId);
  const athlete = athleteName(workout.athleteId);
  const csv = workoutCsv(workout, athlete);
  const name = `${athlete ? `${athlete.replace(/[^\p{L}\p{N}]+/gu, '-')}-` : ''}trening-${workout.date.slice(0, 16).replace(/[:T]/g, '-')}.csv`;
  shareFile(new File([csv], name, { type: 'text/csv' }), 'Trening VBT');
});

/** Android share sheet when available (e-mail, WhatsApp, Drive…), otherwise a plain download. */
async function shareFile(file, title) {
  if (navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title });
      return;
    } catch (err) {
      if (err.name === 'AbortError') return;
    }
  }
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(file), download: file.name });
  a.click();
  URL.revokeObjectURL(a.href);
}

// ============================================================ zones screen

renderers.zones = () => {
  const active = settings.activeZoneId;
  $('zone-list').innerHTML = allZones()
    .map((z) => `<div class="zone ${z.id === active ? 'active' : ''}" role="button" tabindex="0" data-zone="${esc(z.id)}" aria-pressed="${z.id === active}">
      <span class="z-icon">${icon(z.icon ?? 'zone', 34)}</span>
      <span class="z-name">${esc(z.name)}</span>
      <input type="checkbox" class="switch" tabindex="-1" ${z.id === active ? 'checked' : ''} aria-hidden="true">
      ${z.description ? `<span class="z-desc">${esc(z.description)}</span>` : ''}
      <span class="z-range">${formatRange(z, fmt)}</span>
      <button class="btn ghost z-edit" data-edit="${esc(z.id)}" aria-label="Edytuj strefę ${esc(z.name)}">${icon('edit')}</button>
    </div>`)
    .join('');
  $('add-zone').innerHTML = `${icon('plus')} Dodaj własną strefę`;
  $('ring-metric').innerHTML = Object.entries(RING_METRICS)
    .map(([key, m]) => `<button role="radio" aria-checked="${key === settings.ringMetric}" data-ring="${key}">${m.label}</button>`)
    .join('');
};

$('zone-list').addEventListener('click', (e) => {
  const edit = e.target.closest('[data-edit]');
  if (edit) return openZoneEditor(edit.dataset.edit);
  const card = e.target.closest('[data-zone]');
  if (!card) return;
  settings.activeZoneId = settings.activeZoneId === card.dataset.zone ? null : card.dataset.zone;
  saveSettings(settings);
  // The set in progress follows the zone the coach just picked.
  if (session && !session.startNextSet && session.currentSet) session.currentSet.zone = zoneSnapshot(activeZone());
  renderers.zones();
});

$('ring-metric').addEventListener('click', (e) => {
  const b = e.target.closest('[data-ring]');
  if (!b) return;
  settings.ringMetric = b.dataset.ring;
  saveSettings(settings);
  renderers.zones();
});

// ---- zone editor

let editingZone = null; // a copy; {isNew} when adding

function openZoneEditor(id) {
  const zone = allZones().find((z) => z.id === id);
  editingZone = zone ? { ...zone } : { id: `z${Date.now().toString(36)}`, name: `Własna strefa ${allZones().length - PRESET_ZONES.length + 1}`, description: 'Zakres zdefiniowany przez trenera', min: 0.6, max: 0.9, icon: 'zone', isNew: true };
  go('zone-edit');
}

$('add-zone').addEventListener('click', () => openZoneEditor(null));

renderers['zone-edit'] = () => {
  if (!editingZone) return back();
  $('zone-edit-title').textContent = editingZone.isNew ? 'Nowa strefa' : 'Edytuj strefę';
  $('zone-name').value = editingZone.name;
  $('zone-delete').innerHTML = icon('trash');
  $('zone-delete').hidden = !!editingZone.isNew;
  $('zone-save').innerHTML = `${icon('check')} ${editingZone.isNew ? 'Dodaj strefę' : 'Zapisz'}`;
  syncZoneInputs();
};

const round2 = (v) => Math.round(v * 100) / 100;
const MIN_WIDTH = 0.05;

function syncZoneInputs() {
  const { min, max } = editingZone;
  $('zone-min').value = min;
  $('zone-max').value = max;
  $('zone-min-input').value = min.toFixed(2);
  $('zone-max-input').value = max.toFixed(2);
  $('zone-fill').style.left = `${(min / SLIDER_MAX) * 100}%`;
  $('zone-fill').style.right = `${100 - (max / SLIDER_MAX) * 100}%`;
  $('zone-range-text').textContent = `Zakres: ${formatRange(editingZone, fmt)}`;
}

function setZoneBound(which, raw) {
  const v = round2(Math.min(SLIDER_MAX, Math.max(0, +raw || 0)));
  if (which === 'min') editingZone.min = Math.min(v, round2(editingZone.max - MIN_WIDTH));
  else editingZone.max = Math.max(v, round2(editingZone.min + MIN_WIDTH));
  syncZoneInputs();
}

$('zone-min').addEventListener('input', (e) => setZoneBound('min', e.target.value));
$('zone-max').addEventListener('input', (e) => setZoneBound('max', e.target.value));
$('zone-min-input').addEventListener('change', (e) => setZoneBound('min', e.target.value));
$('zone-max-input').addEventListener('change', (e) => setZoneBound('max', e.target.value));
$('zone-name').addEventListener('input', (e) => (editingZone.name = e.target.value));

$('zone-save').addEventListener('click', () => {
  const { isNew, ...zone } = editingZone;
  zone.name = zone.name.trim() || 'Strefa';
  const zones = allZones().map((z) => ({ ...z }));
  if (isNew) zones.push(zone);
  else zones.splice(zones.findIndex((z) => z.id === zone.id), 1, zone);
  settings.zones = zones;
  if (isNew) settings.activeZoneId = zone.id;
  saveSettings(settings);
  if (session && !session.startNextSet && session.currentSet && settings.activeZoneId === zone.id) session.currentSet.zone = zoneSnapshot(zone);
  editingZone = null;
  back();
});

$('zone-delete').addEventListener('click', () => {
  if (!confirm(`Usunąć strefę „${editingZone.name}”?`)) return;
  settings.zones = allZones().filter((z) => z.id !== editingZone.id);
  if (settings.activeZoneId === editingZone.id) settings.activeZoneId = null;
  saveSettings(settings);
  editingZone = null;
  back();
});

// ============================================================ athletes

renderers.athletes = () => {
  $('search-icon').innerHTML = icon('search', 18);
  const q = $('athlete-search').value.trim().toLocaleLowerCase('pl');
  const history = loadHistory();
  const rows = loadAthletes().map((a) => ({ id: a.id, name: a.name }));
  if (history.some((w) => !w.athleteId)) rows.push({ id: '', name: 'Bez zawodnika' });
  $('athlete-list').innerHTML = rows
    .filter((a) => a.name.toLocaleLowerCase('pl').includes(q))
    .map((a) => {
      const ws = history.filter((w) => (w.athleteId ?? '') === a.id);
      const meta = ws.length ? `${ws.length} ${plural(ws.length, 'trening', 'treningi', 'treningów')} · ostatni ${formatDate(ws[0].date, { day: 'numeric', month: 'short' })}` : 'Brak treningów';
      return `<li><button data-athlete="${esc(a.id)}"><span class="avatar">${esc(initials(a.name))}</span><span class="grow"><div class="title">${esc(a.name)}</div><div class="meta">${meta}</div></span>${icon('chevron')}</button></li>`;
    })
    .join('');
};

const plural = (n, one, few, many) => (n === 1 ? one : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20) ? few : many);

$('athlete-search').addEventListener('input', () => renderers.athletes());

$('add-athlete').addEventListener('submit', (e) => {
  e.preventDefault();
  const name = $('new-athlete').value.trim();
  if (!name) return;
  addAthlete(name);
  $('new-athlete').value = '';
  renderers.athletes();
});

let shownAthleteId = null;

$('athlete-list').addEventListener('click', (e) => {
  const b = e.target.closest('[data-athlete]');
  if (!b) return;
  shownAthleteId = b.dataset.athlete || null;
  shownExercise = null;
  go('athlete');
});

renderers.athlete = () => {
  const name = athleteName(shownAthleteId) ?? 'Bez zawodnika';
  $('athlete-avatar').textContent = initials(name);
  $('athlete-name').textContent = name;
  const workouts = workoutsOf(shownAthleteId);
  $('athlete-empty').hidden = workouts.length > 0;
  $('athlete-body').hidden = !workouts.length;

  // Exercise picker: every exercise ever done, most recently trained first.
  const overview = exerciseOverview(workouts);
  if (!overview.some((o) => o.exercise === shownExercise)) {
    shownExercise = overview[0]?.exercise ?? null;
    exerciseLoad = undefined;
  }
  $('exercise-pick').innerHTML = overview.length
    ? overview.map((o) => `<option value="${esc(o.exercise)}">${esc(o.exercise)} · ${o.totalSessions} ${plural(o.totalSessions, 'trening', 'treningi', 'treningów')}</option>`).join('')
    : '<option value="">Brak ćwiczeń z nazwą. Dopisz ją w edycji treningu.</option>';
  $('exercise-pick').value = shownExercise ?? '';
  $('exercise-stats').hidden = !shownExercise;
  if (shownExercise) renderExercise();

  // Workouts: picker with date and exercises, plus the last few as a list.
  const label = (w) => {
    const t = workoutTotals(w);
    return `${formatDate(w.date, { day: 'numeric', month: 'short', year: 'numeric' })} · ${t.exercises.join(', ') || 'bez nazwy ćwiczenia'}`;
  };
  $('workout-pick').innerHTML = `<option value="">Wybierz trening (${workouts.length})</option>`
    + workouts.map((w) => `<option value="${esc(w.id)}">${esc(label(w))}${w.approved ? ' ✓' : ''}</option>`).join('');
  $('exercise-share').hidden = !shownExercise;

  const isAthlete = shownAthleteId !== null;
  const text = `${icon('trash')} ${isAthlete ? 'Usuń zawodnika' : 'Usuń te treningi'}`;
  $('delete-athlete').innerHTML = text;
  $('delete-athlete-empty').innerHTML = text;
  $('delete-athlete-empty').hidden = workouts.length > 0 || !isAthlete;
};

$('exercise-pick').addEventListener('change', (e) => {
  shownExercise = e.target.value || null;
  exerciseLoad = undefined;
  renderers.athlete();
});

$('workout-pick').addEventListener('change', (e) => {
  if (!e.target.value) return;
  summaryId = e.target.value;
  e.target.value = '';
  go('summary');
});

$('delete-athlete-empty').addEventListener('click', () => $('delete-athlete').click());

$('delete-athlete').addEventListener('click', () => {
  const id = shownAthleteId;
  // Sets of the running workout are saved under their athlete only when it ends.
  if (id !== null && session && (settings.athleteId === id || session.sets.some((s) => s.athleteId === id))) {
    alert('Ten zawodnik bierze udział w trwającym treningu. Zakończ trening albo zmień zawodnika, żeby go usunąć.');
    return;
  }
  const count = workoutsOf(id).length;
  const trainings = `${count} ${plural(count, 'treningiem', 'treningami', 'treningami')}`;
  const question = id === null
    ? `Usunąć ${count} ${plural(count, 'trening', 'treningi', 'treningów')} bez zawodnika? Tego nie da się cofnąć.`
    : `Usunąć zawodnika „${athleteName(id)}”${count ? ` wraz z ${trainings}` : ''}? Tego nie da się cofnąć.`;
  if (!confirm(question)) return;
  deleteAthlete(id);
  if (settings.athleteId === id) {
    settings.athleteId = null;
    saveSettings(settings);
  }
  back();
});

const signed = (v, digits) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${fmt(Math.abs(v), digits)}`;
const changeText = (t) => `${signed(t.changePct * 100, 0)}%`;

function openWorkout(e) {
  const b = e.target.closest('[data-workout]');
  if (!b) return;
  summaryId = b.dataset.workout;
  go('summary');
}


// ============================================================ progress of one exercise

let shownExercise = null;
let exerciseLoad = undefined; // undefined: not chosen yet, use the main load; '' = every load
let exerciseMetric = 'best';

function exerciseView() {
  const workouts = workoutsOf(shownAthleteId);
  // The chosen load may be gone after deleting a workout.
  if (exerciseLoad && !exerciseLoads(workouts, shownExercise).includes(+exerciseLoad)) exerciseLoad = undefined;
  const load = exerciseLoad === undefined ? mainLoad(workouts, shownExercise) : exerciseLoad === '' ? null : +exerciseLoad;
  const sessions = exerciseSessions(workouts, shownExercise, load);
  return { workouts, load, sessions, trend: trend(sessions, exerciseMetric) };
}

function renderExercise() {
  const { workouts, load, sessions, trend: t } = exerciseView();
  const loads = exerciseLoads(workouts, shownExercise);
  const pill = (attr, value, label, on) => `<button type="button" role="radio" aria-checked="${on}" data-${attr}="${esc(value)}">${label}</button>`;
  $('exercise-load').innerHTML = [pill('load', '', 'Każdy', load === null), ...loads.map((l) => pill('load', l, loadText(l), l === load))].join('');
  $('exercise-load-hint').hidden = !(load === null && loads.length > 1);
  $('exercise-metric').innerHTML = Object.entries(PROGRESS_METRICS).map(([k, m]) => pill('metric', k, m.short, k === exerciseMetric)).join('');
  $('exercise-share').innerHTML = `${icon('share')} Udostępnij raport (CSV)`;

  // Load-velocity profile uses every load, whatever the filter says.
  const lv = loadVelocityProfile(workouts, shownExercise);
  lv.points.forEach((p) => (p.tip = `${loadText(p.x)}: ${fmt(p.y, 2)} m/s\n${formatDate(p.date, { day: 'numeric', month: 'long', year: 'numeric' })}`));
  $('lv-chart').innerHTML = lv.points.length ? lvChart(lv.points, lv.fit) : '';
  $('lv-text').textContent = lv.fit && lv.fit.slope < 0
    ? `Przy każdych +10 kg prędkość spada o ${fmt(-lv.fit.slope * 10, 2)} m/s. Punkty: najszybsze powtórzenie z ostatniego treningu przy danym ciężarze.`
    : 'Profil pojawi się po treningach z co najmniej dwoma różnymi ciężarami.';

  const metric = PROGRESS_METRICS[exerciseMetric];
  $('exercise-chart-title').innerHTML = `${metric.label}${load ? ` · ${loadText(load)}` : ''} <span class="unit">m/s</span>`;
  if (!sessions.length) {
    for (const id of ['exercise-chart', 'volume-chart']) $(id).innerHTML = '<p class="muted">Brak treningów dla tego ciężaru.</p>';
    for (const id of ['kpis', 'exercise-rows', 'volume-title']) $(id).innerHTML = '';
    return;
  }
  const points = sessions.map((s) => ({ date: s.date, value: s[exerciseMetric] }));
  const tipDate = (iso) => formatDate(iso, { day: 'numeric', month: 'long', year: 'numeric' });
  points.forEach((p, i) => {
    const s = sessions[i];
    p.id = s.workoutId;
    p.tip = `${tipDate(s.date)}\n${metric.label}: ${fmt(p.value, 2)} m/s\n${s.reps} powt.${s.loads.length ? ` · ${s.loads.map(loadText).join(', ')}` : ''}\nKliknij, żeby otworzyć trening`;
  });
  $('exercise-chart').innerHTML = lineChart(points, { highlight: points.findIndex((p) => p.value === t.best) });

  // Volume per session: tonnage when loads are known, otherwise reps.
  const volume = sessions.map((s) => {
    const w = workouts.find((x) => x.id === s.workoutId);
    const sets = w.sets.filter((x) => x.exercise === shownExercise && (load === null || x.load === load));
    return { date: s.date, reps: s.reps, kg: sets.reduce((a, x) => a + (x.load || 0) * x.reps.length, 0) };
  });
  const byKg = volume.some((v) => v.kg > 0);
  $('volume-title').innerHTML = byKg ? 'OBJĘTOŚĆ <span class="unit">kg (ciężar × powtórzenia)</span>' : 'POWTÓRZENIA NA TRENINGU';
  $('volume-chart').innerHTML = colChart(volume.map((v, i) => ({
    date: v.date, value: byKg ? v.kg : v.reps, id: sessions[i].workoutId,
    tip: `${tipDate(v.date)}\n${byKg ? `Objętość: ${fmt(v.kg, 0)} kg\n` : ''}${v.reps} powt.`,
  })));

  const day = (iso) => formatDate(iso, { day: 'numeric', month: 'short' });
  const cls = t.change > 0 ? 'pos' : t.change < 0 ? 'neg' : '';
  const tl = t.status ? TREND_LABELS[t.status] : null;
  const kpi = (label, value, sub, extra = '') => `<div class="kpi ${extra}"><span class="kpi-label">${label}</span><b>${value}</b><span class="kpi-sub">${sub}</span></div>`;
  $('kpis').innerHTML = [
    kpi('Ostatni trening', `${fmt(t.last, 2)}<small>m/s</small>`, day(sessions[sessions.length - 1].date)),
    kpi('Rekord', `${fmt(t.best, 2)}<small>m/s</small>`, day(t.bestDate), 'accent'),
    kpi('Zmiana od startu', `${signed(t.change, 2)}<small>m/s</small>`, `${changeText(t)} od ${day(sessions[0].date)}`, cls),
    kpi('Trend', tl ? (t.consistent ? tl.consistent : tl.text) : '–', tl ? `z ${sessions.length} treningów` : 'po drugim treningu', tl ? `trend ${tl.className}` : 'trend'),
  ].join('');

  $('exercise-col').textContent = `${metric.short} m/s`;
  $('exercise-rows').innerHTML = [...sessions]
    .reverse()
    .map((s) => `<tr data-workout="${esc(s.workoutId)}"><td>${formatDate(s.date, { day: '2-digit', month: '2-digit', year: '2-digit' })}</td><td>${s.loads.length ? s.loads.map((l) => fmt(l, l % 1 ? 1 : 0)).join(', ') : '–'}</td><td>${s.reps}</td><td>${fmt(s.peak, 2)}</td><td>${fmt(s[exerciseMetric], 2)}</td></tr>`)
    .join('');
}

$('exercise-load').addEventListener('click', (e) => {
  const b = e.target.closest('[data-load]');
  if (!b) return;
  exerciseLoad = b.dataset.load;
  renderers.athlete();
});
$('exercise-metric').addEventListener('click', (e) => {
  const b = e.target.closest('[data-metric]');
  if (!b) return;
  exerciseMetric = b.dataset.metric;
  renderers.athlete();
});
$('charts').addEventListener('click', openWorkout);

// ---- chart tooltips: hover on a computer, tap on a phone
function showTip(target, x, y) {
  const tip = $('tip');
  tip.textContent = target.dataset.tip;
  tip.hidden = false;
  const r = tip.getBoundingClientRect();
  tip.style.left = `${Math.min(window.innerWidth - r.width - 8, Math.max(8, x - r.width / 2))}px`;
  tip.style.top = `${y - r.height - 14 < 8 ? y + 18 : y - r.height - 14}px`;
}
document.addEventListener('pointermove', (e) => {
  const t = e.target.closest?.('.chart [data-tip]');
  if (t) showTip(t, e.clientX, e.clientY);
  else $('tip').hidden = true;
});
document.addEventListener('scroll', () => ($('tip').hidden = true), true);
$('exercise-rows').addEventListener('click', openWorkout);

$('exercise-share').addEventListener('click', () => {
  const { load, sessions, trend: t } = exerciseView();
  const athlete = athleteName(shownAthleteId);
  const n = (v) => v.toFixed(2).replace('.', ',');
  const rows = [
    [`Zawodnik: ${athlete ?? 'Bez zawodnika'}`], [`Ćwiczenie: ${shownExercise}`], [`Ciężar: ${load ? loadText(load) : 'każdy'}`], [],
    ['Data', 'Serie', 'Powtórzenia', 'Najszybsze [m/s]', 'Średnia [m/s]', 'Max [m/s]'],
    ...sessions.map((s) => [new Date(s.date).toLocaleDateString('pl-PL'), s.sets, s.reps, n(s.best), n(s.avg), n(s.peak)]),
  ];
  if (t?.status) rows.push([], [`Postęp od startu (${PROGRESS_METRICS[exerciseMetric].label}): ${signed(t.change, 2)} m/s (${changeText(t)}), trend: ${t.consistent ? TREND_LABELS[t.status].consistent : TREND_LABELS[t.status].text}`]);
  const csv = '﻿' + rows.map((r) => r.map((c) => (/[;"\r\n]/.test(String(c)) ? `"${String(c).replace(/"/g, '""')}"` : c)).join(';')).join('\r\n');
  const slug = (s) => s.replace(/[^\p{L}\p{N}]+/gu, '-');
  shareFile(new File([csv], `postep-${athlete ? `${slug(athlete)}-` : ''}${slug(shownExercise)}.csv`, { type: 'text/csv' }), 'Postęp VBT');
});

// ============================================================ settings

renderers.settings = () => {
  const count = settings.tiles.length;
  $('tile-toggles').innerHTML = Object.entries(METRICS)
    .map(([key, m]) => {
      const on = settings.tiles.includes(key);
      return `<label>${m.label}<input type="checkbox" class="switch" data-tile="${key}" ${on ? 'checked' : ''} ${!on && count >= MAX_TILES ? 'disabled' : ''}></label>`;
    })
    .join('');
  $('direction').value = settings.direction;
  $('loss-warn').value = settings.lossWarnPercent;
  $('set-gap').value = settings.setGapSeconds;
  $('vibrate').checked = settings.vibrate;
  $('beep').checked = settings.beep;
  renderSensorInfo();
};

$('settings').addEventListener('change', (e) => {
  const t = e.target;
  if (t.dataset.tile) {
    settings.tiles = t.checked ? [...settings.tiles, t.dataset.tile].slice(0, MAX_TILES) : settings.tiles.filter((k) => k !== t.dataset.tile);
  } else if (t.id === 'loss-warn') settings.lossWarnPercent = clamp(+t.value, 5, 60, settings.lossWarnPercent);
  else if (t.id === 'set-gap') settings.setGapSeconds = clamp(+t.value, 5, 600, settings.setGapSeconds);
  else if (t.id === 'vibrate') settings.vibrate = t.checked;
  else if (t.id === 'beep') settings.beep = t.checked;
  else if (t.id === 'direction') {
    settings.direction = t.value;
    // Applies from the next set; the set in progress keeps the direction it was measured with.
    if (session) session.opts.direction = t.value;
  }
  saveSettings(settings);
  if (session) session.opts.setGapSeconds = settings.setGapSeconds;
  renderers.settings();
});

const clamp = (v, lo, hi, fallback) => (Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fallback);

// ============================================================ system back button
// Leaving the page drops the Bluetooth connection, so "back" navigates inside the app.

const atHome = () => currentTab === 'home';
function guardBack() {
  if ((!atHome() || sensor) && !history.state?.guard) history.pushState({ guard: true }, '');
}
// Added on taps: Chrome ignores history entries created without one.
document.addEventListener('click', guardBack);
window.addEventListener('popstate', () => {
  if (!$('countdown').hidden) cancelCountdown();
  else if (!$('sheet').hidden) closeSheet();
  else if (!$('set-done').hidden) closeSetDone();
  else if (!$('edit-sheet').hidden) closeEdit();
  else if (stacks[currentTab].length > 1) back();
  else switchTab('home');
  guardBack();
});

// ============================================================ cloud sync

function renderSync() {
  const { status, user, lastSync, error } = syncState;
  const time = lastSync?.toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' });
  const text = {
    loading: 'Łączenie z chmurą…',
    unavailable: 'Brak połączenia z chmurą. Aplikacja działa na danych z tego urządzenia. Synchronizacja ruszy po uruchomieniu z internetem.',
    signedout: 'Zaloguj się, żeby zawodnicy i treningi były takie same na telefonie i komputerze.',
    syncing: `Zalogowano jako ${user?.email ?? ''}. Synchronizuję…`,
    ok: `Zalogowano jako ${user?.email ?? ''}. Zsynchronizowano o ${time}.`,
    error: `Błąd synchronizacji: ${error ?? ''}`,
  }[status];
  $('sync-status').textContent = text;
  $('sync-signin').hidden = !['signedout', 'error'].includes(status) || !!user;
  $('sync-now').hidden = !user;
  $('sync-signout').hidden = !user;
}
onSyncState(renderSync);
renderSync();
$('sync-signin').addEventListener('click', signIn);
$('sync-now').addEventListener('click', syncNow);
$('sync-signout').addEventListener('click', signOutUser);
// Data from the other device arrived: refresh the lists, but never the screens being typed into or measured.
window.addEventListener('vbt-data-changed', () => {
  const current = stacks[currentTab][stacks[currentTab].length - 1];
  if (['athletes', 'athlete'].includes(current)) renderers[current]?.();
});
initSync();

// ============================================================ startup

if (!bluetoothAvailable()) {
  $('no-bluetooth').hidden = false;
  $('connect').hidden = true;
}

switchTab('home');

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});

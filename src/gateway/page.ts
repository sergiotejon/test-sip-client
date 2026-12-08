// Página de prueba de la pasarela (E0 de dev#2676): llamar y contestar desde el navegador.
// Solo textContent, nunca innerHTML: lo que llega de la red no se interpreta.

export const INDEX_HTML = `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Pasarela SIP · prueba</title>
<link rel="stylesheet" href="/app.css">
</head>
<body>
<main>
  <h1>Pasarela SIP</h1>
  <p id="status" class="muted">Conectando…</p>
  <p id="error" class="error" role="alert" hidden></p>

  <section id="connect">
    <p>Para llamar o contestar, conecta el micrófono de este navegador con la pasarela.</p>
    <button id="btn-connect" type="button">Conectar audio</button>
  </section>

  <section id="dialer" hidden>
    <label for="to">Número o URI SIP</label>
    <div class="row">
      <input id="to" inputmode="tel" autocomplete="off" placeholder="600123456">
      <button id="btn-dial" type="button" disabled>Llamar</button>
    </div>
  </section>

  <section id="incoming" class="card" hidden>
    <p><strong>Llamada entrante</strong> de <span id="incoming-peer"></span></p>
    <div class="row">
      <button id="btn-answer" type="button" class="ok">Contestar</button>
      <button id="btn-reject" type="button" class="danger">Rechazar</button>
    </div>
  </section>

  <section id="call" class="card" hidden>
    <p><span id="call-state"></span> · <span id="call-peer"></span> · <span id="call-time">0:00</span></p>
    <div class="row">
      <button id="btn-mute" type="button" aria-pressed="false">Silenciar</button>
      <button id="btn-hangup" type="button" class="danger">Colgar</button>
    </div>
  </section>

  <section id="rec">
    <label><input id="chk-rec" type="checkbox"> Grabar esta llamada</label>
    <p id="rec-notice" class="notice" hidden>⏺ Se graba. Avisa a la otra persona de que la llamada se está grabando.</p>
  </section>

  <audio id="remote" autoplay></audio>
</main>
<script src="/app.js"></script>
</body>
</html>
`;

export const APP_CSS = `
:root { color-scheme: light dark; font-family: system-ui, sans-serif; }
main { max-width: 32rem; margin: 2rem auto; padding: 0 1rem; }
.row { display: flex; gap: .5rem; margin: .5rem 0; }
input { flex: 1; font-size: 1.1rem; padding: .4rem; }
button { font-size: 1rem; padding: .4rem .9rem; cursor: pointer; }
button:disabled { opacity: .45; cursor: not-allowed; }
.ok { background: #1a7f37; color: #fff; border: 0; }
.danger { background: #c62828; color: #fff; border: 0; }
.card { border: 1px solid #8884; border-radius: .5rem; padding: .5rem 1rem; margin: 1rem 0; }
.muted { opacity: .7; }
.error { color: #c62828; }
.notice { color: #b26a00; }
`;

export const APP_JS = `'use strict';
const $ = (id) => document.getElementById(id);
const token = new URLSearchParams(location.hash.slice(1)).get('t') || '';
history.replaceState(null, '', location.pathname); // que el token no se quede a la vista

const STATES = { calling: 'Llamando…', early: 'Sonando…', incoming: 'Llamada entrante', active: 'En llamada', ended: 'Terminada' };
let state = { registered: false, peer: 'new', call: undefined, recording: false };
let pc, mic, timer;

function showError(msg) {
  $('error').textContent = msg || '';
  $('error').hidden = !msg;
}

async function api(path, body) {
  const res = await fetch('/api/' + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Gateway-Token': token },
    body: JSON.stringify(body || {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Error ' + res.status);
  return data;
}

function render() {
  const call = state.call && state.call.state !== 'ended' ? state.call : undefined;
  const audioOk = state.peer === 'connected';
  $('status').textContent =
    (state.registered ? 'Registrada en el troncal' : 'Sin registro en el troncal') +
    ' · audio del navegador: ' + ({ connected: 'conectado', connecting: 'conectando…', new: 'sin conectar' }[state.peer] || 'desconectado');
  $('connect').hidden = audioOk;
  $('dialer').hidden = !audioOk;
  $('btn-dial').disabled = !(state.registered && audioOk && !call);
  $('incoming').hidden = !(call && call.state === 'incoming');
  if (call && call.state === 'incoming') $('incoming-peer').textContent = call.peer;
  $('btn-answer').disabled = !audioOk;
  $('call').hidden = !(call && call.state !== 'incoming');
  if (call && call.state !== 'incoming') {
    // Nunca «en llamada» sin audio conectado.
    $('call-state').textContent = call.state === 'active' && !audioOk ? 'En llamada · reconectando audio…' : STATES[call.state];
    $('call-peer').textContent = call.peer;
    $('btn-mute').disabled = call.state !== 'active';
  }
  $('chk-rec').checked = state.recording;
  $('rec-notice').hidden = !state.recording;
  clearInterval(timer);
  if (call && call.state === 'active' && call.answeredAt) {
    const t0 = new Date(call.answeredAt).getTime();
    const tick = () => {
      const s = Math.max(0, Math.round((Date.now() - t0) / 1000));
      $('call-time').textContent = Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
    };
    tick();
    timer = setInterval(tick, 1000);
  } else {
    $('call-time').textContent = '0:00';
  }
}

function onEvent(ev) {
  switch (ev.type) {
    case 'status': state = { ...state, ...ev }; break;
    case 'peer': state.peer = ev.state; break;
    case 'incoming': case 'progress': case 'answered': state.call = ev.call; break;
    case 'ended':
      state.call = undefined;
      state.recording = false;
      if (mic) mic.getAudioTracks().forEach((t) => (t.enabled = true));
      $('btn-mute').setAttribute('aria-pressed', 'false');
      $('btn-mute').textContent = 'Silenciar';
      showError(ev.reason && ev.reason !== 'colgaste' ? 'Llamada terminada: ' + ev.reason : '');
      break;
    case 'recording': state.recording = ev.on; break;
    case 'register-failed': state.registered = false; showError('Registro fallido: ' + ev.reason); break;
    case 'error': showError(ev.message); break;
  }
  render();
}

async function events() {
  for (;;) {
    try {
      const res = await fetch('/api/events', { headers: { 'X-Gateway-Token': token } });
      if (res.status === 401) { showError('Token no válido: abre la URL que imprime la pasarela al arrancar.'); return; }
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf('\\n')) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (line) onEvent(JSON.parse(line));
        }
      }
    } catch {}
    state.peer = 'closed';
    render();
    await new Promise((r) => setTimeout(r, 2000));
  }
}

async function connectAudio() {
  showError('');
  $('btn-connect').disabled = true;
  try {
    mic = mic || await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  } catch (err) {
    $('btn-connect').disabled = false;
    showError(err && err.name === 'NotAllowedError'
      ? 'Sin permiso para el micrófono. Permítelo en el navegador para poder llamar.'
      : 'No se pudo abrir el micrófono: ' + (err && err.message));
    return;
  }
  try {
    const offer = await api('session');
    if (pc) pc.close();
    pc = new RTCPeerConnection({ iceServers: offer.iceServers, iceTransportPolicy: offer.iceTransportPolicy });
    pc.ontrack = (e) => { $('remote').srcObject = e.streams[0] || new MediaStream([e.track]); };
    await pc.setRemoteDescription({ type: 'offer', sdp: offer.sdp });
    const tr = pc.getTransceivers()[0];
    await tr.sender.replaceTrack(mic.getAudioTracks()[0]);
    tr.direction = 'sendrecv';
    await pc.setLocalDescription(await pc.createAnswer());
    await new Promise((resolve) => {
      if (pc.iceGatheringState === 'complete') return resolve();
      const t = setTimeout(resolve, 5000);
      pc.addEventListener('icegatheringstatechange', () => {
        if (pc.iceGatheringState === 'complete') { clearTimeout(t); resolve(); }
      });
    });
    await api('answer_sdp', { sdp: pc.localDescription.sdp });
  } catch (err) {
    showError('No se pudo conectar el audio: ' + err.message);
  } finally {
    $('btn-connect').disabled = false;
  }
}

const guard = (fn) => async () => { showError(''); try { await fn(); } catch (err) { showError(err.message); } };
$('btn-connect').onclick = connectAudio;
$('btn-dial').onclick = guard(async () => {
  const to = $('to').value.trim();
  if (!to) return;
  const { call } = await api('dial', { to, record: $('chk-rec').checked });
  state.call = call;
  render();
});
$('to').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !$('btn-dial').disabled) $('btn-dial').click(); });
$('btn-answer').onclick = guard(() => api('answer'));
$('btn-reject').onclick = guard(() => api('reject'));
$('btn-hangup').onclick = guard(() => api('hangup'));
$('btn-mute').onclick = () => {
  if (!mic) return;
  const muted = $('btn-mute').getAttribute('aria-pressed') !== 'true';
  mic.getAudioTracks().forEach((t) => (t.enabled = !muted));
  $('btn-mute').setAttribute('aria-pressed', String(muted));
  $('btn-mute').textContent = muted ? 'Reactivar micro' : 'Silenciar';
};
$('chk-rec').onchange = guard(() => api('record', { on: $('chk-rec').checked }));

render();
events();
`;

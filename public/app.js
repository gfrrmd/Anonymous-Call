(() => {
  const tg = window.Telegram?.WebApp;
  const $ = s => document.querySelector(s);
  const $$ = s => [...document.querySelectorAll(s)];
  let ws, pc, local, ice = [], muted = false, fatal = false, inCall = false;
  let tick, t0 = 0, chain = Promise.resolve();

  try { tg?.ready(); tg?.expand(); tg?.disableVerticalSwipes?.(); } catch {}

  // Kunci zoom (pinch, double tap, gesture iOS)
  ['gesturestart', 'gesturechange', 'gestureend'].forEach(e => document.addEventListener(e, ev => ev.preventDefault()));
  document.addEventListener('dblclick', e => e.preventDefault());
  let lt = 0;
  document.addEventListener('touchend', e => { const n = Date.now(); if (n - lt < 350) e.preventDefault(); lt = n; }, { passive: false });
  document.addEventListener('touchmove', e => { if (e.touches.length > 1) e.preventDefault(); }, { passive: false });

  // Tema
  const sysTheme = () => tg?.colorScheme || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  function applyTheme() {
    const pref = localStorage.getItem('theme') || 'auto';
    const t = pref === 'auto' ? sysTheme() : pref;
    document.documentElement.dataset.theme = t;
    $('#themeBtn i').className = 'ph ' + (t === 'dark' ? 'ph-sun' : 'ph-moon');
    $$('#seg button').forEach(b => b.classList.toggle('on', b.dataset.t === pref));
    const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
    try { tg?.setHeaderColor(bg); tg?.setBackgroundColor(bg); tg?.setBottomBarColor?.(bg); } catch {}
  }
  $('#themeBtn').onclick = () => {
    const cur = document.documentElement.dataset.theme;
    localStorage.setItem('theme', cur === 'dark' ? 'light' : 'dark'); applyTheme();
  };
  $$('#seg button').forEach(b => b.onclick = () => { localStorage.setItem('theme', b.dataset.t); applyTheme(); });
  tg?.onEvent?.('themeChanged', applyTheme);
  applyTheme();

  // Util
  const toast = t => { const e = $('#toast'); e.textContent = t; e.classList.add('show'); clearTimeout(e._t); e._t = setTimeout(() => e.classList.remove('show'), 2200); };
  const fmt = s => String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
  const send = o => ws && ws.readyState === 1 && ws.send(JSON.stringify(o));
  const ask = (t, cb) => { try { tg.showConfirm(t, ok => ok && cb()); } catch { if (confirm(t)) cb(); } };
  const gate = (t, p) => { $('#gateT').textContent = t; $('#gateP').textContent = p || ''; $('#gate').classList.remove('hide'); };
  function show(v) {
    ['home', 'search', 'call', 'history', 'settings'].forEach(x => $('#v-' + x).classList.toggle('active', x === v));
    $('#app').dataset.view = v;
    $$('#tabs button').forEach(b => b.classList.toggle('on', b.dataset.v === v));
    if (v === 'history') send({ type: 'history' });
  }
  $$('#tabs button').forEach(b => b.onclick = () => show(b.dataset.v));

  // Mikrofon
  async function mic() {
    if (local && local.getTracks().some(t => t.readyState === 'live')) return true;
    try {
      local = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      return true;
    } catch { toast('Izinkan akses mikrofon untuk melanjutkan'); return false; }
  }
  const releaseMic = () => { local?.getTracks().forEach(t => t.stop()); local = null; };
  function applyMute() {
    local?.getAudioTracks().forEach(t => t.enabled = !muted);
    $('#btnMute').classList.toggle('off', muted);
    $('#btnMute i').className = 'ph ' + (muted ? 'ph-microphone-slash' : 'ph-microphone');
  }

  // Panggilan
  const setS = s => { $('#v-call').dataset.s = s; $('#callRing').className = 'ring' + (s === 'live' ? ' live' : ''); };
  function closePc() { try { pc?.close(); } catch {} pc = null; $('#remote').srcObject = null; clearInterval(tick); }
  function finish(msg) {
    const dur = t0 ? Math.round((Date.now() - t0) / 1000) : 0;
    closePc(); inCall = false; t0 = 0;
    $('#callStatus').textContent = msg; $('#callTimer').textContent = fmt(dur); $('#callTimer').style.visibility = dur ? 'visible' : 'hidden';
    setS('ended'); show('call');
  }
  async function start() {
    if (!(await mic())) return;
    muted = false; applyMute(); send({ type: 'search' });
  }
  async function startCall(role) {
    inCall = true; t0 = 0; chain = Promise.resolve();
    $('#callStatus').textContent = 'Menghubungkan'; $('#callTimer').textContent = '00:00'; setS('connecting'); show('call');
    pc = new RTCPeerConnection({ iceServers: ice });
    local.getTracks().forEach(t => pc.addTrack(t, local));
    pc.ontrack = e => { const a = $('#remote'); a.srcObject = e.streams[0]; a.play?.().catch(() => {}); };
    pc.onicecandidate = e => e.candidate && send({ type: 'signal', data: { candidate: e.candidate } });
    pc.onconnectionstatechange = () => {
      const s = pc?.connectionState;
      if (s === 'connected' && !t0) {
        t0 = Date.now(); send({ type: 'connected' }); setS('live'); $('#callStatus').textContent = 'Terhubung';
        tick = setInterval(() => { $('#callTimer').textContent = fmt(Math.round((Date.now() - t0) / 1000)); }, 1000);
      } else if (s === 'failed') { send({ type: 'end' }); finish('Koneksi gagal. Coba cari lagi.'); }
    };
    if (role === 'caller') {
      await pc.setLocalDescription(await pc.createOffer());
      send({ type: 'signal', data: { sdp: pc.localDescription } });
    }
  }
  async function onSignal(d) {
    if (!pc) return;
    try {
      if (d.sdp) {
        await pc.setRemoteDescription(d.sdp);
        if (d.sdp.type === 'offer') { await pc.setLocalDescription(await pc.createAnswer()); send({ type: 'signal', data: { sdp: pc.localDescription } }); }
      } else if (d.candidate) await pc.addIceCandidate(d.candidate);
    } catch (e) { console.warn(e); }
  }

  // Tombol
  $('#btnStart').onclick = start;
  $('#btnCancel').onclick = () => { send({ type: 'cancel' }); releaseMic(); show('home'); };
  $('#btnMute').onclick = () => { muted = !muted; applyMute(); };
  $('#btnEnd').onclick = () => { send({ type: 'end' }); finish('Panggilan diakhiri'); };
  $('#btnNext').onclick = async () => { send({ type: 'end' }); closePc(); inCall = false; await start(); };
  $('#btnAgain').onclick = start;
  $('#btnHome').onclick = () => { releaseMic(); show('home'); };
  const openSheet = () => $('#sheet').hidden = false;
  $('#btnReport').onclick = $('#btnReport2').onclick = openSheet;
  $('#sheetClose').onclick = $('#sheet .backdrop').onclick = () => $('#sheet').hidden = true;
  $$('#sheet [data-r]').forEach(b => b.onclick = () => { send({ type: 'report', reason: b.dataset.r }); $('#sheet').hidden = true; });
  const block = () => ask('Blokir pengguna ini? Anda tidak akan dipertemukan lagi dengannya.', () => {
    send({ type: 'block' });
    if (inCall) { send({ type: 'end' }); finish('Pengguna diblokir'); }
  });
  $('#btnBlock').onclick = $('#btnBlock2').onclick = block;
  $('#swNotify').onchange = e => send({ type: 'settings', notify: e.target.checked });

  // WebSocket
  function setConn(on) { $('#conn').classList.toggle('on', on); }
  function connect() {
    ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
    ws.onopen = () => send({ type: 'auth', initData: tg.initData });
    ws.onmessage = e => on(JSON.parse(e.data));
    ws.onclose = () => {
      setConn(false);
      if (fatal) return;
      if (inCall) finish('Koneksi ke server terputus');
      else if ($('#app').dataset.view === 'search') show('home');
      setTimeout(connect, 2000);
    };
  }
  function on(m) {
    switch (m.type) {
      case 'ready':
        ice = m.ice; setConn(true); $('#gate').classList.add('hide');
        $('#swNotify').checked = m.me.notify; break;
      case 'stats':
        $$('.online').forEach(e => e.textContent = m.online); $$('.searching').forEach(e => e.textContent = m.searching); break;
      case 'searching': show('search'); break;
      case 'matched': chain = chain.then(() => startCall(m.role)); break;
      case 'signal': chain = chain.then(() => onSignal(m.data)); break;
      case 'partner_left': if (inCall) finish('Lawan bicara mengakhiri panggilan'); break;
      case 'toast': toast(m.text); break;
      case 'history': {
        $('#hCalls').textContent = m.me.calls; $('#hMin').textContent = Math.floor(m.me.seconds / 60);
        const l = $('#hList'); l.innerHTML = '';
        if (!m.items.length) { l.innerHTML = '<li class="empty">Belum ada panggilan</li>'; break; }
        m.items.forEach(i => {
          const li = document.createElement('li');
          li.innerHTML = '<i class="ph ph-phone"></i><div><b></b><span></span></div>';
          li.querySelector('b').textContent = 'Panggilan ' + fmt(i.duration);
          li.querySelector('span').textContent = new Date(i.started_at).toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short' });
          l.appendChild(li);
        });
        break;
      }
      case 'banned': fatal = true; closePc(); gate('Akses dibatasi', m.reason || 'Akun Anda tidak dapat menggunakan layanan ini.'); break;
      case 'replaced': fatal = true; closePc(); gate('Sesi dipindahkan', 'Akun ini dibuka di perangkat lain.'); break;
      case 'error': fatal = true; gate('Tidak dapat masuk', m.text); break;
    }
  }

  if (!tg?.initData) gate('Buka melalui Telegram', 'Aplikasi ini hanya dapat diakses dari Mini App Telegram.');
  else { gate('Memuat', 'Menghubungkan ke server'); connect(); }
})();

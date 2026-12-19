/* おとだし工房 — フロントエンド v1.2.0 */
(() => {
  'use strict';

  const CFG = window.APP_CONFIG || {};
  const LS = {
    GAS: 'otodashi_gas_url',
    TOKEN: 'otodashi_token',
    USER: 'otodashi_user'
  };

  const state = {
    token: null,
    user: null,
    pendingFileId: null,
    sourceFile: null,          // 選択した動画/音声 File
    output: null,              // {blob, name, mime, duration, record}
    aiSource: null,            // {name, blob?, mime?, record?}
    analysis: null,            // {transcript, summary, narration, places}
    tts: null,                 // {blob, record}
    places: [],
    myFiles: [],
    membersFile: null,
    playerBlob: null,
    playerName: ''
  };

  const $ = (id) => document.getElementById(id);

  /* =====================================================
   * 汎用ヘルパー
   * =================================================== */
  function esc(s) {
    return String(s === undefined || s === null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function toast(msg, type) {
    const el = document.createElement('div');
    el.className = 'toast' + (type ? ' ' + type : '');
    el.textContent = msg;
    $('toast-wrap').appendChild(el);
    setTimeout(() => el.remove(), type === 'error' ? 6000 : 3500);
  }

  function showLoading(text) {
    $('loading-text').textContent = text || '処理中…';
    $('loading').classList.remove('hidden');
  }

  function hideLoading() {
    $('loading').classList.add('hidden');
  }

  function openModal(id) { $(id).classList.remove('hidden'); }
  function closeModal(id) { $(id).classList.add('hidden'); }

  function formatBytes(n) {
    n = Number(n) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1048576).toFixed(1) + ' MB';
  }

  function formatSec(sec) {
    sec = Math.max(0, Math.round(sec || 0));
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return m + '分' + String(s).padStart(2, '0') + '秒';
  }

  function formatDate(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (isNaN(d)) return iso;
    return d.toLocaleString('ja-JP', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  }

  function baseName(name) {
    return String(name || 'audio').replace(/\.[^.]+$/, '').replace(/[\\/:*?"<>|]/g, '_').slice(0, 80);
  }

  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result).split(',')[1] || '');
      r.onerror = () => reject(new Error('ファイルの読み込みに失敗しました。'));
      r.readAsDataURL(blob);
    });
  }

  function base64ToBlob(b64, mime) {
    const bin = atob(b64);
    const len = bin.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: mime || 'application/octet-stream' });
  }

  function downloadBlob(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  function setAudioSrc(audioEl, blob) {
    if (audioEl.dataset.url) URL.revokeObjectURL(audioEl.dataset.url);
    const url = URL.createObjectURL(blob);
    audioEl.dataset.url = url;
    audioEl.src = url;
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /* =====================================================
   * API
   * =================================================== */
  function gasUrl() {
    return (localStorage.getItem(LS.GAS) || CFG.GAS_URL || '').trim();
  }

  async function api(action, payload, opts) {
    const url = gasUrl();
    if (!url) {
      throw new Error('GASのURLが未設定です。右上の「⚙ 設定」から登録してください。');
    }
    const body = { action: action, payload: payload || {} };
    if (!(opts && opts.public)) body.token = state.token;
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(body),
        redirect: 'follow'
      });
    } catch (e) {
      throw new Error('サーバーに接続できませんでした。通信環境とGASのURLを確認してください。');
    }
    if (!res.ok) throw new Error('サーバーエラー（' + res.status + '）');
    let data;
    try {
      data = await res.json();
    } catch (e) {
      throw new Error('サーバーの応答が不正です。GASのデプロイ設定（アクセス：全員）を確認してください。');
    }
    if (!data.ok) {
      if (data.code === 'AUTH') {
        clearSession();
        showView('auth');
      } else if (data.code === 'TEMP_PASSWORD') {
        if (state.user) state.user.is_temp_password = true;
        showView('change');
      }
      const err = new Error(data.error || 'エラーが発生しました。');
      err.code = data.code;
      throw err;
    }
    return data;
  }

  async function run(label, fn) {
    showLoading(label);
    try {
      return await fn();
    } catch (e) {
      console.error(e);
      toast(e.message || String(e), 'error');
      return undefined;
    } finally {
      hideLoading();
    }
  }

  /* =====================================================
   * セッション・画面切り替え
   * =================================================== */
  function saveSession(token, user) {
    state.token = token;
    state.user = user;
    localStorage.setItem(LS.TOKEN, token);
    localStorage.setItem(LS.USER, JSON.stringify(user));
  }

  function updateUser(user) {
    state.user = user;
    localStorage.setItem(LS.USER, JSON.stringify(user));
  }

  function clearSession() {
    state.token = null;
    state.user = null;
    localStorage.removeItem(LS.TOKEN);
    localStorage.removeItem(LS.USER);
  }

  function showView(name) {
    ['auth', 'change', 'app'].forEach((v) => $('view-' + v).classList.toggle('hidden', v !== name));
    const logged = !!state.user && name !== 'auth';
    $('btn-logout').classList.toggle('hidden', !logged);
    $('user-chip').classList.toggle('hidden', !logged);
    $('btn-change-pw').classList.toggle('hidden', !(logged && name === 'app' && !state.user.is_temp_password));
    if (name === 'change') setChangeMode(!(state.user && state.user.is_temp_password));
    if (logged) {
      $('user-chip').textContent = '👤 ' + state.user.nickname + '（ID: ' + state.user.user_id + '）';
    }
    window.scrollTo(0, 0);
  }

  function enterApp() {
    if (!state.user) return showView('auth');
    if (state.user.is_temp_password) return showView('change');
    showView('app');
    if (state.pendingFileId) {
      const id = state.pendingFileId;
      state.pendingFileId = null;
      history.replaceState(null, '', location.pathname);
      openPlayer(id);
    }
  }

  /* =====================================================
   * パスワード変更画面のモード切替
   *   voluntary=false : 仮パスワードからの本パスワード設定（必須）
   *   voluntary=true  : ログイン中の任意のパスワード変更
   * =================================================== */
  function setChangeMode(voluntary) {
    state.changeVoluntary = voluntary;
    $('change-title').textContent = voluntary ? '🔑 パスワード変更' : '🔐 本パスワードの設定';
    $('change-desc').textContent = voluntary
      ? '現在のパスワードと新しいパスワードを入力してください。変更すると、この端末以外でのログインは解除されます。'
      : '仮パスワードでログインしています。本パスワードを設定するまで、他の機能はご利用いただけません。';
    $('chg-current-label').textContent = voluntary ? '現在のパスワード' : '現在の（仮）パスワード';
    $('btn-change-submit').textContent = voluntary ? 'パスワードを変更する' : 'パスワードを設定する';
    $('btn-change-cancel').classList.toggle('hidden', !voluntary);
  }

  function openChangePassword() {
    if (!state.user || state.user.is_temp_password) return;
    stopVoice();
    $('form-change').reset();
    showView('change');
    setTimeout(() => $('chg-current').focus(), 50);
  }

  /* =====================================================
   * 認証
   * =================================================== */
  function switchAuthTab(name) {
    document.querySelectorAll('[data-auth-tab]').forEach((b) => b.classList.toggle('active', b.dataset.authTab === name));
    ['login', 'register', 'forgot'].forEach((n) => $('form-' + n).classList.toggle('hidden', n !== name));
  }

  function setupAuth() {
    document.querySelectorAll('[data-auth-tab]').forEach((b) => b.addEventListener('click', () => switchAuthTab(b.dataset.authTab)));
    document.querySelectorAll('[data-goto-auth]').forEach((a) => a.addEventListener('click', (e) => {
      e.preventDefault();
      switchAuthTab(a.dataset.gotoAuth);
    }));

    const items = Array.from(document.querySelectorAll('.agree-item'));
    const refreshAgree = () => {
      const all = items.every((c) => c.checked);
      $('agree-all').checked = all;
      $('btn-register').disabled = !all;
    };
    $('agree-all').addEventListener('change', (e) => {
      items.forEach((c) => { c.checked = e.target.checked; });
      refreshAgree();
    });
    items.forEach((c) => c.addEventListener('change', refreshAgree));

    $('form-login').addEventListener('submit', async (e) => {
      e.preventDefault();
      const data = await run('ログインしています…', () => api('login', {
        email: $('login-email').value,
        password: $('login-password').value
      }, { public: true }));
      if (!data) return;
      saveSession(data.token, data.user);
      $('login-password').value = '';
      if (data.user.is_temp_password) {
        $('chg-current').value = '';
        toast('仮パスワードでログインしました。本パスワードを設定してください。');
      } else {
        toast('ようこそ、' + data.user.nickname + 'さん', 'success');
      }
      enterApp();
    });

    $('form-register').addEventListener('submit', async (e) => {
      e.preventDefault();
      const data = await run('登録しています…', () => api('register', {
        email: $('reg-email').value,
        nickname: $('reg-nickname').value,
        agreements: {
          disclaimer: $('agree-disclaimer').checked,
          selfResponsibility: $('agree-self').checked,
          disputes: $('agree-disputes').checked
        }
      }, { public: true }));
      if (!data) return;
      toast(data.message, 'success');
      $('login-email').value = $('reg-email').value;
      $('form-register').reset();
      refreshAgree();
      switchAuthTab('login');
    });

    $('form-forgot').addEventListener('submit', async (e) => {
      e.preventDefault();
      const data = await run('送信しています…', () => api('forgotPassword', { email: $('forgot-email').value }, { public: true }));
      if (!data) return;
      toast(data.message, 'success');
      $('login-email').value = $('forgot-email').value;
      switchAuthTab('login');
    });

    $('form-change').addEventListener('submit', async (e) => {
      e.preventDefault();
      const next = $('chg-new').value;
      if (next !== $('chg-confirm').value) {
        toast('確認用パスワードが一致しません。', 'error');
        return;
      }
      if (next.length < 8 || !/[a-zA-Z]/.test(next) || !/[0-9]/.test(next)) {
        toast('パスワードは8文字以上で、英字と数字の両方を含めてください。', 'error');
        return;
      }
      const data = await run('パスワードを設定しています…', () => api('changePassword', {
        currentPassword: $('chg-current').value,
        newPassword: next
      }));
      if (!data) return;
      const voluntary = state.changeVoluntary;
      updateUser(data.user);
      $('form-change').reset();
      toast(voluntary ? 'パスワードを変更しました。他の端末のログインは解除されました。' : data.message, 'success');
      enterApp();
    });

    $('btn-change-pw').addEventListener('click', openChangePassword);
    $('btn-change-cancel').addEventListener('click', () => {
      $('form-change').reset();
      enterApp();
    });

    $('btn-logout').addEventListener('click', async () => {
      stopVoice();
      try { await api('logout'); } catch (e) { /* noop */ }
      clearSession();
      showView('auth');
      toast('ログアウトしました。');
    });
  }

  /* パスワード表示切替（すべてのパスワード欄） */
  function setupPasswordToggles() {
    document.querySelectorAll('.pw-toggle').forEach((btn) => {
      btn.addEventListener('click', () => {
        const input = btn.parentElement.querySelector('input');
        const show = input.type === 'password';
        input.type = show ? 'text' : 'password';
        btn.textContent = show ? '🙈' : '👁';
        btn.setAttribute('aria-label', show ? 'パスワードを隠す' : 'パスワードを表示');
      });
    });
  }

  /* =====================================================
   * タブ
   * =================================================== */
  function switchTab(name) {
    document.querySelectorAll('[data-tab]').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
    ['convert', 'ai', 'earth', 'files', 'shared'].forEach((n) => $('panel-' + n).classList.toggle('hidden', n !== name));
    if (name === 'files') loadMyFiles();
    if (name === 'shared') loadShared();
    if (name === 'earth') renderPlaces();
  }

  function setupTabs() {
    document.querySelectorAll('[data-tab]').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));
  }

  /* =====================================================
   * ① 動画→音声変換（Web Audio API + lamejs）
   * =================================================== */
  function setProgress(ratio, label) {
    const pct = Math.max(0, Math.min(100, Math.round(ratio * 100)));
    $('convert-bar').style.width = pct + '%';
    $('convert-label').textContent = (label ? label + ' ' : '') + pct + '%';
  }

  function selectSource(file) {
    if (!file) return;
    const maxMb = CFG.MAX_SOURCE_MB || 1024;
    if (file.size > maxMb * 1048576) {
      toast('ファイルが大きすぎます（上限 ' + maxMb + 'MB）。', 'error');
      return;
    }
    state.sourceFile = file;
    state.output = null;
    $('convert-result').classList.add('hidden');
    $('source-info').classList.remove('hidden');
    const video = $('source-video');
    if (file.type.startsWith('video/') || /\.(mp4|mov|webm|m4v|mkv)$/i.test(file.name)) {
      if (video.dataset.url) URL.revokeObjectURL(video.dataset.url);
      video.dataset.url = URL.createObjectURL(file);
      video.src = video.dataset.url;
      video.classList.remove('hidden');
    } else {
      video.classList.add('hidden');
    }
    $('source-meta').textContent = '選択中：' + file.name + '（' + formatBytes(file.size) + '）';
    $('btn-convert').disabled = false;
  }

  function floatTo16(f32) {
    const out = new Int16Array(f32.length);
    for (let i = 0; i < f32.length; i++) {
      const s = Math.max(-1, Math.min(1, f32[i]));
      out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return out;
  }

  function encodeWav(buffer) {
    const ch = buffer.numberOfChannels;
    const rate = buffer.sampleRate;
    const len = buffer.length;
    const dataLen = len * ch * 2;
    const ab = new ArrayBuffer(44 + dataLen);
    const v = new DataView(ab);
    const ws = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
    ws(0, 'RIFF'); v.setUint32(4, 36 + dataLen, true); ws(8, 'WAVE');
    ws(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, ch, true);
    v.setUint32(24, rate, true); v.setUint32(28, rate * ch * 2, true); v.setUint16(32, ch * 2, true); v.setUint16(34, 16, true);
    ws(36, 'data'); v.setUint32(40, dataLen, true);
    const chans = [];
    for (let c = 0; c < ch; c++) chans.push(buffer.getChannelData(c));
    let off = 44;
    for (let i = 0; i < len; i++) {
      for (let c = 0; c < ch; c++) {
        const s = Math.max(-1, Math.min(1, chans[c][i]));
        v.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
        off += 2;
      }
    }
    return new Blob([ab], { type: 'audio/wav' });
  }

  async function encodeMp3(buffer, kbps, onProgress) {
    if (!window.lamejs) throw new Error('MP3エンコーダーを読み込めませんでした。WAVを選ぶか、ページを再読み込みしてください。');
    const ch = Math.min(2, buffer.numberOfChannels);
    const enc = new window.lamejs.Mp3Encoder(ch, buffer.sampleRate, kbps);
    const left = floatTo16(buffer.getChannelData(0));
    const right = ch > 1 ? floatTo16(buffer.getChannelData(1)) : null;
    const block = 1152;
    const parts = [];
    const total = left.length;
    let n = 0;
    for (let i = 0; i < total; i += block) {
      const l = left.subarray(i, i + block);
      const out = ch > 1 ? enc.encodeBuffer(l, right.subarray(i, i + block)) : enc.encodeBuffer(l);
      if (out.length) parts.push(new Int8Array(out));
      if (++n % 400 === 0) {
        onProgress(i / total);
        await sleep(0);
      }
    }
    const last = enc.flush();
    if (last.length) parts.push(new Int8Array(last));
    onProgress(1);
    return new Blob(parts, { type: 'audio/mpeg' });
  }

  async function convert() {
    const file = state.sourceFile;
    if (!file) return;
    const format = $('out-format').value;
    const kbps = Number($('out-bitrate').value);
    const rate = Number($('out-rate').value);
    const mono = $('out-mono').checked;
    $('btn-convert').disabled = true;
    $('convert-progress').classList.remove('hidden');
    $('convert-result').classList.add('hidden');
    try {
      setProgress(0.02, '読み込み中');
      const buf = await file.arrayBuffer();
      setProgress(0.1, '音声を取り出し中');
      const AC = window.AudioContext || window.webkitAudioContext;
      const ac = new AC();
      let decoded;
      try {
        decoded = await ac.decodeAudioData(buf);
      } catch (e) {
        throw new Error('この動画の音声を読み取れませんでした。別の形式（MP4/H.264+AAC など）でお試しください。');
      } finally {
        if (ac.close) ac.close();
      }
      setProgress(0.3, '整えています');
      const channels = mono ? 1 : Math.min(2, decoded.numberOfChannels);
      const length = Math.max(1, Math.ceil(decoded.duration * rate));
      const off = new OfflineAudioContext(channels, length, rate);
      const src = off.createBufferSource();
      src.buffer = decoded;
      src.connect(off.destination);
      src.start(0);
      const rendered = await off.startRendering();
      setProgress(0.5, 'エンコード中');
      let blob;
      if (format === 'wav') {
        blob = encodeWav(rendered);
        setProgress(1, '完了');
      } else {
        blob = await encodeMp3(rendered, kbps, (r) => setProgress(0.5 + r * 0.5, 'エンコード中'));
      }
      const ext = format === 'wav' ? 'wav' : 'mp3';
      state.output = {
        blob: blob,
        name: baseName(file.name) + '.' + ext,
        mime: format === 'wav' ? 'audio/wav' : 'audio/mpeg',
        duration: rendered.duration,
        record: null
      };
      setAudioSrc($('result-audio'), blob);
      $('result-meta').textContent = state.output.name + ' ／ ' + formatSec(rendered.duration) + ' ／ ' + formatBytes(blob.size);
      $('convert-result').classList.remove('hidden');
      toast('変換が完了しました。', 'success');
    } catch (e) {
      console.error(e);
      toast(e.message || String(e), 'error');
    } finally {
      $('btn-convert').disabled = false;
      setTimeout(() => $('convert-progress').classList.add('hidden'), 800);
    }
  }

  async function uploadBlob(blob, name, mime, fileType, description) {
    const maxMb = CFG.MAX_UPLOAD_MB || 35;
    if (blob.size > maxMb * 1048576) {
      throw new Error('ドライブ保存の上限（' + maxMb + 'MB）を超えています。MP3・低ビットレート・モノラルで変換し直してください。');
    }
    const base64 = await blobToBase64(blob);
    const data = await api('saveFile', { name: name, mimeType: mime, base64: base64, fileType: fileType, description: description || '' });
    return data.file;
  }

  async function saveOutputToDrive() {
    const o = state.output;
    if (!o) return null;
    if (o.record) return o.record;
    o.record = await uploadBlob(o.blob, o.name, o.mime, 'audio', '動画から変換: ' + (state.sourceFile ? state.sourceFile.name : ''));
    return o.record;
  }

  function setupConvert() {
    const dz = $('dropzone');
    $('media-input').addEventListener('change', (e) => selectSource(e.target.files[0]));
    ['dragenter', 'dragover'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add('drag'); }));
    ['dragleave', 'drop'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove('drag'); }));
    dz.addEventListener('drop', (e) => selectSource(e.dataTransfer.files[0]));
    $('out-format').addEventListener('change', () => { $('out-bitrate').disabled = $('out-format').value === 'wav'; });
    $('btn-convert').addEventListener('click', convert);
    $('btn-download-audio').addEventListener('click', () => state.output && downloadBlob(state.output.blob, state.output.name));
    $('btn-save-audio').addEventListener('click', async () => {
      const rec = await run('Googleドライブに保存しています…', saveOutputToDrive);
      if (rec) toast('「' + rec.name + '」を保存しました（非公開）。', 'success');
    });
    $('btn-go-ai').addEventListener('click', () => {
      if (!state.output) return;
      setAiSource({ name: state.output.name, blob: state.output.blob, mime: state.output.mime, fromOutput: true });
      switchTab('ai');
    });
  }

  /* =====================================================
   * 音声入力（無音でも止まらない自動再開）
   * =================================================== */
  const voice = { rec: null, active: false, target: null, btn: null, base: '' };

  function stopVoice() {
    voice.active = false;
    if (voice.rec) {
      try { voice.rec.stop(); } catch (e) { /* noop */ }
    }
    if (voice.btn) {
      voice.btn.classList.remove('recording');
      voice.btn.textContent = '🎤';
    }
    voice.rec = null;
    voice.btn = null;
  }

  function startVoice(target, btn) {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) {
      toast('このブラウザは音声入力に対応していません（Chrome / Edge / Safari をお使いください）。', 'error');
      return;
    }
    if (voice.active) {
      const same = voice.btn === btn;
      stopVoice();
      if (same) return;
    }
    const rec = new SR();
    rec.lang = 'ja-JP';
    rec.continuous = true;
    rec.interimResults = true;
    voice.rec = rec;
    voice.active = true;
    voice.target = target;
    voice.btn = btn;
    voice.base = target.value;
    btn.classList.add('recording');
    btn.textContent = '■';

    rec.onresult = (e) => {
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        if (r.isFinal) voice.base += r[0].transcript;
        else interim += r[0].transcript;
      }
      target.value = voice.base + interim;
      target.dispatchEvent(new Event('input'));
    };
    rec.onerror = (e) => {
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed' || e.error === 'audio-capture') {
        toast('マイクを使用できません。ブラウザのマイク許可を確認してください。', 'error');
        stopVoice();
      }
      // no-speech / aborted / network は onend で自動再開
    };
    rec.onend = () => {
      if (voice.active && voice.rec === rec) {
        target.value = voice.base;
        setTimeout(() => {
          if (!voice.active || voice.rec !== rec) return;
          try { rec.start(); } catch (err) { /* 二重start対策 */ }
        }, 300);
      }
    };
    try {
      rec.start();
      toast('音声入力中です。終わったら ■ を押してください。');
    } catch (e) {
      stopVoice();
      toast('音声入力を開始できませんでした。', 'error');
    }
  }

  function setupVoice() {
    document.querySelectorAll('[data-voice-target]').forEach((btn) => {
      btn.addEventListener('click', () => startVoice($(btn.dataset.voiceTarget), btn));
    });
  }

  /* =====================================================
   * ② Gemini 解析・ナレーション・TTS
   * =================================================== */
  function setAiSource(src) {
    state.aiSource = src;
    const saved = src.record || (src.fromOutput && state.output && state.output.record);
    $('ai-source').textContent = '解析する音声：' + src.name + (saved ? '（ドライブ保存済み）' : '（解析時に自動でドライブへ保存します）');
  }

  function updateNarrationCount() {
    const t = $('ai-narration').value.replace(/\s/g, '');
    const sec = Math.round(t.length / 5.5);
    $('narration-count').textContent = t.length + '文字（読み上げ目安 約' + formatSec(sec) + '）';
  }

  async function ensureAiRecord() {
    const s = state.aiSource;
    if (!s) throw new Error('解析する音声がありません。①で変換するか、マイファイルから選んでください。');
    if (s.record) return s.record;
    if (s.fromOutput) {
      const rec = await saveOutputToDrive();
      s.record = rec;
      setAiSource(s);
      return rec;
    }
    s.record = await uploadBlob(s.blob, s.name, s.mime, 'audio', 'AI解析用');
    setAiSource(s);
    return s.record;
  }

  async function analyze() {
    const data = await run('Geminiが音声を聞いて解析しています…（数十秒〜数分かかります）', async () => {
      const rec = await ensureAiRecord();
      return api('geminiAnalyze', {
        file_id: rec.file_id,
        memo: $('ai-memo').value,
        style: $('ai-style').value,
        length: $('ai-length').value
      });
    });
    if (!data) return;
    state.analysis = data;
    $('ai-results').classList.remove('hidden');
    $('ai-transcript').value = data.transcript;
    $('ai-summary').value = data.summary;
    $('ai-narration').value = data.narration;
    updateNarrationCount();
    if (data.places && data.places.length) {
      state.places = data.places.map((p) => Object.assign({}, p));
      toast('解析完了。地点が' + data.places.length + '件見つかりました（③ Earth Studio で使えます）。', 'success');
    } else {
      toast('解析が完了しました。', 'success');
    }
  }

  async function regenerateNarration() {
    const source = [
      $('ai-summary').value ? '【要約】\n' + $('ai-summary').value : '',
      $('ai-transcript').value ? '【文字起こし】\n' + $('ai-transcript').value : ''
    ].filter(Boolean).join('\n\n');
    const data = await run('ナレーションを作り直しています…', () => api('geminiNarration', {
      source: source,
      memo: $('ai-memo').value,
      style: $('ai-style').value,
      length: $('ai-length').value
    }));
    if (!data) return;
    $('ai-narration').value = data.narration;
    updateNarrationCount();
    toast('ナレーションを作り直しました。', 'success');
  }

  async function saveTextFile() {
    const name = baseName(state.aiSource ? state.aiSource.name : 'transcript') + '_文字起こし.txt';
    const text = [
      '■ 要約', $('ai-summary').value, '',
      '■ ナレーション', $('ai-narration').value, '',
      '■ 文字起こし', $('ai-transcript').value
    ].join('\n');
    const rec = await run('テキストを保存しています…', () => uploadBlob(new Blob([text], { type: 'text/plain' }), name, 'text/plain', 'text', '文字起こし・要約'));
    if (rec) toast('「' + rec.name + '」を保存しました（非公開）。', 'success');
  }

  async function synthesize() {
    const text = $('ai-narration').value.trim();
    if (!text) {
      toast('ナレーション原稿を入力してください。', 'error');
      return;
    }
    const name = $('tts-name').value.trim() || baseName(state.aiSource ? state.aiSource.name : 'narration') + '_ナレーション';
    const data = await run('Gemini TTSで音声を合成しています…', () => api('tts', {
      text: text,
      voice: $('tts-voice').value,
      name: name
    }));
    if (!data) return;
    const blob = base64ToBlob(data.base64, 'audio/wav');
    state.tts = { blob: blob, record: data.file };
    setAudioSrc($('tts-audio'), blob);
    $('tts-result').classList.remove('hidden');
    toast('音声を合成し、「' + data.file.name + '」として保存しました（非公開）。', 'success');
  }

  function setupAi() {
    $('btn-analyze').addEventListener('click', analyze);
    $('btn-regen').addEventListener('click', regenerateNarration);
    $('btn-save-text').addEventListener('click', saveTextFile);
    $('btn-tts').addEventListener('click', synthesize);
    $('ai-narration').addEventListener('input', updateNarrationCount);
    $('btn-tts-download').addEventListener('click', () => state.tts && downloadBlob(state.tts.blob, state.tts.record.name));
    $('btn-tts-share').addEventListener('click', () => state.tts && openMembers(state.tts.record));
  }

  /* =====================================================
   * ③ Google Earth Studio (.esp)
   * =================================================== */
  function renderPlaces() {
    const tb = $('es-tbody');
    if (!state.places.length) {
      tb.innerHTML = '<tr><td colspan="6" class="empty">地点がありません。「AI解析の地点を読み込む」か「＋ 地点を追加」を押してください。</td></tr>';
      return;
    }
    tb.innerHTML = state.places.map((p, i) => (
      '<tr data-i="' + i + '">' +
      '<td>' + (i + 1) + '</td>' +
      '<td><input type="text" data-k="name" value="' + esc(p.name) + '" placeholder="例：清水寺"></td>' +
      '<td class="num"><input type="number" step="any" data-k="lat" value="' + (isFinite(p.lat) ? p.lat : '') + '"></td>' +
      '<td class="num"><input type="number" step="any" data-k="lng" value="' + (isFinite(p.lng) ? p.lng : '') + '"></td>' +
      '<td class="sec"><input type="number" step="any" data-k="time_sec" value="' + (p.time_sec >= 0 ? p.time_sec : '') + '"></td>' +
      '<td><button type="button" class="btn-danger btn-sm" data-del="' + i + '">削除</button></td>' +
      '</tr>'
    )).join('');
  }

  function setupPlacesTable() {
    $('es-tbody').addEventListener('input', (e) => {
      const tr = e.target.closest('tr');
      const k = e.target.dataset.k;
      if (!tr || !k) return;
      const p = state.places[Number(tr.dataset.i)];
      if (k === 'name') p.name = e.target.value;
      else {
        const v = e.target.value === '' ? NaN : Number(e.target.value);
        p[k] = k === 'time_sec' ? (isFinite(v) ? v : -1) : v;
      }
    });
    $('es-tbody').addEventListener('click', (e) => {
      const d = e.target.dataset.del;
      if (d === undefined) return;
      state.places.splice(Number(d), 1);
      renderPlaces();
    });
    $('btn-es-load').addEventListener('click', () => {
      if (!state.analysis || !state.analysis.places || !state.analysis.places.length) {
        toast('AI解析で見つかった地点がありません。手で追加してください。', 'error');
        return;
      }
      state.places = state.analysis.places.map((p) => Object.assign({}, p));
      renderPlaces();
      toast(state.places.length + '件の地点を読み込みました。', 'success');
    });
    $('btn-es-add').addEventListener('click', () => {
      state.places.push({ name: '', lat: NaN, lng: NaN, time_sec: -1, description: '' });
      renderPlaces();
    });
    $('btn-es-geocode').addEventListener('click', async () => {
      const targets = state.places.map((p, i) => ({ p: p, i: i })).filter((x) => x.p.name && (!isFinite(x.p.lat) || !isFinite(x.p.lng)));
      if (!targets.length) {
        toast('座標が空欄で地名が入っている行がありません。', 'error');
        return;
      }
      const data = await run('地名から座標を調べています…', () => api('geminiGeocode', { names: targets.map((x) => x.p.name) }));
      if (!data) return;
      let ok = 0;
      targets.forEach((x, idx) => {
        const r = data.results[idx];
        if (r && r.found && isFinite(r.lat) && isFinite(r.lng)) {
          x.p.lat = Number(r.lat);
          x.p.lng = Number(r.lng);
          ok++;
        }
      });
      renderPlaces();
      toast(ok + '件の座標を取得しました。地図で位置を確認してください。', ok ? 'success' : 'error');
    });
    $('btn-es-download').addEventListener('click', () => {
      const r = buildEarthStudio();
      if (r) downloadBlob(new Blob([JSON.stringify(r.esp, null, 2)], { type: 'application/json' }), r.name + '.esp');
    });
    $('btn-es-json').addEventListener('click', () => {
      const r = buildEarthStudio();
      if (r) downloadBlob(new Blob([JSON.stringify(r.track, null, 2)], { type: 'application/json' }), r.name + '_track.json');
    });
    $('btn-es-save').addEventListener('click', async () => {
      const r = buildEarthStudio();
      if (!r) return;
      const blob = new Blob([JSON.stringify(r.esp)], { type: 'application/json' });
      const rec = await run('ドライブに保存しています…', () => uploadBlob(blob, r.name + '.esp', 'application/json', 'esp', 'Google Earth Studio プロジェクト（' + r.track.keyframes.length + '地点）'));
      if (rec) toast('「' + rec.name + '」を保存しました（非公開）。', 'success');
    });
  }

  const toRad = (d) => d * Math.PI / 180;
  const toDeg = (r) => r * 180 / Math.PI;

  function bearing(a, b) {
    const f1 = toRad(a.lat), f2 = toRad(b.lat), dl = toRad(b.lng - a.lng);
    const y = Math.sin(dl) * Math.cos(f2);
    const x = Math.cos(f1) * Math.sin(f2) - Math.sin(f1) * Math.cos(f2) * Math.cos(dl);
    return (toDeg(Math.atan2(y, x)) + 360) % 360;
  }

  function destination(p, brg, distM) {
    const R = 6371000;
    const d = distM / R;
    const t = toRad(brg);
    const f1 = toRad(p.lat), l1 = toRad(p.lng);
    const f2 = Math.asin(Math.sin(f1) * Math.cos(d) + Math.cos(f1) * Math.sin(d) * Math.cos(t));
    const l2 = l1 + Math.atan2(Math.sin(t) * Math.sin(d) * Math.cos(f1), Math.cos(d) - Math.sin(f1) * Math.sin(f2));
    return { lat: toDeg(f2), lng: ((toDeg(l2) + 540) % 360) - 180 };
  }

  function buildEarthStudio() {
    const pts = state.places.filter((p) => isFinite(p.lat) && isFinite(p.lng) && Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180);
    if (!pts.length) {
      toast('緯度・経度が入った地点を1つ以上用意してください。', 'error');
      return null;
    }
    if (pts.length < state.places.length) toast('座標が空欄の地点は除外しました。');
    const name = ($('es-name').value.trim() || 'oto-dashi-flight').replace(/[\\/:*?"<>|]/g, '_');
    const duration = Math.max(5, Math.min(1800, Number($('es-duration').value) || 60));
    const fps = Number($('es-fps').value) || 30;
    const res = $('es-res').value.split('x').map(Number);
    const alt = Math.max(50, Number($('es-alt').value) || 1500);
    const tilt = Math.max(0, Math.min(80, Number($('es-tilt').value) || 0));
    const totalFrames = Math.round(duration * fps);

    // タイミング（0〜1）
    let times;
    const ts = pts.map((p) => Number(p.time_sec));
    const useTime = $('es-use-time').checked && pts.length > 1 && ts.every((t) => isFinite(t) && t >= 0) &&
      ts.every((t, i) => i === 0 || t > ts[i - 1]);
    if (useTime) {
      const t0 = ts[0], t1 = ts[ts.length - 1];
      times = ts.map((t) => (t - t0) / (t1 - t0));
    } else if (pts.length === 1) {
      times = [0, 1];
    } else {
      times = pts.map((_, i) => i / (pts.length - 1));
    }

    // カメラ位置：地点の手前上空から見下ろす
    const keys = [];
    const offset = alt * Math.tan(toRad(tilt));
    if (pts.length === 1) {
      const p = pts[0];
      keys.push({ t: 0, target: p, cam: Object.assign({}, p), alt: alt * 3, heading: 0, tilt: 0 });
      const c = destination(p, 180, offset);
      keys.push({ t: 1, target: p, cam: c, alt: alt, heading: 0, tilt: tilt });
    } else {
      pts.forEach((p, i) => {
        const heading = i < pts.length - 1 ? bearing(p, pts[i + 1]) : bearing(pts[i - 1], p);
        const c = destination(p, (heading + 180) % 360, offset);
        keys.push({ t: times[i], target: p, cam: c, alt: alt, heading: heading, tilt: tilt });
      });
    }

    const norm = (v, min, max) => (v - min) / (max - min);
    const kf = (t, value) => ({
      time: Number(t.toFixed(6)),
      value: Number(value.toFixed(10)),
      transitionIn: { x: 0, y: 0, influence: 0 },
      transitionOut: { x: 0, y: 0, influence: 0 },
      transitionLinked: false
    });
    const attr = (type, min, max, getter) => ({
      type: type,
      value: { maxValueRange: max, minValueRange: min },
      keyframes: keys.map((k) => kf(k.t, norm(getter(k), min, max)))
    });

    const esp = {
      modelVersion: 16,
      settings: {
        name: name,
        frameRate: fps,
        dimensions: { width: res[0], height: res[1] },
        duration: totalFrames,
        timeFormat: 'frames'
      },
      scenes: [{
        animationModel: { roving: false, logarithmic: false, groupedPosition: true },
        duration: totalFrames,
        attributes: [{
          type: 'cameraGroup',
          attributes: [
            {
              type: 'cameraPositionGroup',
              attributes: [{
                type: 'position',
                attributes: [
                  attr('longitude', -180, 180, (k) => k.cam.lng),
                  attr('latitude', -89.9999, 89.9999, (k) => k.cam.lat),
                  attr('altitude', 1, 65117481, (k) => k.alt)
                ]
              }]
            },
            {
              type: 'cameraRotationGroup',
              attributes: [
                attr('rotationX', 0, 360, (k) => k.tilt),
                attr('rotationY', 0, 360, (k) => k.heading)
              ]
            }
          ]
        }]
      }],
      playbackManager: { range: { start: 0, end: totalFrames } }
    };

    const track = {
      generator: (CFG.APP_NAME || 'おとだし工房') + ' ' + (CFG.VERSION || ''),
      name: name,
      fps: fps,
      duration_sec: duration,
      total_frames: totalFrames,
      resolution: { width: res[0], height: res[1] },
      keyframes: keys.map((k) => ({
        frame: Math.round(k.t * totalFrames),
        time_sec: Number((k.t * duration).toFixed(2)),
        place: k.target.name || '',
        description: k.target.description || '',
        target: { lat: k.target.lat, lng: k.target.lng },
        camera: {
          lat: Number(k.cam.lat.toFixed(7)),
          lng: Number(k.cam.lng.toFixed(7)),
          altitude_m: k.alt,
          tilt_deg: k.tilt,
          heading_deg: Number(k.heading.toFixed(2))
        }
      }))
    };
    return { name: name, esp: esp, track: track };
  }

  /* =====================================================
   * マイファイル・共有
   * =================================================== */
  const TYPE_LABEL = { audio: '音声', tts: 'TTS', esp: 'Earth Studio', json: 'JSON', text: 'テキスト' };
  const isAudio = (f) => f.file_type === 'audio' || f.file_type === 'tts' || /^audio\//.test(f.mime_type);

  function shareUrl(fileId) {
    const base = (CFG.SHARE_BASE_URL || (location.origin + location.pathname)).replace(/\?.*$/, '');
    return base + '?file=' + encodeURIComponent(fileId);
  }

  function shareMessage(file) {
    const nick = state.user ? state.user.nickname : '';
    return nick + 'さんから「' + file.name + '」が共有されました。\n' +
      (CFG.APP_NAME || 'おとだし工房') + 'で再生できます（ログインが必要です）。';
  }

  function shareLine(file) {
    const text = shareMessage(file) + '\n' + shareUrl(file.file_id);
    window.open('https://line.me/R/msg/text/?' + encodeURIComponent(text), '_blank', 'noopener');
  }

  async function copyLink(file) {
    const url = shareUrl(file.file_id);
    try {
      await navigator.clipboard.writeText(url);
      toast('共有リンクをコピーしました。', 'success');
    } catch (e) {
      window.prompt('このリンクをコピーしてください', url);
    }
  }

  async function webShare(file) {
    if (!navigator.share) {
      copyLink(file);
      return;
    }
    try {
      await navigator.share({ title: file.name, text: shareMessage(file), url: shareUrl(file.file_id) });
    } catch (e) { /* キャンセル */ }
  }

  function shareButtonsHtml(f) {
    const dis = f.visibility === 'shared' ? '' : ' disabled title="限定公開にすると共有できます"';
    return '<button type="button" class="btn-line btn-sm" data-act="line"' + dis + '>LINEで送る</button>' +
      '<button type="button" class="btn-secondary btn-sm" data-act="copy"' + dis + '>🔗 リンクをコピー</button>' +
      '<button type="button" class="btn-secondary btn-sm" data-act="share"' + dis + '>📤 その他で共有</button>';
  }

  function renderMyFiles() {
    const box = $('files-list');
    if (!state.myFiles.length) {
      box.innerHTML = '<div class="empty">まだファイルがありません。①で変換して「Googleドライブに保存」してみましょう。</div>';
      return;
    }
    box.innerHTML = state.myFiles.map((f) => {
      const shared = f.visibility === 'shared';
      return '<div class="file-card" data-id="' + esc(f.file_id) + '">' +
        '<div class="file-top">' +
          '<div>' +
            '<div class="file-name"><span class="badge ' + esc(f.file_type) + '">' + esc(TYPE_LABEL[f.file_type] || f.file_type) + '</span>' + esc(f.name) + '</div>' +
            '<div class="file-meta">' + esc(formatDate(f.created_at)) + ' ／ ' + esc(formatBytes(f.size_bytes)) +
              ' ／ メンバー ' + Number(f.members_count || 0) + '人' + (f.description ? ' ／ ' + esc(f.description) : '') + '</div>' +
          '</div>' +
          '<label class="switch">' +
            '<input type="checkbox" data-act="toggle"' + (shared ? ' checked' : '') + '>' +
            '<span class="slider"></span>' +
            '<span class="switch-label">' + (shared ? '限定公開' : '非公開') + '</span>' +
          '</label>' +
        '</div>' +
        '<div class="file-actions">' +
          '<button type="button" class="btn-secondary btn-sm" data-act="play">' + (isAudio(f) ? '▶ 再生' : '👁 開く') + '・DL</button>' +
          (isAudio(f) ? '<button type="button" class="btn-secondary btn-sm" data-act="ai">✨ AI解析</button>' : '') +
          '<button type="button" class="btn-secondary btn-sm" data-act="members">👥 メンバー</button>' +
          shareButtonsHtml(f) +
          '<button type="button" class="btn-danger btn-sm" data-act="delete">🗑 削除</button>' +
        '</div>' +
      '</div>';
    }).join('');
  }

  async function loadMyFiles() {
    try {
      $('files-list').innerHTML = '<div class="empty">読み込み中…</div>';
      const data = await api('listMyFiles');
      state.myFiles = data.files;
      renderMyFiles();
    } catch (e) {
      $('files-list').innerHTML = '<div class="empty">' + esc(e.message) + '</div>';
    }
  }

  async function setVisibility(file, shared) {
    const data = await api('setVisibility', { file_id: file.file_id, visibility: shared ? 'shared' : 'private' });
    file.visibility = data.visibility;
    return data.visibility;
  }

  function setupFiles() {
    $('btn-refresh-files').addEventListener('click', loadMyFiles);
    $('btn-refresh-shared').addEventListener('click', loadShared);

    $('files-list').addEventListener('change', async (e) => {
      if (e.target.dataset.act !== 'toggle') return;
      const card = e.target.closest('.file-card');
      const f = state.myFiles.find((x) => x.file_id === card.dataset.id);
      const want = e.target.checked;
      e.target.disabled = true;
      try {
        await setVisibility(f, want);
        renderMyFiles();
        if (want && !Number(f.members_count)) {
          toast('限定公開にしました。「👥 メンバー」で共有相手を追加してください。');
          openMembers(f);
        } else {
          toast(want ? '限定公開にしました。' : '非公開にしました（自分だけ）。', 'success');
        }
      } catch (err) {
        e.target.checked = !want;
        e.target.disabled = false;
        toast(err.message, 'error');
      }
    });

    $('files-list').addEventListener('click', async (e) => {
      const btn = e.target.closest('button[data-act]');
      if (!btn) return;
      const card = btn.closest('.file-card');
      const f = state.myFiles.find((x) => x.file_id === card.dataset.id);
      const act = btn.dataset.act;
      if (act === 'play') openPlayer(f.file_id);
      else if (act === 'ai') {
        setAiSource({ name: f.name, record: f });
        switchTab('ai');
      } else if (act === 'members') openMembers(f);
      else if (act === 'line') shareLine(f);
      else if (act === 'copy') copyLink(f);
      else if (act === 'share') webShare(f);
      else if (act === 'delete') {
        if (!window.confirm('「' + f.name + '」を削除しますか？\n共有中のメンバーも見られなくなります。')) return;
        const ok = await run('削除しています…', () => api('deleteFile', { file_id: f.file_id }));
        if (ok) {
          toast('削除しました。', 'success');
          loadMyFiles();
        }
      }
    });

    $('shared-list').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-play]');
      if (btn) openPlayer(btn.dataset.play);
    });
  }

  async function loadShared() {
    const box = $('shared-list');
    box.innerHTML = '<div class="empty">読み込み中…</div>';
    try {
      const data = await api('listSharedWithMe');
      if (!data.files.length) {
        box.innerHTML = '<div class="empty">共有されたファイルはまだありません。</div>';
        return;
      }
      box.innerHTML = data.files.map((f) => (
        '<div class="file-card">' +
          '<div class="file-top"><div>' +
            '<div class="file-name"><span class="badge ' + esc(f.file_type) + '">' + esc(TYPE_LABEL[f.file_type] || f.file_type) + '</span>' + esc(f.name) + '</div>' +
            '<div class="file-meta">共有元：' + esc(f.owner_nickname) + 'さん ／ ' + esc(formatDate(f.created_at)) + ' ／ ' + esc(formatBytes(f.size_bytes)) + '</div>' +
          '</div></div>' +
          '<div class="file-actions"><button type="button" class="btn-primary btn-sm" data-play="' + esc(f.file_id) + '">' + (isAudio(f) ? '▶ 再生' : '👁 開く') + '・ダウンロード</button></div>' +
        '</div>'
      )).join('');
    } catch (e) {
      box.innerHTML = '<div class="empty">' + esc(e.message) + '</div>';
    }
  }

  /* ---------- プレイヤー ---------- */
  async function openPlayer(fileId) {
    const data = await run('ファイルを読み込んでいます…', () => api('getFile', { file_id: fileId, includeContent: true }));
    if (!data) return;
    const f = data.file;
    const blob = base64ToBlob(data.base64, f.mime_type);
    state.playerBlob = blob;
    state.playerName = f.name;
    $('player-title').textContent = f.name;
    $('player-meta').textContent = (f.is_owner ? 'あなたのファイル' : '共有元：' + f.owner_nickname + 'さん') +
      ' ／ ' + formatDate(f.created_at) + ' ／ ' + formatBytes(f.size_bytes);
    const body = $('player-body');
    body.innerHTML = '';
    if (isAudio(f)) {
      const audio = document.createElement('audio');
      audio.controls = true;
      setAudioSrc(audio, blob);
      body.appendChild(audio);
    } else {
      const text = await blob.text();
      const pre = document.createElement('pre');
      pre.className = 'preview';
      pre.textContent = text.length > 20000 ? text.slice(0, 20000) + '\n…（以下省略）' : text;
      body.appendChild(pre);
    }
    openModal('modal-player');
  }

  /* ---------- メンバー管理 ---------- */
  function renderMembersShareRow(f) {
    const row = $('members-share-row');
    row.innerHTML = shareButtonsHtml(f);
  }

  function renderVisibilityInModal(f) {
    const shared = f.visibility === 'shared';
    $('members-visibility').checked = shared;
    $('members-visibility-label').textContent = shared ? '限定公開' : '非公開';
    $('members-warn').classList.toggle('hidden', shared);
    renderMembersShareRow(f);
  }

  async function openMembers(f) {
    state.membersFile = f;
    $('members-file-name').textContent = '📄 ' + f.name;
    $('members-results').innerHTML = '';
    $('members-q').value = '';
    renderVisibilityInModal(f);
    openModal('modal-members');
    await refreshMembers();
  }

  async function refreshMembers() {
    const f = state.membersFile;
    const list = $('members-list');
    list.innerHTML = '<li class="muted">読み込み中…</li>';
    try {
      const data = await api('getPermissions', { file_id: f.file_id });
      f.visibility = data.file.visibility;
      f.members_count = data.members.length;
      renderVisibilityInModal(f);
      if (!data.members.length) {
        list.innerHTML = '<li class="muted">まだ誰も追加されていません。</li>';
        return;
      }
      list.innerHTML = data.members.map((m) => (
        '<li><span>👤 ' + esc(m.nickname) + ' <span class="muted small">' + esc(m.email_masked) + ' ／ ID: ' + esc(m.user_id) + '</span></span>' +
        '<button type="button" class="btn-danger btn-sm" data-remove="' + esc(m.user_id) + '">解除</button></li>'
      )).join('');
    } catch (e) {
      list.innerHTML = '<li class="muted">' + esc(e.message) + '</li>';
    }
  }

  function setupMembers() {
    $('members-visibility').addEventListener('change', async (e) => {
      const f = state.membersFile;
      const want = e.target.checked;
      try {
        await setVisibility(f, want);
        renderVisibilityInModal(f);
        toast(want ? '限定公開にしました。' : '非公開にしました。', 'success');
      } catch (err) {
        e.target.checked = !want;
        toast(err.message, 'error');
      }
    });

    const doSearch = async () => {
      const q = $('members-q').value.trim();
      const box = $('members-results');
      if (q.length < 2) {
        toast('2文字以上で検索してください。', 'error');
        return;
      }
      box.innerHTML = '<li class="muted">検索中…</li>';
      try {
        const data = await api('searchUsers', { q: q });
        if (!data.users.length) {
          box.innerHTML = '<li class="muted">該当する会員が見つかりません。</li>';
          return;
        }
        box.innerHTML = data.users.map((u) => (
          '<li><span>👤 ' + esc(u.nickname) + ' <span class="muted small">' + esc(u.email_masked) + ' ／ ID: ' + esc(u.user_id) + '</span></span>' +
          '<button type="button" class="btn-primary btn-sm" data-add="' + esc(u.user_id) + '">追加</button></li>'
        )).join('');
      } catch (e) {
        box.innerHTML = '<li class="muted">' + esc(e.message) + '</li>';
      }
    };
    $('btn-members-search').addEventListener('click', doSearch);
    $('members-q').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        doSearch();
      }
    });

    $('members-results').addEventListener('click', async (e) => {
      const id = e.target.dataset.add;
      if (!id) return;
      e.target.disabled = true;
      try {
        const data = await api('addPermission', { file_id: state.membersFile.file_id, target: id });
        toast(data.message, 'success');
        e.target.closest('li').remove();
        await refreshMembers();
        if (!$('panel-files').classList.contains('hidden')) loadMyFiles();
      } catch (err) {
        e.target.disabled = false;
        toast(err.message, 'error');
      }
    });

    $('members-list').addEventListener('click', async (e) => {
      const id = e.target.dataset.remove;
      if (!id) return;
      e.target.disabled = true;
      try {
        const data = await api('removePermission', { file_id: state.membersFile.file_id, user_id: id });
        toast(data.message, 'success');
        await refreshMembers();
        if (!$('panel-files').classList.contains('hidden')) loadMyFiles();
      } catch (err) {
        e.target.disabled = false;
        toast(err.message, 'error');
      }
    });

    $('members-share-row').addEventListener('click', (e) => {
      const act = e.target.dataset.act;
      const f = state.membersFile;
      if (!act || !f) return;
      if (act === 'line') shareLine(f);
      else if (act === 'copy') copyLink(f);
      else if (act === 'share') webShare(f);
    });

    $('btn-player-download').addEventListener('click', () => {
      if (state.playerBlob) downloadBlob(state.playerBlob, state.playerName);
    });
  }

  /* =====================================================
   * 設定（GAS URL / 管理者設定）
   * =================================================== */
  async function openSettings() {
    $('set-gas-url').value = localStorage.getItem(LS.GAS) || '';
    $('set-gas-url').placeholder = CFG.GAS_URL || 'https://script.google.com/macros/s/xxxxx/exec';
    $('gas-test-result').textContent = '';
    const admin = state.user && state.user.role === 'admin' && !state.user.is_temp_password;
    $('admin-settings').classList.toggle('hidden', !admin);
    openModal('modal-settings');
    if (admin) {
      $('model-test-result').innerHTML = '';
      try {
        const s = await api('adminGetSettings');
        renderAdminStatus(s);
        $('set-model').value = s.geminiModel;
        $('set-tts-model').value = s.ttsModel;
        $('set-app-url').value = s.appUrl || (CFG.SHARE_BASE_URL || location.origin + location.pathname);
        $('set-gemini-key').value = '';
        fillDatalist('model-list-text', (s.modelCandidates || []).map((id) => ({ id: id, displayName: '推奨候補' })));
        fillDatalist('model-list-tts', (s.ttsModelCandidates || []).map((id) => ({ id: id, displayName: '推奨候補' })));
      } catch (e) {
        $('admin-status').textContent = e.message;
      }
    }
  }

  function renderAdminStatus(s) {
    const lines = [s.hasKey ? '✅ APIキー登録済み（' + s.keyHint + '）' : '⚠ APIキーが未登録です。'];
    if (s.activeModel && s.activeModel !== s.geminiModel) lines.push('ℹ 解析は現在「' + s.activeModel + '」に自動切替中');
    if (s.activeTtsModel && s.activeTtsModel !== s.ttsModel) lines.push('ℹ TTSは現在「' + s.activeTtsModel + '」に自動切替中');
    lines.push('サーバー ' + s.version);
    $('admin-status').textContent = lines.join(' ／ ');
  }

  function fillDatalist(id, models) {
    $(id).innerHTML = models.map((m) => '<option value="' + esc(m.id) + '">' + esc(m.displayName || '') + '</option>').join('');
  }

  function setupSettings() {
    $('btn-settings').addEventListener('click', openSettings);
    $('btn-save-gas').addEventListener('click', () => {
      const v = $('set-gas-url').value.trim();
      if (v && !/^https:\/\/script\.google\.com\/macros\/s\/.+\/exec$/.test(v)) {
        toast('GASのURLは https://script.google.com/macros/s/…/exec の形式で入力してください。', 'error');
        return;
      }
      if (v) localStorage.setItem(LS.GAS, v);
      else localStorage.removeItem(LS.GAS);
      toast('接続先を保存しました。', 'success');
    });
    $('btn-test-gas').addEventListener('click', async () => {
      const v = $('set-gas-url').value.trim();
      const prev = localStorage.getItem(LS.GAS);
      if (v) localStorage.setItem(LS.GAS, v);
      $('gas-test-result').textContent = '接続テスト中…';
      try {
        const data = await api('ping', {}, { public: true });
        $('gas-test-result').textContent = '✅ 接続OK（サーバー ' + data.version + '）';
      } catch (e) {
        $('gas-test-result').textContent = '❌ ' + e.message;
      } finally {
        if (v) {
          if (prev) localStorage.setItem(LS.GAS, prev);
          else localStorage.removeItem(LS.GAS);
        }
      }
    });
    $('btn-save-admin').addEventListener('click', async () => {
      const data = await run('保存しています…', () => api('adminSaveSettings', {
        geminiApiKey: $('set-gemini-key').value.trim(),
        geminiModel: $('set-model').value.trim(),
        ttsModel: $('set-tts-model').value.trim(),
        appUrl: $('set-app-url').value.trim()
      }));
      if (!data) return;
      $('set-gemini-key').value = '';
      renderAdminStatus(data);
      toast(data.message, 'success');
    });
    $('btn-list-models').addEventListener('click', async () => {
      const data = await run('使えるモデルを調べています…', () => api('adminListModels'));
      if (!data) return;
      fillDatalist('model-list-text', data.textModels);
      fillDatalist('model-list-tts', data.ttsModels);
      const top = (arr) => arr.slice(0, 6).map((m) => esc(m.id)).join('、') + (arr.length > 6 ? ' ほか' : '');
      $('model-test-result').innerHTML =
        '<strong>解析用（' + data.textModels.length + '件）</strong>：' + (top(data.textModels) || 'なし') + '<br>' +
        '<strong>TTS用（' + data.ttsModels.length + '件）</strong>：' + (top(data.ttsModels) || 'なし') + '<br>' +
        '<span class="muted">入力欄をタップすると一覧から選べます。選んだら「管理者設定を保存」を押してください。</span>';
      toast('モデル一覧を取得しました。', 'success');
    });
    $('btn-test-models').addEventListener('click', async () => {
      const data = await run('モデルに接続しています…', () => api('adminTestModels', {
        geminiModel: $('set-model').value.trim(),
        ttsModel: $('set-tts-model').value.trim()
      }));
      if (!data) return;
      const line = (label, r) => (r.ok ? '✅ ' : '❌ ') + label + '「' + esc(r.model) + '」' +
        (r.ok ? (r.sample ? '：' + esc(r.sample) : (r.mimeType ? '：' + esc(r.mimeType) : '')) : '：' + esc(r.error || ''));
      $('model-test-result').innerHTML = line('解析', data.text) + '<br>' + line('TTS', data.tts);
    });
  }

  /* =====================================================
   * 共通UI
   * =================================================== */
  function setupModals() {
    document.querySelectorAll('.modal').forEach((m) => {
      m.addEventListener('click', (e) => {
        if (e.target === m || e.target.hasAttribute('data-close')) {
          m.classList.add('hidden');
          if (m.id === 'modal-player') {
            const a = m.querySelector('audio');
            if (a) a.pause();
          }
        }
      });
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') document.querySelectorAll('.modal:not(.hidden)').forEach((m) => m.classList.add('hidden'));
    });
    $('btn-guide').addEventListener('click', () => openModal('modal-guide'));
    $('link-terms').addEventListener('click', (e) => {
      e.preventDefault();
      $('terms-modal-body').innerHTML = $('terms-text').innerHTML;
      openModal('modal-terms');
    });
  }

  function applyConfig() {
    const name = CFG.APP_NAME || 'おとだし工房';
    const ver = CFG.VERSION || 'v1.2.0';
    $('app-name').textContent = name;
    $('footer-name').textContent = name;
    if (CFG.APP_SUBTITLE) $('app-subtitle').textContent = CFG.APP_SUBTITLE;
    $('version-header').textContent = ver;
    $('version-footer').textContent = ver;
    $('version-login').textContent = name + ' ' + ver;
    document.title = name + ' ｜ 動画から音声・ナレーション';
  }

  async function restoreSession() {
    const params = new URLSearchParams(location.search);
    const fid = params.get('file');
    if (fid) state.pendingFileId = fid;

    const token = localStorage.getItem(LS.TOKEN);
    const userJson = localStorage.getItem(LS.USER);
    if (!token || !userJson) {
      showView('auth');
      if (fid) toast('共有されたファイルを開くにはログインしてください。');
      if (!gasUrl()) toast('最初に「⚙ 設定」からGASのURLを登録してください。');
      return;
    }
    try {
      state.token = token;
      state.user = JSON.parse(userJson);
    } catch (e) {
      clearSession();
      showView('auth');
      return;
    }
    showView(state.user.is_temp_password ? 'change' : 'app');
    try {
      const data = await api('me');
      updateUser(data.user);
      enterApp();
    } catch (e) {
      if (e.code !== 'AUTH' && e.code !== 'TEMP_PASSWORD') {
        toast(e.message, 'error');
        enterApp();
      }
    }
  }

  document.addEventListener('DOMContentLoaded', () => {
    applyConfig();
    setupPasswordToggles();
    setupModals();
    setupAuth();
    setupTabs();
    setupConvert();
    setupVoice();
    setupAi();
    setupPlacesTable();
    setupFiles();
    setupMembers();
    setupSettings();
    renderPlaces();
    restoreSession();
  });
})();

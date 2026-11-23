/**
 * おとだし工房 — バックエンド (Google Apps Script)
 * 動画→音声 / Gemini解析・ナレーション / Gemini TTS / Earth Studio / 限定公開・LINE共有
 *
 * 推奨: スプレッドシートから「拡張機能 > Apps Script」で作成したコンテナバインド型に貼り付け。
 * 初回は setup() を実行して権限を承認してください。
 */

const APP_VERSION = 'v1.1.0';
const PROPS = PropertiesService.getScriptProperties();

const SHEET = {
  USERS: 'Users',
  SESSIONS: 'Sessions',
  FILES: 'Files',
  PERMS: 'Permissions'
};

const HEADERS = {
  Users: ['user_id', 'email', 'nickname', 'password_hash', 'salt', 'is_temp_password', 'role', 'status',
          'failed_count', 'locked_until', 'agreed_at', 'created_at', 'updated_at', 'last_login_at'],
  Sessions: ['token', 'user_id', 'created_at', 'expires_at'],
  Files: ['file_id', 'drive_file_id', 'owner_id', 'name', 'mime_type', 'file_type', 'size_bytes',
          'visibility', 'description', 'created_at', 'updated_at', 'deleted'],
  Permissions: ['permission_id', 'file_id', 'owner_id', 'grantee_id', 'role', 'created_at']
};

const SESSION_DAYS = 7;
const MAX_FAILED = 5;
const LOCK_MINUTES = 15;
const HASH_ROUNDS = 500;
const INLINE_AUDIO_LIMIT = 14 * 1024 * 1024;     // これ以下は inlineData、超えたら Files API
const MAX_CONTENT_BYTES = 45 * 1024 * 1024;      // getFile で返せる最大サイズ
// Gemini モデル（2026年11月時点）。先頭から順に試し、使えないモデルは自動で次へ切り替える
// ※2.5系は「過去に利用していたユーザーのみ」に制限されたため、新規APIキーでは使えない場合がある
const MODEL_CANDIDATES = ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite', 'gemini-2.5-flash'];
const TTS_MODEL_CANDIDATES = ['gemini-3.8-flash-tts', 'gemini-3.8-flash-lite-tts', 'gemini-3.1-flash-tts-preview', 'gemini-2.5-flash-preview-tts'];
const DEFAULT_MODEL = MODEL_CANDIDATES[0];
const DEFAULT_TTS_MODEL = TTS_MODEL_CANDIDATES[0];
const ACTIVE_MODEL_CACHE_SEC = 6 * 3600;
const TTS_VOICES = ['Kore', 'Puck', 'Charon', 'Aoede', 'Fenrir', 'Leda', 'Orus', 'Zephyr',
  'Achernar', 'Achird', 'Algenib', 'Algieba', 'Alnilam', 'Autonoe', 'Callirrhoe', 'Despina',
  'Enceladus', 'Erinome', 'Gacrux', 'Iapetus', 'Laomedeia', 'Pulcherrima', 'Rasalgethi',
  'Sadachbia', 'Sadaltager', 'Schedar', 'Sulafat', 'Umbriel', 'Vindemiatrix', 'Zubenelgenubi'];
const FILE_TYPES = ['audio', 'tts', 'esp', 'json', 'text'];

/* =========================================================
 * エラー・レスポンス
 * ======================================================= */
class AppError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code || '';
  }
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function doGet() {
  return json_({ ok: true, app: 'oto-dashi', version: APP_VERSION });
}

function doPost(e) {
  let req;
  try {
    req = JSON.parse(e.postData.contents);
  } catch (err) {
    return json_({ ok: false, error: '不正なリクエストです。' });
  }
  const action = String(req.action || '');
  const payload = req.payload || {};
  try {
    if (PUBLIC_ACTIONS[action]) {
      return json_(Object.assign({ ok: true }, PUBLIC_ACTIONS[action](payload)));
    }
    if (!AUTH_ACTIONS[action]) throw new AppError('不明な操作です: ' + action);
    const ctx = requireSession_(req.token, action);
    return json_(Object.assign({ ok: true }, AUTH_ACTIONS[action](ctx, payload)));
  } catch (err) {
    console.error(action, err && err.stack ? err.stack : err);
    return json_({ ok: false, error: err.message || String(err), code: err.code || '' });
  }
}

const PUBLIC_ACTIONS = {
  ping: () => ({ version: APP_VERSION, time: new Date().toISOString() }),
  register: register_,
  login: login_,
  forgotPassword: forgotPassword_
};

const AUTH_ACTIONS = {
  me: (ctx) => ({ user: publicUser_(ctx.user) }),
  logout: logout_,
  changePassword: changePassword_,
  saveFile: saveFile_,
  listMyFiles: listMyFiles_,
  listSharedWithMe: listSharedWithMe_,
  getFile: getFile_,
  setVisibility: setVisibility_,
  getPermissions: getPermissions_,
  addPermission: addPermission_,
  removePermission: removePermission_,
  searchUsers: searchUsers_,
  deleteFile: deleteFile_,
  geminiAnalyze: geminiAnalyze_,
  geminiNarration: geminiNarration_,
  geminiGeocode: geminiGeocode_,
  tts: tts_,
  adminGetSettings: adminGetSettings_,
  adminSaveSettings: adminSaveSettings_,
  adminListModels: adminListModels_,
  adminTestModels: adminTestModels_
};

/* =========================================================
 * スプレッドシート ヘルパー
 * ======================================================= */
function ss_() {
  const id = PROPS.getProperty('SPREADSHEET_ID');
  if (id) return SpreadsheetApp.openById(id);
  const active = SpreadsheetApp.getActiveSpreadsheet();
  if (!active) throw new AppError('スプレッドシートが見つかりません。setup() を実行してください。');
  return active;
}

function sheet_(name) {
  const book = ss_();
  let sh = book.getSheetByName(name);
  if (!sh) {
    sh = book.insertSheet(name);
    sh.appendRow(HEADERS[name]);
    sh.setFrozenRows(1);
    sh.getRange(1, 1, 1, HEADERS[name].length).setFontWeight('bold').setBackground('#e8eefc');
  }
  return sh;
}

function readAll_(name) {
  const sh = sheet_(name);
  const values = sh.getDataRange().getValues();
  if (values.length < 2) return [];
  const head = values[0];
  const rows = [];
  for (let i = 1; i < values.length; i++) {
    const o = { _row: i + 1 };
    for (let j = 0; j < head.length; j++) o[head[j]] = values[i][j];
    rows.push(o);
  }
  return rows;
}

function appendObj_(name, obj) {
  sheet_(name).appendRow(HEADERS[name].map(k => (obj[k] === undefined || obj[k] === null) ? '' : obj[k]));
}

function updateObj_(name, row, obj) {
  const sh = sheet_(name);
  const h = HEADERS[name];
  const range = sh.getRange(row, 1, 1, h.length);
  const cur = range.getValues()[0];
  h.forEach((k, j) => {
    if (Object.prototype.hasOwnProperty.call(obj, k)) cur[j] = obj[k];
  });
  range.setValues([cur]);
}

function deleteRows_(name, rowNumbers) {
  const sh = sheet_(name);
  rowNumbers.sort((a, b) => b - a).forEach(r => sh.deleteRow(r));
}

function withLock_(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

function nowIso_() {
  return new Date().toISOString();
}

function toIso_(v) {
  if (v instanceof Date) return v.toISOString();
  return v ? String(v) : '';
}

function bool_(v) {
  return v === true || v === 'TRUE' || v === 'true' || v === 1;
}

/** 数式インジェクション対策 + 長さ制限 */
function cell_(v, max) {
  let s = String(v === undefined || v === null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').trim();
  if (max) s = s.slice(0, max);
  if (/^[=+\-@]/.test(s)) s = "'" + s;
  return s;
}

function shortId_() {
  return Utilities.getUuid().replace(/-/g, '').slice(0, 16);
}

/* =========================================================
 * パスワード・認証
 * ======================================================= */
function toHex_(bytes) {
  return bytes.map(b => ((b + 256) % 256).toString(16).padStart(2, '0')).join('');
}

function randomBytes_(n) {
  let out = [];
  while (out.length < n) {
    out = out.concat(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256,
      Utilities.getUuid() + Date.now() + Math.random()));
  }
  return out.slice(0, n).map(b => (b + 256) % 256);
}

function genSalt_() {
  return toHex_(randomBytes_(16));
}

function hashPassword_(pw, salt) {
  let bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, salt + ':' + pw, Utilities.Charset.UTF_8);
  for (let i = 0; i < HASH_ROUNDS; i++) {
    bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, bytes);
  }
  return toHex_(bytes);
}

function genTempPassword_() {
  const letters = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ';
  const digits = '23456789';
  const all = letters + digits;
  const rb = randomBytes_(10);
  let pw = '';
  for (let i = 0; i < 10; i++) pw += all[rb[i] % all.length];
  if (!/[0-9]/.test(pw)) pw = pw.slice(0, 9) + digits[rb[0] % digits.length];
  if (!/[a-zA-Z]/.test(pw)) pw = letters[rb[1] % letters.length] + pw.slice(1);
  return pw;
}

function validatePassword_(pw) {
  if (typeof pw !== 'string' || pw.length < 8 || pw.length > 64) {
    throw new AppError('パスワードは8〜64文字で入力してください。');
  }
  if (!/[a-zA-Z]/.test(pw) || !/[0-9]/.test(pw)) {
    throw new AppError('パスワードには英字と数字の両方を含めてください。');
  }
}

function normEmail_(email) {
  return String(email || '').trim().toLowerCase();
}

function validEmail_(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254;
}

function findUserByEmail_(email) {
  return readAll_(SHEET.USERS).find(u => normEmail_(u.email) === email) || null;
}

function findUserById_(id) {
  return readAll_(SHEET.USERS).find(u => String(u.user_id) === String(id)) || null;
}

function publicUser_(u) {
  return {
    user_id: u.user_id,
    email: u.email,
    nickname: u.nickname,
    role: u.role || 'member',
    is_temp_password: bool_(u.is_temp_password)
  };
}

function maskEmail_(email) {
  const s = String(email);
  const at = s.indexOf('@');
  if (at < 1) return '***';
  return s.slice(0, 1) + '***' + s.slice(at);
}

function isAdminEmail_(email) {
  const list = String(PROPS.getProperty('ADMIN_EMAILS') || '')
    .split(',').map(s => normEmail_(s)).filter(Boolean);
  return list.indexOf(email) >= 0;
}

function sendTempMail_(email, nickname, tempPw, kind) {
  const appName = 'おとだし工房';
  const appUrl = PROPS.getProperty('APP_URL') || '';
  const subject = kind === 'register'
    ? '【' + appName + '】仮パスワードのお知らせ（会員登録）'
    : '【' + appName + '】仮パスワード再発行のお知らせ';
  const body = [
    nickname + ' 様',
    '',
    kind === 'register' ? appName + ' へのご登録ありがとうございます。' : 'パスワード再発行のご依頼を受け付けました。',
    '以下の仮パスワードでログインしてください。',
    '',
    '　仮パスワード： ' + tempPw,
    '',
    'ログイン後、本パスワードの設定画面が表示されます。設定が完了するまで他の機能はご利用いただけません。',
    appUrl ? 'ログインページ： ' + appUrl : '',
    '',
    '※このメールにお心当たりがない場合は破棄してください。',
    '※本メールは送信専用です。'
  ].join('\n');
  MailApp.sendEmail({ to: email, subject: subject, body: body, name: appName });
}

function register_(p) {
  const email = normEmail_(p.email);
  const nickname = cell_(p.nickname, 30);
  if (!validEmail_(email)) throw new AppError('メールアドレスの形式が正しくありません。');
  if (!nickname) throw new AppError('ニックネームを入力してください。');
  const ag = p.agreements || {};
  if (!(ag.disclaimer === true && ag.selfResponsibility === true && ag.disputes === true)) {
    throw new AppError('すべての同意項目にチェックしてください。');
  }
  return withLock_(() => {
    if (findUserByEmail_(email)) {
      throw new AppError('このメールアドレスは登録済みです。パスワードを忘れた場合は再発行してください。');
    }
    const isFirstUser = readAll_(SHEET.USERS).length === 0;
    const temp = genTempPassword_();
    const salt = genSalt_();
    sendTempMail_(email, nickname, temp, 'register');
    const now = nowIso_();
    appendObj_(SHEET.USERS, {
      user_id: 'U' + shortId_(),
      email: email,
      nickname: nickname,
      password_hash: hashPassword_(temp, salt),
      salt: salt,
      is_temp_password: true,
      role: (isFirstUser || isAdminEmail_(email)) ? 'admin' : 'member',
      status: 'active',
      failed_count: 0,
      locked_until: 0,
      agreed_at: now,
      created_at: now,
      updated_at: now,
      last_login_at: ''
    });
    return { message: '仮パスワードを ' + email + ' 宛に送信しました。メールをご確認ください。' };
  });
}

function login_(p) {
  const email = normEmail_(p.email);
  const pw = String(p.password || '');
  const generic = 'メールアドレスまたはパスワードが正しくありません。';
  return withLock_(() => {
    const u = findUserByEmail_(email);
    if (!u) throw new AppError(generic);
    if (u.status !== 'active') throw new AppError('このアカウントは利用停止中です。');
    const lockedUntil = Number(u.locked_until) || 0;
    if (lockedUntil > Date.now()) {
      const min = Math.ceil((lockedUntil - Date.now()) / 60000);
      throw new AppError('ログイン失敗が続いたためロック中です。約' + min + '分後に再度お試しください。');
    }
    if (hashPassword_(pw, u.salt) !== u.password_hash) {
      const failed = (Number(u.failed_count) || 0) + 1;
      const upd = { failed_count: failed, updated_at: nowIso_() };
      if (failed >= MAX_FAILED) {
        upd.failed_count = 0;
        upd.locked_until = Date.now() + LOCK_MINUTES * 60000;
      }
      updateObj_(SHEET.USERS, u._row, upd);
      throw new AppError(failed >= MAX_FAILED
        ? 'ログインに' + MAX_FAILED + '回失敗したため、' + LOCK_MINUTES + '分間ロックしました。'
        : generic);
    }
    updateObj_(SHEET.USERS, u._row, { failed_count: 0, locked_until: 0, last_login_at: nowIso_() });
    cleanupSessions_();
    const token = createSession_(u.user_id);
    return { token: token, user: publicUser_(u) };
  });
}

function createSession_(userId) {
  const token = Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '');
  appendObj_(SHEET.SESSIONS, {
    token: token,
    user_id: userId,
    created_at: nowIso_(),
    expires_at: Date.now() + SESSION_DAYS * 86400000
  });
  return token;
}

function cleanupSessions_() {
  const now = Date.now();
  const rows = readAll_(SHEET.SESSIONS).filter(s => (Number(s.expires_at) || 0) < now).map(s => s._row);
  if (rows.length) deleteRows_(SHEET.SESSIONS, rows);
}

function deleteSessionsOfUser_(userId, exceptToken) {
  const rows = readAll_(SHEET.SESSIONS)
    .filter(s => String(s.user_id) === String(userId) && s.token !== exceptToken)
    .map(s => s._row);
  if (rows.length) deleteRows_(SHEET.SESSIONS, rows);
}

function requireSession_(token, action) {
  if (!token) throw new AppError('ログインしてください。', 'AUTH');
  const s = readAll_(SHEET.SESSIONS).find(r => r.token === token);
  if (!s || (Number(s.expires_at) || 0) < Date.now()) {
    throw new AppError('セッションの有効期限が切れました。再度ログインしてください。', 'AUTH');
  }
  const u = findUserById_(s.user_id);
  if (!u || u.status !== 'active') throw new AppError('アカウントが無効です。', 'AUTH');
  if (bool_(u.is_temp_password) && ['me', 'logout', 'changePassword'].indexOf(action) < 0) {
    throw new AppError('本パスワードを設定してください。', 'TEMP_PASSWORD');
  }
  return { token: token, session: s, user: u };
}

function logout_(ctx) {
  withLock_(() => {
    const s = readAll_(SHEET.SESSIONS).find(r => r.token === ctx.token);
    if (s) deleteRows_(SHEET.SESSIONS, [s._row]);
  });
  return { message: 'ログアウトしました。' };
}

function changePassword_(ctx, p) {
  const current = String(p.currentPassword || '');
  const next = String(p.newPassword || '');
  validatePassword_(next);
  if (current === next) throw new AppError('現在と異なるパスワードを設定してください。');
  return withLock_(() => {
    const u = findUserById_(ctx.user.user_id);
    if (hashPassword_(current, u.salt) !== u.password_hash) {
      throw new AppError('現在の（仮）パスワードが正しくありません。');
    }
    const salt = genSalt_();
    updateObj_(SHEET.USERS, u._row, {
      password_hash: hashPassword_(next, salt),
      salt: salt,
      is_temp_password: false,
      updated_at: nowIso_()
    });
    deleteSessionsOfUser_(u.user_id, ctx.token);
    const fresh = findUserById_(u.user_id);
    return { message: 'パスワードを設定しました。', user: publicUser_(fresh) };
  });
}

function forgotPassword_(p) {
  const email = normEmail_(p.email);
  const msg = '登録済みのメールアドレスであれば、新しい仮パスワードを送信しました。メールをご確認ください。';
  if (!validEmail_(email)) throw new AppError('メールアドレスの形式が正しくありません。');
  withLock_(() => {
    const u = findUserByEmail_(email);
    if (!u || u.status !== 'active') return;
    const temp = genTempPassword_();
    const salt = genSalt_();
    sendTempMail_(email, u.nickname, temp, 'reset');
    updateObj_(SHEET.USERS, u._row, {
      password_hash: hashPassword_(temp, salt),
      salt: salt,
      is_temp_password: true,
      failed_count: 0,
      locked_until: 0,
      updated_at: nowIso_()
    });
    deleteSessionsOfUser_(u.user_id, null);
  });
  return { message: msg };
}

/* =========================================================
 * Drive / ファイル管理
 * ======================================================= */
function rootFolder_() {
  const id = PROPS.getProperty('ROOT_FOLDER_ID');
  if (id) {
    try {
      return DriveApp.getFolderById(id);
    } catch (e) { /* 再作成 */ }
  }
  const folder = DriveApp.createFolder('OtoDashi_Data');
  PROPS.setProperty('ROOT_FOLDER_ID', folder.getId());
  return folder;
}

function userFolder_(userId) {
  const root = rootFolder_();
  const it = root.getFoldersByName(userId);
  return it.hasNext() ? it.next() : root.createFolder(userId);
}

function safeFileName_(name, fallback) {
  let s = String(name || '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim();
  if (!s) s = fallback;
  return s.slice(0, 120);
}

function saveBlobAsFile_(user, blob, fileType, description) {
  if (FILE_TYPES.indexOf(fileType) < 0) throw new AppError('ファイル種別が不正です。');
  const f = userFolder_(user.user_id).createFile(blob);
  f.setDescription(String(description || '').slice(0, 500));
  const now = nowIso_();
  const rec = {
    file_id: 'F' + shortId_(),
    drive_file_id: f.getId(),
    owner_id: user.user_id,
    name: cell_(blob.getName(), 120),
    mime_type: blob.getContentType(),
    file_type: fileType,
    size_bytes: blob.getBytes().length,
    visibility: 'private',
    description: cell_(description, 500),
    created_at: now,
    updated_at: now,
    deleted: false
  };
  withLock_(() => appendObj_(SHEET.FILES, rec));
  return rec;
}

function fileOut_(f, extra) {
  return Object.assign({
    file_id: f.file_id,
    name: String(f.name).replace(/^'/, ''),
    mime_type: f.mime_type,
    file_type: f.file_type,
    size_bytes: Number(f.size_bytes) || 0,
    visibility: f.visibility || 'private',
    description: String(f.description || '').replace(/^'/, ''),
    owner_id: f.owner_id,
    created_at: toIso_(f.created_at),
    updated_at: toIso_(f.updated_at)
  }, extra || {});
}

function findFile_(fileId) {
  const f = readAll_(SHEET.FILES).find(r => r.file_id === fileId && !bool_(r.deleted));
  if (!f) throw new AppError('ファイルが見つかりません。');
  return f;
}

function requireOwner_(user, f) {
  if (String(f.owner_id) !== String(user.user_id)) throw new AppError('このファイルを操作する権限がありません。');
}

function canAccess_(user, f) {
  if (String(f.owner_id) === String(user.user_id)) return true;
  if (f.visibility !== 'shared') return false;
  return readAll_(SHEET.PERMS).some(p => p.file_id === f.file_id && String(p.grantee_id) === String(user.user_id));
}

function saveFile_(ctx, p) {
  if (!p.base64) throw new AppError('ファイルデータがありません。');
  const fileType = String(p.fileType || 'audio');
  const mime = String(p.mimeType || 'application/octet-stream').slice(0, 100);
  const bytes = Utilities.base64Decode(String(p.base64));
  if (bytes.length > MAX_CONTENT_BYTES) throw new AppError('ファイルが大きすぎます（上限45MB）。');
  const blob = Utilities.newBlob(bytes, mime, safeFileName_(p.name, 'file_' + Date.now()));
  const rec = saveBlobAsFile_(ctx.user, blob, fileType, p.description);
  return { file: fileOut_(rec, { members_count: 0 }) };
}

function listMyFiles_(ctx) {
  const uid = String(ctx.user.user_id);
  const perms = readAll_(SHEET.PERMS);
  const files = readAll_(SHEET.FILES)
    .filter(f => String(f.owner_id) === uid && !bool_(f.deleted))
    .map(f => fileOut_(f, { members_count: perms.filter(p => p.file_id === f.file_id).length }))
    .sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
  return { files: files };
}

function listSharedWithMe_(ctx) {
  const uid = String(ctx.user.user_id);
  const myPerms = readAll_(SHEET.PERMS).filter(p => String(p.grantee_id) === uid);
  const ids = {};
  myPerms.forEach(p => { ids[p.file_id] = true; });
  const users = readAll_(SHEET.USERS);
  const nick = {};
  users.forEach(u => { nick[u.user_id] = u.nickname; });
  const files = readAll_(SHEET.FILES)
    .filter(f => ids[f.file_id] && f.visibility === 'shared' && !bool_(f.deleted))
    .map(f => fileOut_(f, { owner_nickname: nick[f.owner_id] || '（退会済み）' }))
    .sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
  return { files: files };
}

function getFile_(ctx, p) {
  const f = findFile_(String(p.file_id || ''));
  if (!canAccess_(ctx.user, f)) throw new AppError('このファイルを閲覧する権限がありません。', 'FORBIDDEN');
  const owner = findUserById_(f.owner_id);
  const out = { file: fileOut_(f, { owner_nickname: owner ? owner.nickname : '', is_owner: String(f.owner_id) === String(ctx.user.user_id) }) };
  if (p.includeContent) {
    const blob = DriveApp.getFileById(f.drive_file_id).getBlob();
    const bytes = blob.getBytes();
    if (bytes.length > MAX_CONTENT_BYTES) throw new AppError('ファイルが大きすぎて取得できません。');
    out.base64 = Utilities.base64Encode(bytes);
  }
  return out;
}

function setVisibility_(ctx, p) {
  const vis = p.visibility === 'shared' ? 'shared' : 'private';
  return withLock_(() => {
    const f = findFile_(String(p.file_id || ''));
    requireOwner_(ctx.user, f);
    updateObj_(SHEET.FILES, f._row, { visibility: vis, updated_at: nowIso_() });
    return { file_id: f.file_id, visibility: vis };
  });
}

function getPermissions_(ctx, p) {
  const f = findFile_(String(p.file_id || ''));
  requireOwner_(ctx.user, f);
  const users = readAll_(SHEET.USERS);
  const members = readAll_(SHEET.PERMS)
    .filter(x => x.file_id === f.file_id)
    .map(x => {
      const u = users.find(uu => String(uu.user_id) === String(x.grantee_id));
      return {
        permission_id: x.permission_id,
        user_id: x.grantee_id,
        nickname: u ? u.nickname : '（退会済み）',
        email_masked: u ? maskEmail_(u.email) : '',
        created_at: toIso_(x.created_at)
      };
    });
  return { file: fileOut_(f), members: members };
}

function addPermission_(ctx, p) {
  return withLock_(() => {
    const f = findFile_(String(p.file_id || ''));
    requireOwner_(ctx.user, f);
    const key = String(p.target || '').trim();
    if (!key) throw new AppError('追加する会員を指定してください。');
    const target = key.indexOf('@') > 0 ? findUserByEmail_(normEmail_(key)) : findUserById_(key);
    if (!target || target.status !== 'active') throw new AppError('該当する会員が見つかりません。');
    if (String(target.user_id) === String(ctx.user.user_id)) throw new AppError('自分自身は追加できません。');
    const exists = readAll_(SHEET.PERMS).some(x => x.file_id === f.file_id && String(x.grantee_id) === String(target.user_id));
    if (exists) throw new AppError('すでにメンバーに追加されています。');
    appendObj_(SHEET.PERMS, {
      permission_id: 'P' + shortId_(),
      file_id: f.file_id,
      owner_id: ctx.user.user_id,
      grantee_id: target.user_id,
      role: 'viewer',
      created_at: nowIso_()
    });
    return { message: target.nickname + ' さんを追加しました。' };
  });
}

function removePermission_(ctx, p) {
  return withLock_(() => {
    const f = findFile_(String(p.file_id || ''));
    requireOwner_(ctx.user, f);
    const rows = readAll_(SHEET.PERMS)
      .filter(x => x.file_id === f.file_id && String(x.grantee_id) === String(p.user_id))
      .map(x => x._row);
    if (!rows.length) throw new AppError('メンバーが見つかりません。');
    deleteRows_(SHEET.PERMS, rows);
    return { message: '共有を解除しました。' };
  });
}

/** 会員検索：メールアドレス完全一致 / ユーザーID完全一致 / ニックネーム部分一致（2文字以上） */
function searchUsers_(ctx, p) {
  const q = String(p.q || '').trim();
  if (q.length < 2) throw new AppError('2文字以上で検索してください。');
  const qEmail = normEmail_(q);
  const qLower = q.toLowerCase();
  const me = String(ctx.user.user_id);
  const results = readAll_(SHEET.USERS)
    .filter(u => u.status === 'active' && String(u.user_id) !== me)
    .filter(u => normEmail_(u.email) === qEmail || String(u.user_id) === q ||
      String(u.nickname).toLowerCase().indexOf(qLower) >= 0)
    .slice(0, 10)
    .map(u => ({ user_id: u.user_id, nickname: u.nickname, email_masked: maskEmail_(u.email) }));
  return { users: results };
}

function deleteFile_(ctx, p) {
  return withLock_(() => {
    const f = findFile_(String(p.file_id || ''));
    requireOwner_(ctx.user, f);
    try {
      DriveApp.getFileById(f.drive_file_id).setTrashed(true);
    } catch (e) { /* 既に削除済み */ }
    updateObj_(SHEET.FILES, f._row, { deleted: true, visibility: 'private', updated_at: nowIso_() });
    const rows = readAll_(SHEET.PERMS).filter(x => x.file_id === f.file_id).map(x => x._row);
    if (rows.length) deleteRows_(SHEET.PERMS, rows);
    return { message: '削除しました。' };
  });
}

/* =========================================================
 * Gemini API
 * ======================================================= */
function geminiKey_() {
  const k = PROPS.getProperty('GEMINI_API_KEY');
  if (!k) throw new AppError('Gemini APIキーが未設定です。管理者が設定画面から登録してください。');
  return k;
}

function model_() {
  return PROPS.getProperty('GEMINI_MODEL') || DEFAULT_MODEL;
}

function ttsModel_() {
  return PROPS.getProperty('GEMINI_TTS_MODEL') || DEFAULT_TTS_MODEL;
}

function normModelName_(m) {
  return String(m || '').trim().replace(/^models\//, '');
}

function callGemini_(model, body) {
  const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(normModelName_(model)) + ':generateContent';
  const res = UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    headers: { 'x-goog-api-key': geminiKey_() },
    payload: JSON.stringify(body),
    muteHttpExceptions: true
  });
  const code = res.getResponseCode();
  const text = res.getContentText();
  if (code !== 200) {
    let msg = text;
    try { msg = JSON.parse(text).error.message; } catch (e) { /* noop */ }
    const err = new AppError('Gemini API エラー (' + code + ' / ' + model + '): ' + String(msg).slice(0, 300));
    err.httpCode = code;
    err.rawMessage = String(msg);
    throw err;
  }
  return JSON.parse(text);
}

/** モデルが「存在しない・使えない」ことを示すエラーか（このときだけ次の候補へ切り替える） */
function isModelUnavailable_(err) {
  const code = err.httpCode || 0;
  const msg = String(err.rawMessage || err.message || '');
  if (code === 404) return true;
  if (code === 403 && /model|access|permission|allowlist|not available/i.test(msg)) return true;
  if (code === 400 && /model|not found|not supported|unsupported|is not available|deprecated|response modalit/i.test(msg)) return true;
  return false;
}

/**
 * 候補モデルを順に試して generateContent を呼ぶ。
 * kind: 'text'（解析・台本・座標）/ 'tts'（音声合成）
 * 一度成功したモデルは6時間キャッシュし、次回から最初に使う。
 */
function callGeminiAuto_(kind, body) {
  const cache = CacheService.getScriptCache();
  const cacheKey = 'ACTIVE_MODEL_' + kind;
  const configured = normModelName_(kind === 'tts' ? ttsModel_() : model_());
  const candidates = kind === 'tts' ? TTS_MODEL_CANDIDATES : MODEL_CANDIDATES;
  const order = [];
  [cache.get(cacheKey), configured].concat(candidates).forEach(m => {
    const n = normModelName_(m);
    if (n && order.indexOf(n) < 0) order.push(n);
  });
  let lastErr = null;
  for (let i = 0; i < order.length; i++) {
    try {
      const resp = callGemini_(order[i], body);
      cache.put(cacheKey, order[i], ACTIVE_MODEL_CACHE_SEC);
      if (order[i] !== configured) {
        console.warn('モデル ' + configured + ' が使えないため ' + order[i] + ' で実行しました。');
      }
      return resp;
    } catch (err) {
      lastErr = err;
      if (!isModelUnavailable_(err)) throw err;
      console.warn('モデル使用不可: ' + order[i] + ' → ' + err.message);
      if (cache.get(cacheKey) === order[i]) cache.remove(cacheKey);
    }
  }
  throw new AppError('利用できるGeminiモデルが見つかりませんでした。管理者設定の「モデル一覧を取得」で使えるモデルを選んでください。（最後のエラー: ' +
    (lastErr ? lastErr.message : '不明') + '）');
}

function responseText_(resp) {
  const c = resp.candidates && resp.candidates[0];
  if (!c || !c.content || !c.content.parts) {
    const reason = c && c.finishReason ? c.finishReason : (resp.promptFeedback ? JSON.stringify(resp.promptFeedback) : '不明');
    throw new AppError('Geminiから応答テキストが得られませんでした（' + reason + '）。');
  }
  return c.content.parts.filter(p => p.text).map(p => p.text).join('');
}

function parseJsonText_(text) {
  let s = String(text).trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    return JSON.parse(s);
  } catch (e) {
    const m = s.match(/\{[\s\S]*\}/);
    if (m) return JSON.parse(m[0]);
    throw new AppError('AIの応答を解析できませんでした。もう一度お試しください。');
  }
}

/** Gemini Files API（resumable upload） */
function uploadToGeminiFiles_(blob) {
  const key = geminiKey_();
  const bytes = blob.getBytes();
  const start = UrlFetchApp.fetch('https://generativelanguage.googleapis.com/upload/v1beta/files', {
    method: 'post',
    contentType: 'application/json',
    headers: {
      'x-goog-api-key': key,
      'X-Goog-Upload-Protocol': 'resumable',
      'X-Goog-Upload-Command': 'start',
      'X-Goog-Upload-Header-Content-Length': String(bytes.length),
      'X-Goog-Upload-Header-Content-Type': blob.getContentType()
    },
    payload: JSON.stringify({ file: { display_name: blob.getName() } }),
    muteHttpExceptions: true
  });
  if (start.getResponseCode() !== 200) {
    throw new AppError('Gemini Files API 開始エラー: ' + start.getContentText().slice(0, 300));
  }
  const headers = start.getAllHeaders();
  let uploadUrl = '';
  Object.keys(headers).forEach(k => {
    if (k.toLowerCase() === 'x-goog-upload-url') uploadUrl = headers[k];
  });
  if (!uploadUrl) throw new AppError('Gemini Files API のアップロードURLを取得できませんでした。');
  const up = UrlFetchApp.fetch(uploadUrl, {
    method: 'post',
    contentType: blob.getContentType(),
    headers: { 'X-Goog-Upload-Offset': '0', 'X-Goog-Upload-Command': 'upload, finalize' },
    payload: bytes,
    muteHttpExceptions: true
  });
  if (up.getResponseCode() !== 200) {
    throw new AppError('Gemini Files API アップロードエラー: ' + up.getContentText().slice(0, 300));
  }
  let file = JSON.parse(up.getContentText()).file;
  for (let i = 0; i < 30 && file.state && file.state !== 'ACTIVE'; i++) {
    if (file.state === 'FAILED') throw new AppError('Gemini側でファイル処理に失敗しました。');
    Utilities.sleep(2000);
    const r = UrlFetchApp.fetch('https://generativelanguage.googleapis.com/v1beta/' + file.name, {
      headers: { 'x-goog-api-key': key }, muteHttpExceptions: true
    });
    file = JSON.parse(r.getContentText());
  }
  return file;
}

function mediaPart_(blob) {
  const size = blob.getBytes().length;
  if (size <= INLINE_AUDIO_LIMIT) {
    return { inlineData: { mimeType: blob.getContentType(), data: Utilities.base64Encode(blob.getBytes()) } };
  }
  const file = uploadToGeminiFiles_(blob);
  return { fileData: { mimeType: file.mimeType || blob.getContentType(), fileUri: file.uri } };
}

const NARRATION_RULES = [
  'あなたはプロのナレーション原稿作家です。',
  '【ナレーション本文の出力ルール（厳守）】',
  '- ナレーション本文は、ナレーターがそのまま読み上げるセリフ本文のみとする。',
  '- 「はい、承知いたしました」「かしこまりました」「以下の文章を読み上げてください」「ナレーション：」「原稿：」などの前置き・返事・説明・見出し・ラベル・メタ指示文を一切含めない。',
  '- ト書き、括弧書きの演出指示（例：（BGM）（間））、話者名、箇条書き記号、Markdown記法、絵文字、URLを含めない。',
  '- 最初の文字からセリフ本文を始め、最後の文字でセリフ本文を終える。末尾に補足・注釈・質問を付けない。',
  '- 自然な日本語の話し言葉で、句読点を適切に用いて読み上げやすくする。'
].join('\n');

const STYLE_TEXT = {
  documentary: '落ち着いたドキュメンタリー番組調',
  travel: '明るく親しみやすい旅番組調',
  gentle: 'やさしく語りかける、ゆったりした口調',
  news: '簡潔で正確なニュース調',
  family: '家族や友人に向けた、あたたかい思い出語り調'
};

function lengthText_(len) {
  const m = { '30': '約30秒（日本語で約150文字）', '60': '約1分（約300文字）', '180': '約3分（約900文字）' };
  return m[String(len)] || '元の音声の長さに見合う分量';
}

/** 前置き・ラベル・演出指示を除去する安全網 */
function cleanNarration_(text) {
  let s = String(text || '').replace(/\r/g, '').trim();
  s = s.replace(/^```[a-z]*\s*/i, '').replace(/\s*```$/, '');
  const prefacePatterns = [
    /^(はい|了解|承知|かしこまり|わかりました|分かりました)[^\n。]*[。！!]?\s*/,
    /^以下[^\n]*(です|ます|ください|とおり|通り)[。:：]?\s*/,
    /^(ナレーション|ナレーション原稿|原稿|台本|読み上げ文|本文)\s*[:：]\s*/,
    /^#+\s*[^\n]*\n/,
    /^[-*]{3,}\s*\n/
  ];
  let changed = true;
  while (changed) {
    changed = false;
    prefacePatterns.forEach(re => {
      const n = s.replace(re, '');
      if (n !== s) { s = n.trim(); changed = true; }
    });
  }
  s = s.replace(/[（(\[［【][^）)\]］】]{0,20}(BGM|ＢＧＭ|SE|効果音|間|音楽|ナレーター|N)[^）)\]］】]{0,20}[）)\]］】]/g, '');
  s = s.replace(/^\s*(ナレーター|ナレーション|N)\s*[:：]\s*/gm, '');
  s = s.replace(/[*_#>`]/g, '');
  s = s.replace(/https?:\/\/\S+/g, '');
  s = s.replace(/^[「『]([\s\S]*)[」』]$/, '$1');
  s = s.replace(/\n{3,}/g, '\n\n').trim();
  return s;
}

function geminiAnalyze_(ctx, p) {
  const f = findFile_(String(p.file_id || ''));
  if (!canAccess_(ctx.user, f)) throw new AppError('このファイルを解析する権限がありません。');
  const blob = DriveApp.getFileById(f.drive_file_id).getBlob();
  const style = STYLE_TEXT[p.style] || STYLE_TEXT.documentary;
  const memo = String(p.memo || '').slice(0, 3000);
  const prompt = [
    'この音声（動画から抽出した音声）を解析し、指定のJSONスキーマで出力してください。',
    '1. transcript: 音声の文字起こし（話者が複数なら改行で区切る。聞き取れない箇所は「…」）。',
    '2. summary: 内容の要約（200〜400文字）。',
    '3. narration: この動画に付けるナレーション本文。口調は「' + style + '」、分量は' + lengthText_(p.length) + '。',
    '   narration にはシステム指示の【ナレーション本文の出力ルール】を厳格に適用すること。',
    '4. places: 音声内で言及された、または内容から明確に特定できる地名・施設名。',
    '   lat/lng は世界測地系の10進数。time_sec は音声内でその場所が話題になった秒数（不明なら -1）。',
    '   description は20〜60文字の説明。特定できない場合は空配列。',
    memo ? '【制作者からのメモ・指示】\n' + memo : ''
  ].join('\n');
  const schema = {
    type: 'OBJECT',
    properties: {
      transcript: { type: 'STRING' },
      summary: { type: 'STRING' },
      narration: { type: 'STRING' },
      places: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            name: { type: 'STRING' },
            lat: { type: 'NUMBER' },
            lng: { type: 'NUMBER' },
            time_sec: { type: 'NUMBER' },
            description: { type: 'STRING' }
          },
          required: ['name', 'lat', 'lng']
        }
      }
    },
    required: ['transcript', 'summary', 'narration', 'places']
  };
  const resp = callGeminiAuto_('text', {
    systemInstruction: { parts: [{ text: NARRATION_RULES }] },
    contents: [{ role: 'user', parts: [mediaPart_(blob), { text: prompt }] }],
    generationConfig: { temperature: 0.6, responseMimeType: 'application/json', responseSchema: schema }
  });
  const data = parseJsonText_(responseText_(resp));
  const places = (data.places || [])
    .filter(x => isFinite(Number(x.lat)) && isFinite(Number(x.lng)))
    .map(x => ({
      name: String(x.name || '').slice(0, 80),
      lat: Number(x.lat),
      lng: Number(x.lng),
      time_sec: isFinite(Number(x.time_sec)) ? Number(x.time_sec) : -1,
      description: String(x.description || '').slice(0, 120)
    }));
  return {
    transcript: String(data.transcript || ''),
    summary: String(data.summary || ''),
    narration: cleanNarration_(data.narration),
    places: places
  };
}

function geminiNarration_(ctx, p) {
  const source = String(p.source || '').slice(0, 20000);
  const memo = String(p.memo || '').slice(0, 3000);
  if (!source && !memo) throw new AppError('元になる文字起こし・要約、またはメモを入力してください。');
  const style = STYLE_TEXT[p.style] || STYLE_TEXT.documentary;
  const prompt = [
    '次の素材をもとにナレーション本文を作成してください。',
    '口調：' + style,
    '分量：' + lengthText_(p.length),
    memo ? '制作者の指示：' + memo : '',
    '--- 素材ここから ---',
    source,
    '--- 素材ここまで ---',
    '出力はナレーション本文のみ。'
  ].join('\n');
  const resp = callGeminiAuto_('text', {
    systemInstruction: { parts: [{ text: NARRATION_RULES }] },
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: { temperature: 0.8 }
  });
  return { narration: cleanNarration_(responseText_(resp)) };
}

function geminiGeocode_(ctx, p) {
  const names = (p.names || []).map(n => String(n).slice(0, 80)).filter(Boolean).slice(0, 30);
  if (!names.length) throw new AppError('地名を入力してください。');
  const resp = callGeminiAuto_('text', {
    contents: [{ role: 'user', parts: [{ text: '次の地名・施設名それぞれの代表地点の緯度経度（世界測地系・10進数）を返してください。特定できないものは found=false。\n' + names.map((n, i) => (i + 1) + '. ' + n).join('\n') }] }],
    generationConfig: {
      temperature: 0.1,
      responseMimeType: 'application/json',
      responseSchema: {
        type: 'OBJECT',
        properties: {
          results: {
            type: 'ARRAY',
            items: {
              type: 'OBJECT',
              properties: {
                name: { type: 'STRING' }, lat: { type: 'NUMBER' }, lng: { type: 'NUMBER' }, found: { type: 'BOOLEAN' }
              },
              required: ['name', 'found']
            }
          }
        },
        required: ['results']
      }
    }
  });
  const data = parseJsonText_(responseText_(resp));
  return { results: data.results || [] };
}

/* =========================================================
 * Gemini TTS
 * ======================================================= */
function splitText_(text, max) {
  const sentences = text.split(/(?<=[。！？!?\n])/);
  const chunks = [];
  let cur = '';
  sentences.forEach(s => {
    if ((cur + s).length > max && cur) {
      chunks.push(cur);
      cur = '';
    }
    while (s.length > max) {
      chunks.push(s.slice(0, max));
      s = s.slice(max);
    }
    cur += s;
  });
  if (cur.trim()) chunks.push(cur);
  return chunks.map(c => c.trim()).filter(Boolean);
}

function pcmToWav_(pcmChunks, sampleRate) {
  let dataLen = 0;
  pcmChunks.forEach(c => { dataLen += c.length; });
  const header = [];
  const str = s => { for (let i = 0; i < s.length; i++) header.push(s.charCodeAt(i)); };
  const u32 = v => header.push(v & 255, (v >> 8) & 255, (v >> 16) & 255, (v >>> 24) & 255);
  const u16 = v => header.push(v & 255, (v >> 8) & 255);
  str('RIFF'); u32(36 + dataLen); str('WAVE');
  str('fmt '); u32(16); u16(1); u16(1); u32(sampleRate); u32(sampleRate * 2); u16(2); u16(16);
  str('data'); u32(dataLen);
  const out = new Array(44 + dataLen);
  for (let i = 0; i < 44; i++) out[i] = header[i] > 127 ? header[i] - 256 : header[i];
  let pos = 44;
  pcmChunks.forEach(c => {
    for (let i = 0; i < c.length; i++) out[pos++] = c[i];
  });
  return out;
}

function tts_(ctx, p) {
  const text = cleanNarration_(p.text);
  if (!text) throw new AppError('読み上げるテキストがありません。');
  if (text.length > 6000) throw new AppError('一度に音声化できるのは6000文字までです。');
  const voice = TTS_VOICES.indexOf(p.voice) >= 0 ? p.voice : 'Kore';
  const chunks = splitText_(text, 1200);
  const pcm = [];
  let rate = 24000;
  chunks.forEach(chunk => {
    const resp = callGeminiAuto_('tts', {
      contents: [{ parts: [{ text: chunk }] }],
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } }
      }
    });
    const parts = (resp.candidates && resp.candidates[0] && resp.candidates[0].content && resp.candidates[0].content.parts) || [];
    const audio = parts.find(x => x.inlineData && x.inlineData.data);
    if (!audio) throw new AppError('TTSの音声データを取得できませんでした。');
    const m = String(audio.inlineData.mimeType || '').match(/rate=(\d+)/);
    if (m) rate = Number(m[1]);
    pcm.push(Utilities.base64Decode(audio.inlineData.data));
  });
  const wavBytes = pcmToWav_(pcm, rate);
  const name = safeFileName_(p.name, 'narration_' + Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyyMMdd_HHmmss')).replace(/\.wav$/i, '') + '.wav';
  const blob = Utilities.newBlob(wavBytes, 'audio/wav', name);
  const rec = saveBlobAsFile_(ctx.user, blob, 'tts', 'Gemini TTS（' + voice + '）: ' + text.slice(0, 80));
  return { file: fileOut_(rec, { members_count: 0 }), base64: Utilities.base64Encode(wavBytes) };
}

/* =========================================================
 * 管理者設定
 * ======================================================= */
function requireAdmin_(ctx) {
  if (ctx.user.role !== 'admin') throw new AppError('管理者のみ操作できます。');
}

function adminGetSettings_(ctx) {
  requireAdmin_(ctx);
  const key = PROPS.getProperty('GEMINI_API_KEY') || '';
  const cache = CacheService.getScriptCache();
  return {
    hasKey: !!key,
    keyHint: key ? key.slice(0, 4) + '…' + key.slice(-4) : '',
    geminiModel: model_(),
    ttsModel: ttsModel_(),
    activeModel: cache.get('ACTIVE_MODEL_text') || '',
    activeTtsModel: cache.get('ACTIVE_MODEL_tts') || '',
    modelCandidates: MODEL_CANDIDATES,
    ttsModelCandidates: TTS_MODEL_CANDIDATES,
    voices: TTS_VOICES,
    appUrl: PROPS.getProperty('APP_URL') || '',
    version: APP_VERSION
  };
}

function adminSaveSettings_(ctx, p) {
  requireAdmin_(ctx);
  const key = String(p.geminiApiKey || '').trim();
  if (key) PROPS.setProperty('GEMINI_API_KEY', key);
  if (p.geminiModel) PROPS.setProperty('GEMINI_MODEL', normModelName_(p.geminiModel).slice(0, 80));
  if (p.ttsModel) PROPS.setProperty('GEMINI_TTS_MODEL', normModelName_(p.ttsModel).slice(0, 80));
  if (typeof p.appUrl === 'string') PROPS.setProperty('APP_URL', p.appUrl.trim().slice(0, 300));
  // 設定変更時は自動切替のキャッシュをリセット
  CacheService.getScriptCache().removeAll(['ACTIVE_MODEL_text', 'ACTIVE_MODEL_tts']);
  return Object.assign({ message: '設定を保存しました。' }, adminGetSettings_(ctx));
}

/** APIキーで使えるモデル一覧（ListModels API）を取得 */
function adminListModels_(ctx) {
  requireAdmin_(ctx);
  const key = geminiKey_();
  const models = [];
  let pageToken = '';
  for (let page = 0; page < 10; page++) {
    const url = 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000' +
      (pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : '');
    const res = UrlFetchApp.fetch(url, { headers: { 'x-goog-api-key': key }, muteHttpExceptions: true });
    if (res.getResponseCode() !== 200) {
      throw new AppError('モデル一覧の取得に失敗しました (' + res.getResponseCode() + '): ' + res.getContentText().slice(0, 200));
    }
    const data = JSON.parse(res.getContentText());
    (data.models || []).forEach(m => models.push(m));
    pageToken = data.nextPageToken || '';
    if (!pageToken) break;
  }
  const usable = models
    .filter(m => (m.supportedGenerationMethods || []).indexOf('generateContent') >= 0)
    .map(m => ({
      id: normModelName_(m.name),
      displayName: m.displayName || '',
      inputTokenLimit: m.inputTokenLimit || 0
    }));
  const isTts = m => /tts/i.test(m.id);
  const isExcluded = m => /embedding|image|banana|imagen|veo|omni|lyria|live|robotics|aqa|transcribe|translate|research|antigravity|computer-use|learnlm|gemma/i.test(m.id);
  const sortKey = m => {
    const v = (m.id.match(/(\d+(?:\.\d+)?)/) || [0, 0])[1];
    return -Number(v);
  };
  const text = usable.filter(m => !isTts(m) && !isExcluded(m)).sort((a, b) => sortKey(a) - sortKey(b) || a.id.localeCompare(b.id));
  const tts = usable.filter(isTts).sort((a, b) => sortKey(a) - sortKey(b) || a.id.localeCompare(b.id));
  return { textModels: text, ttsModels: tts, total: models.length };
}

/** 現在の設定モデルで実際に短い呼び出しを行い、使えるか確認する */
function adminTestModels_(ctx, p) {
  requireAdmin_(ctx);
  const textModel = normModelName_(p.geminiModel || model_());
  const ttsModelName = normModelName_(p.ttsModel || ttsModel_());
  const result = { text: { model: textModel }, tts: { model: ttsModelName } };
  try {
    const r = callGemini_(textModel, {
      contents: [{ role: 'user', parts: [{ text: '「接続テストOK」とだけ返してください。' }] }],
      generationConfig: { temperature: 0, maxOutputTokens: 50 }
    });
    result.text.ok = true;
    result.text.sample = responseText_(r).slice(0, 40);
  } catch (e) {
    result.text.ok = false;
    result.text.error = e.message;
  }
  try {
    const r = callGemini_(ttsModelName, {
      contents: [{ parts: [{ text: 'テストです。' }] }],
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Kore' } } }
      }
    });
    const parts = (r.candidates && r.candidates[0] && r.candidates[0].content && r.candidates[0].content.parts) || [];
    const audio = parts.find(x => x.inlineData && x.inlineData.data);
    result.tts.ok = !!audio;
    result.tts.mimeType = audio ? audio.inlineData.mimeType : '';
    if (!audio) result.tts.error = '音声データが返りませんでした。';
  } catch (e) {
    result.tts.ok = false;
    result.tts.error = e.message;
  }
  return result;
}

/* =========================================================
 * 初期セットアップ（エディタから手動実行）
 * ======================================================= */
function setup() {
  const active = SpreadsheetApp.getActiveSpreadsheet();
  if (active && !PROPS.getProperty('SPREADSHEET_ID')) PROPS.setProperty('SPREADSHEET_ID', active.getId());
  Object.keys(HEADERS).forEach(name => sheet_(name));
  const folder = rootFolder_();
  console.log('Spreadsheet: ' + ss_().getUrl());
  console.log('Drive folder: ' + folder.getUrl());
  console.log('セットアップ完了。ウェブアプリとしてデプロイしてください。 ' + APP_VERSION);
}

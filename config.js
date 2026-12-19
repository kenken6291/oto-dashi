/**
 * おとだし工房 — 設定ファイル
 * GAS_URL はここに書くか、画面右上の「⚙ 設定」から登録できます（画面の設定が優先）。
 * Gemini APIキーはセキュリティのためブラウザには置かず、管理者が「⚙ 設定 > 管理者設定」から
 * GAS（スクリプトプロパティ）へ保存します。
 */
window.APP_CONFIG = {
  APP_NAME: 'おとだし工房',
  APP_SUBTITLE: '動画から音声・ナレーション・Earth Studio まで',
  VERSION: 'v1.2.0',

  // GASウェブアプリのURL（https://script.google.com/macros/s/xxxx/exec）
  GAS_URL: 'https://script.google.com/macros/s/AKfycbxAieT7zUnzvdLi8e3X02htmJGvbPG7vXmPbYpCyieFpku2Ku6KOcbtlCkW7zvoQ6IM/exec',

  // 共有リンクのベースURL（空欄なら現在のページURLを使用）
  // 例: 'https://kenken6291.github.io/oto-dashi/'
  SHARE_BASE_URL: 'https://kenken6291.github.io/oto-dashi/',

  // Driveへ送る1ファイルの上限（MB）。GASの受信上限(約50MB)に対してbase64化で約1.33倍になるため35MB推奨
  MAX_UPLOAD_MB: 35,

  // 変換前の動画ファイル上限（MB）。ブラウザのメモリで処理するため大きすぎると失敗します
  MAX_SOURCE_MB: 1024
};

# おとだし工房（oto-dashi） v1.1.0

動画を音声ファイル（MP3 / WAV）に変換し、Gemini による文字起こし・要約・ナレーション台本生成、Gemini TTS による音声合成、Google Earth Studio 用 `.esp` 出力、Google ドライブ保存、会員間の限定公開と LINE 共有ができる Web アプリです。

---

## 1. システム全体アーキテクチャ

```
┌──────────────────────────── ブラウザ（GitHub Pages） ────────────────────────────┐
│ index.html / style.css / config.js / app.js                                      │
│                                                                                  │
│  ① 動画→音声  : File → Web Audio API(decodeAudioData) → OfflineAudioContext      │
│                  → WAV(自前エンコード) / MP3(lamejs)   ※動画はサーバーへ送らない  │
│  ② 音声入力    : Web Speech API (continuous + interimResults + onend自動再開)    │
│  ③ Earth Studio: 地点リスト → カメラ位置計算 → .esp(JSON) / 連携JSON を生成      │
│  ④ 共有        : LINE (line.me/R/msg/text) / クリップボード / Web Share API      │
│                                                                                  │
│        fetch POST (Content-Type: text/plain → CORSプリフライトなし)               │
└───────────────────────────────────┬──────────────────────────────────────────────┘
                                    │ {action, token, payload}
                                    ▼
┌──────────────────────── Google Apps Script（Webアプリ / Code.gs） ───────────────┐
│ doPost ルーター                                                                   │
│  ├ 公開API : ping / register / login / forgotPassword                             │
│  └ 認証API : セッショントークン検証 → 仮パスワード中は changePassword 以外ロック   │
│     ├ 会員   : me / logout / changePassword                                       │
│     ├ ファイル: saveFile / listMyFiles / listSharedWithMe / getFile / deleteFile   │
│     ├ 権限   : setVisibility / getPermissions / addPermission / removePermission  │
│     │          / searchUsers  （getFile は所有者 or 限定公開+許可済み会員のみ）    │
│     ├ Gemini : geminiAnalyze / geminiNarration / geminiGeocode                    │
│     ├ TTS    : tts（PCM→WAV化してドライブ保存）                                    │
│     └ 管理者 : adminGetSettings / adminSaveSettings（APIキー・モデル名）           │
└───────┬──────────────────────┬──────────────────────┬────────────────────────────┘
        ▼                      ▼                      ▼
  Google スプレッドシート    Google ドライブ         Gemini API
  Users / Sessions /         OtoDashi_Data/          generateContent（解析・台本）
  Files / Permissions        └ <user_id>/ 各ファイル  Files API（14MB超の音声）
                             （すべて非公開のまま）   TTS（responseModalities: AUDIO）
  MailApp：仮パスワード送信
```

**アクセス制御の考え方**

- ドライブ上のファイルは GAS 実行者（あなた）のドライブに「非公開」で保存し、ドライブの共有機能は使いません。
- 閲覧はすべて `getFile` API 経由で、GAS 側が「所有者本人」または「visibility = shared かつ Permissions に登録済み」の場合だけ中身を返します。共有リンクを他人が開いても、ログインして許可されていなければ再生できません。
- Gemini API キーはブラウザに置かず、GAS のスクリプトプロパティに保存します（管理者が画面の「⚙ 設定」から登録）。

---

## 2. スプレッドシートのテーブル設計

`setup()` 実行時にシートとヘッダー行が自動作成されます。

### Users シート（会員）

| カラム | 型 | 説明 |
|---|---|---|
| user_id | 文字列 | `U` + 16桁ランダム。共有相手の検索にも使える |
| email | 文字列 | 小文字に正規化して保存（一意） |
| nickname | 文字列 | 共有相手に表示される名前（30文字まで） |
| password_hash | 文字列 | SHA-256 ＋ソルト、500回ストレッチングした16進文字列 |
| salt | 文字列 | 会員ごとのランダムソルト（32桁16進） |
| is_temp_password | 真偽 | TRUE の間はパスワード変更以外の機能をロック |
| role | 文字列 | `admin` / `member`（最初の登録者と ADMIN_EMAILS は admin） |
| status | 文字列 | `active` / `suspended`（手動で suspended にすると利用停止） |
| failed_count | 数値 | 連続ログイン失敗回数（5回でロック） |
| locked_until | 数値 | ロック解除時刻（ミリ秒）。0 は未ロック |
| agreed_at | 日時 | 利用規約3項目に同意した日時 |
| created_at / updated_at / last_login_at | 日時 | ISO 8601 文字列 |

### Sessions シート（ログインセッション）

| カラム | 型 | 説明 |
|---|---|---|
| token | 文字列 | 64桁ランダムトークン |
| user_id | 文字列 | Users.user_id |
| created_at | 日時 | 発行日時 |
| expires_at | 数値 | 有効期限（ミリ秒、発行から7日） |

### Files シート（ファイル）

| カラム | 型 | 説明 |
|---|---|---|
| file_id | 文字列 | `F` + 16桁ランダム。共有URL `?file=` に使う |
| drive_file_id | 文字列 | Google ドライブのファイルID（ブラウザには返さない） |
| owner_id | 文字列 | 作成者の user_id |
| name | 文字列 | ファイル名 |
| mime_type | 文字列 | `audio/mpeg`、`audio/wav`、`application/json`、`text/plain` など |
| file_type | 文字列 | `audio`（変換音声）/ `tts`（合成音声）/ `esp` / `json` / `text` |
| size_bytes | 数値 | サイズ |
| visibility | 文字列 | `private`（初期値・本人のみ）/ `shared`（許可メンバーに限定公開） |
| description | 文字列 | 説明 |
| created_at / updated_at | 日時 | ISO 8601 文字列 |
| deleted | 真偽 | 削除済みフラグ（ドライブ側はゴミ箱へ移動） |

### Permissions シート（閲覧権限）

| カラム | 型 | 説明 |
|---|---|---|
| permission_id | 文字列 | `P` + 16桁ランダム |
| file_id | 文字列 | Files.file_id |
| owner_id | 文字列 | 付与した所有者の user_id |
| grantee_id | 文字列 | 閲覧を許可された会員の user_id |
| role | 文字列 | `viewer`（再生・ダウンロード） |
| created_at | 日時 | 付与日時 |

> 公開スイッチ（visibility）とメンバー（Permissions）は独立しています。スイッチを「非公開」に戻してもメンバー登録は残り、再び ON にすると同じメンバーにすぐ公開されます。

---

## 3. GAS のデプロイと API キー設定

1. Google スプレッドシートを新規作成します（名前例：`おとだし工房DB`）。
2. メニュー「拡張機能 > Apps Script」を開き、`Code.gs` の中身をすべて `gas/Code.gs` の内容に置き換えて保存します。
3. 関数選択で `setup` を選び「実行」します。権限確認が出たら承認します（スプレッドシート・ドライブ・メール送信・外部URL接続）。
   - 実行ログにスプレッドシートとドライブフォルダ `OtoDashi_Data` の URL が出れば完了です。
4. 右上「デプロイ > 新しいデプロイ」→ 種類「ウェブアプリ」を選び、
   - 次のユーザーとして実行：**自分**
   - アクセスできるユーザー：**全員**
   として「デプロイ」します。表示される `https://script.google.com/macros/s/…/exec` の URL を控えます。
5. 「プロジェクトの設定 > スクリプト プロパティ」を設定します（`GEMINI_API_KEY` 以外は任意。キーも画面の管理者設定から保存できます）。

   | プロパティ | 必須 | 値の例 |
   |---|---|---|
   | `GEMINI_API_KEY` | ✅ | Google AI Studio で発行したキー |
   | `GEMINI_MODEL` | 任意 | `gemini-3.8-flash` |
   | `GEMINI_TTS_MODEL` | 任意 | `gemini-3.8-flash-tts` |
   | `ADMIN_EMAILS` | 任意 | 管理者のメールアドレス（カンマ区切り）。空なら最初の登録者が管理者 |
   | `APP_URL` | 任意 | `https://kenken6291.github.io/oto-dashi/`（仮パスワードメールに記載） |

   `SPREADSHEET_ID` と `ROOT_FOLDER_ID` は `setup()` が自動で設定します。
6. Gemini API キーは [Google AI Studio](https://aistudio.google.com/apikey) で発行します。アプリに管理者でログインし、「⚙ 設定 > 管理者設定」に貼り付けて保存します。
   - 既定モデルは `gemini-3.8-flash`（解析）と `gemini-3.8-flash-tts`（TTS）です（2026年11月時点の最新）。
   - 設定したモデルが使えない（404・未提供・アクセス制限）ときは、次の順に自動で切り替えて実行し、成功したモデルを6時間覚えます。
     - 解析：`gemini-3.8-flash` → `gemini-3.6-flash` → `gemini-3.5-flash-lite` → `gemini-2.5-flash`
     - TTS ：`gemini-3.8-flash-tts` → `gemini-3.8-flash-lite-tts` → `gemini-3.1-flash-tts-preview` → `gemini-2.5-flash-preview-tts`
   - 管理者設定の「このキーで使えるモデル一覧を取得」で、そのAPIキーで実際に使えるモデルを一覧から選べます。「モデル接続テスト」で解析・TTSそれぞれ実際に呼び出して確認できます。
   - Gemini 2.5 系は、以前から使っていたユーザーだけに提供が制限されているため、新しいAPIキーでは 3.x 系を使ってください。

> **コードを更新したとき**は「デプロイ > デプロイを管理 > 編集（鉛筆）> バージョン：新バージョン > デプロイ」を行うと、URL を変えずに反映できます。

---

## 4. GitHub Pages へのデプロイ

1. GitHub に新しいリポジトリ（例：`oto-dashi`）を作成します。
2. 次の4ファイルをリポジトリ直下に置きます（`gas/` フォルダは置いても置かなくても動作に影響しません）。
   ```
   index.html
   style.css
   app.js
   config.js
   ```
3. `config.js` の `GAS_URL` に手順3-4の URL を、`SHARE_BASE_URL` に公開URL（例：`https://kenken6291.github.io/oto-dashi/`）を記入してコミットします。
   - `GAS_URL` は空のままでも、画面右上「⚙ 設定」から端末ごとに登録できます。
4. リポジトリの「Settings > Pages」で Source を `Deploy from a branch`、Branch を `main` / `(root)` にして保存します。
5. 数分後に `https://<ユーザー名>.github.io/oto-dashi/` で公開されます。すべて相対パスなのでサブディレクトリ配下でもそのまま動きます。

### 動作確認の流れ

1. 公開URLを開き「⚙ 設定 > 接続テスト」で `✅ 接続OK` を確認。
2. 新規会員登録 → メールの仮パスワードでログイン → 本パスワード設定。
3. 管理者設定で Gemini API キーを保存。
4. 動画を変換 → ドライブ保存 → AI解析 → TTS → Earth Studio 出力。
5. 別のメールアドレスで2人目を登録し、マイファイルの「👥 メンバー」で追加 → スイッチ ON → LINE で送る。2人目でログインして「共有されたファイル」から再生できることを確認。

---

## 5. 制限事項・補足

- **変換はブラウザ内**：動画を丸ごとメモリに読み込むため、目安として数百MBまで。スマホでは長い動画で失敗することがあります。Chrome / Edge 推奨（Safari でも MP4 は概ね可）。
- **ドライブ保存は35MBまで**（GAS の受信上限約50MBに対し base64 で約1.33倍になるため）。AI解析目的なら「MP3・64kbps・16kHz・モノラル」で1時間あたり約28MBです。
- **Gemini 解析**：14MB以下の音声はそのまま送信、超える場合は GAS から Gemini Files API にアップロードして解析します。GAS の実行時間上限（6分）を超える長尺音声は分割してください。
- **ナレーション**：システム指示で前置き・メタ指示の出力を禁止したうえで、GAS 側でも「はい、承知いたしました」「ナレーション：」「（BGM）」などを除去してから返し、TTS にもその本文だけを渡します。
- **音声入力**：`continuous = true` / `interimResults = true`。ブラウザが無音で認識を終了しても、🎤（■）を押して停止するまで `onend` で自動再開します。
- **Earth Studio**：`.esp` の形式は公式に仕様公開されていないため、位置（経度・緯度・高度）と回転のキーフレームを既知の構造で出力しています。読み込めない場合や向きを調整したい場合は「連携用JSON」に度数・フレーム番号で全キーフレームを出しているので、それを見ながら手動で置いてください。
- **メール送信数**：MailApp は無料の Google アカウントで1日100通程度が上限です。

# D2-01b | EnforcementへのDLPの組込み（入力DLP・出力DLP）

- 実施日: 2026-12-06 JST
- ブランチ: `d2/01b-enforcement-dlp`（main `e703ec0`の上）
- 位置付け: D2-01の引継ぎ#1を、1つのdeltaとして分けた物（I1-08a〜eと同じ分け方）
- 受入: L01・L02を、読取り・書込みの入力・書込みの応答の経路で確かめる（contract/property）。D2-03のGateでL01〜L05を経路ごとに確かめる前提
- 関係: ADR-008、ADR-026、ADR-028、ADR-029、ADR-030、ADR-049、ADR-050（新規）、04 §4、INV-09、INV-10、INV-16、S11、S16
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0、TypeScript 6.0.3、fast-check 4.10.3

## 1. 変更範囲

| 対象 | 内容 |
|---|---|
| `packages/protector-json` | `draftRead`（投影とprofileまで、値の写し、走査してよい文字列fieldの一覧）と`sealDraft`（範囲とmaskの検査、書込み可能なfieldのredactはblock、schema・byte上限・seal）。`protectRead`はこの2つの合成。compileしたprofileに書込み可能なfieldの集合を持たせる。`PROTECTION_ERROR_CODES`に3つを追加 |
| `packages/protector-json/test/draft.test.mjs`（新規、8件） | draftの一覧、写し、`protectRead`との一致、redactの適用と証跡、`REDACT_WRITABLE`、不正なdetection 40通りとthrowするProxy、draftでない値、byte上限、property（300回） |
| `packages/dlp` | `DlpScanner.profile`、redactの結果の`ranges`（併合した範囲。証跡には入らない）。試験1件を追加 |
| `packages/enforcement/src/dlp.ts`（新規） | scannerの受け取り（方向・signalの検査）、`runDlp`（値を1つずつ走査、signalと競わせる、結果の検査、証跡の集計）、`sealWithDlp` |
| `packages/enforcement/src/read.ts`・`write.ts`・`common.ts` | 読取り: 判定とdraft → 出力DLP（`dlp_output`）→ seal → 最終チェック。書込み: 検査 → 入力DLP（`dlp_input`）→ commit → 応答（判定とdraft → 出力DLP → seal → 最終チェック）。`decideAndSeal`を`decideAndDraft`に置き換え |
| `packages/enforcement/test/dlp.test.mjs`（新規、21件） | 下記§3 |
| 配線 | enforcementのpeer・devDependencyに`@accesskit/dlp`（型だけ）、tsconfigの参照、check-boundaries、package-check、lockfile（workspaceのlinkの3行） |
| `test/consumer/app.mjs`・`app.ts` | インストールしたパッケージで、出力DLPつきの読取り1回。planと証跡の型 |
| ADR | ADR-050（proposed）を追加。READMEを更新 |

core・provider-casl・audit・参照ホストは変えていない。参照ホストのplanはDLPを持たない（「不要」の経路）。

## 2. 設計の要点（ADR-050）

- **draftとseal:**
  - 判定とdraft（投影・profile・値の写し）は、これまでどおり1つの同期の手順で行う。
  - 走査を待つ間にホストの行が変わっても、sealはdraftの写しだけを使う。
  - sealDraftは、範囲とmaskだけを受け取り、自分の写しに適用する。scannerが返す置換後の本文は使わない。
- **出力DLP:**
  - draftの文字列fieldを、actionの順に1つずつ走査する。最初のblockで止める（`dlp_output`）。
  - redactの範囲が書込み可能なfieldにあれば、応答全体をblockにする（`protect`/`REDACT_WRITABLE`）。
- **入力DLP:** 検査済みのchangesの文字列の値を走査する。blockもredactも拒否し（`REDACT_IN_INPUT`）、commitは呼ばない。
- **上限はリクエストごと（04 §5）:** 1回の実行の走査すべてで、本文の合計64 KiB、findingsの合計512。再試行と、書込みの入力・応答で共有する。
- **締切:**
  - DLPを持つplanはsignalが必要である。
  - 各走査はsignalと競わせる。取消しは`ABORTED`、締切は`DEADLINE_EXCEEDED`。

## 3. 受入

| 受入 | 判定 | 根拠（試験） |
|---|---|---|
| L01（読取り・入力・応答） | 満たす（このdeltaの範囲） | 下記の1〜4 |
| L02（読取り・入力・応答） | 満たす（このdeltaの範囲） | 下記の5〜8 |

L01の根拠:

1. **不要の経路:** scannerのない読取りは、これまでと同じbytesと証跡（`dlp`なし、`detectorVersions`は空）。既存のenforcementの試験40件は変えずにpass。
2. **検出ゼロ:** 必須Detectorが`ok`で空なら、draftをそのまま配送する。走査したのは文字列の4 fieldで、actionの順。数値と真偽値は走査しない。
3. **必須の失敗:**
   - 読取りでerror・timeout・unsupportedは`dlp_output`/`DETECTOR_FAILED`。sealも最終チェックも行わない。
   - 入力は`dlp_input`/`DETECTOR_FAILED`で、commitは呼ばない。
   - 応答は応答を出さず、`committed`のまま。
4. **任意の失敗:** `skipped`として証跡に残り、読取り・書込みは続く。

L02の根拠:

5. **blockと未知の分類:** 応答全体を拒否する（読取り）。書込みはcommitの前に拒否する。結果に本文はない。
6. **redact:**
   - 範囲だけを固定のmaskで置き換える。sealの後に行を変えても、bytesは変わらない。
   - 証跡は`redact`、件数、Detectorの版。
   - 書込みの入力のredactは拒否（`REDACT_IN_INPUT`）。
7. **書込み可能なfield:** redactは`REDACT_WRITABLE`でblock。
8. **property（200回）:** 1〜4個のDetector、必須・任意、状態、分類をランダムに組み合わせる。
   - 配送は「必須がすべて`ok`で、blockも未知の分類もない」ときだけ。理由は必須の失敗 > 未知 > blockの順。
   - 配送した本文は、redactがあればmaskで置き換わり、なければ元のまま。
   - `skipped`の数は、失敗した任意Detectorの数。

その他の試験:

- **sealDraftのS11:** 不正なdetection 40通りは`INVALID_DETECTION`。
  - 形: plain dataでない、accessor、余分なキー、キーの不足。
  - mask: 空・65文字・lone surrogate。
  - count・versions: 不正な値、17件。
  - field: draftにない、文字列でない、profileがmaskした、hard-prohibited、2回。
  - 範囲: 空・逆順・範囲外・非整数・並んでいない・重なる・surrogate pairの中。
  - throwするProxyでもthrowしない。
- **property（300回）:** sealした本文は、draftの本文の指定した範囲だけをmaskで置き換えた物と一致する。
- **byte上限:** redactでmaskが長くなり上限を超えたら`LIMIT_EXCEEDED`（切り詰めない）。
- **リクエストごとの上限（04 §5、PRのレビューの指摘で追加）:**
  - 4つのfieldの合計がちょうど64 KiBなら配送する。1 byte超えると`dlp_output`/`TEXT_TOO_LARGE`。超えるfieldはDetectorに渡さない。絵文字（4 bytes）でも同じ。
  - findingsは4つのfieldで128件ずつ（合計512）なら配送する。300件ずつなら、2つ目の走査で`TOO_MANY_FINDINGS`（各走査はscannerの上限内）。
  - staleの再試行の走査は、1回目と予算を共有する。書込みの入力の後の応答も共有する。
- **Detectorの版:** 128文字のIDと版（`<id>@<version>`で257文字）を受け付ける。258文字は`INVALID_DETECTION`。
- **planの不備:** 次はどれも、`load`の前に`HOST_ERROR`（何も呼ばない）。
  - DLPがあってsignalがない。
  - 方向の違うscanner、scannerでない値。
  - 応答のscannerの不備は、commitの後に応答を出さない（`load`/`HOST_ERROR`）。
- **scannerの不正な結果:**
  - 形・状態・理由・版・countの誤り8通りと、throwは`dlp_output`/`HOST_ERROR`。
  - scannerが作った範囲外の範囲は、sealが`INVALID_DETECTION`で拒否する。
- **中断:**
  - 走査中の取消しは`ABORTED`、締切は`DEADLINE_EXCEEDED`（読取り`dlp_output`、入力`dlp_input`）。
  - 入力でのcommitは呼ばない。
- **stale:** 最終チェックがstaleなら、2回目も走査し（Detectorの呼出しは8回）、証跡は2回目の物。
- **指標:** `enforcement_result`の`stage`は`dlp_output`。Detectorの`dlp_result`と`protection_blocked`は、scannerのportに出る。

## 4. 欠陥注入

`enforcement`・`protector-json`のsrcを1か所ずつ変え、build後に`packages/{enforcement,protector-json,dlp}/test/`を実行し、元に戻した。22件とも失敗で検出した（B1〜B4・B6とV1・V2は、PRのレビューの指摘への修正で加えた）。

M1・M2・M5の初回は、型の絞り込みが崩れてbuildが失敗した。型の通る形（M1'・M2'・M5'）で注入し直した物を記す。

| mutant | 失敗した試験の数 |
|---|---|
| M1' 出力DLPのblockを無視してsealする（読取り・応答） | 5 |
| M2' 読取りで出力DLPを飛ばす | 11 |
| M3 入力DLPのblockを無視する | 1 |
| M4 入力のredactを許す | 1 |
| M5' 応答で出力DLPを飛ばす | 1 |
| M6 書込み可能なfieldのredactを許す | 2 |
| M7 重なる・並んでいない範囲を受け入れる | 1 |
| M8 surrogate pairを分ける範囲を受け入れる | 1 |
| M9 signalのないDLPを受け入れる | 2 |
| M10 scannerの方向を確かめない | 3 |
| M11 走査をsignalと競わせない | 2 |
| M12 未知の走査の状態をallowとして扱う | 1 |
| M13 証跡からDetectorの版を落とす | 3 |
| M14 読取りの証跡からDLPの記録を落とす | 7 |
| M15 draftの一覧から文字列fieldを1つ落とす | 6 |
| B1 本文の予算を確かめない | 2 |
| B2 findingsの予算を確かめない | 1 |
| B3 本文の予算を加算しない | 2 |
| B4 応答に別の予算を使う | 1 |
| B6 読取りの各試行に別の予算を使う | 1 |
| V1 版の長さの上限を256にする | 2 |
| V2 版の長さの上限を外す | 1 |

## 5. 検証コマンドと結果

| コマンド | 結果 |
|---|---|
| `node --test packages/dlp/test/` | 23件中23件pass |
| `node --test packages/protector-json/test/` | 50件中50件pass |
| `node --test packages/enforcement/test/` | 61件中61件pass |
| `pnpm test`（typecheck、check:generated、check:boundaries） | 460件中460件pass、fail 0。boundariesは6パッケージでok |
| `pnpm run package:check` | ok（consumerの実行と型の検査を含む）。tarball: enforcement 18ファイル・17,164 bytes、protector-json 20ファイル・12,818 bytes、dlp 12ファイル・10,124 bytes。bundle（gzip）: enforcement 9,294、protector-json 4,545、json-protection-profile 24,597（予算102,400）、dlp 3,526 |
| `pnpm run bench` | `bench: ok` |
| `pnpm audit` | No known vulnerabilities found |
| `docs/plan/v0.1`で`shasum -a 256 -c MANIFEST.sha256` | ok |

## 6. 引継ぎ

| # | 内容 | 先 |
|---|---|---|
| 1 | 参照ホストへの組込み（routeの読取り・書込みのplanにscannerを渡す、Detectorのprofileの設定、指標portの共有） | D2-02（定型Detectorと一緒に）か、POの判断 |
| 2 | 定型Detector（Secretlintの選択rules、電話、メール）、code pointのoffsetの変換、Unicode正規化（L03） | D2-02 |
| 3 | Detectorごとの既定の締切（2秒、全体5秒）、fieldの数に比例する走査の回数とbudget、listenerの解放の計測（L04）、precision/recall（L05）。必須・任意・不要の3経路への停止の注入 | D2-03 |
| 4 | scannerをprotection profileに束縛するか（planから`dlp`を外せないようにする）。書込み可能なfieldのredactをblockにする規則の採否 | PO（ADR-050） |

## 7. 安全上の残余リスク

- **参照ホストは未接続:** 参照ホストの読取り・書込みは、DLPを通らない（§6 #1）。このdeltaの判定は、enforcementの試験の範囲である。
- **planから`dlp`を外せる:** scannerは`protection`と同じplanの設定である。ホストのコードがscannerを渡さなければ、その経路は「不要」になる（ADR-050のAlternatives、§6 #4）。
- **予算の共有:** 上限に近い読取りは、staleの再試行の後に`TEXT_TOO_LARGE`になりうる。書込みの入力が予算を使い切ると、応答を出さない（commitは残る）。
- **走査の回数:** fieldごとに走査する。文字列fieldが多い型では、Detectorの呼出しがfieldの数 × Detectorの数になる。全体の締切はホストのsignalが持つ（D2-03で計測）。
- **書込み可能なfieldのredact:** 応答全体をblockにする。電話番号などを書込み可能なfieldに持つ型では、その読取りが拒否され続けうる（設定で避ける: profileでremoveする）。
- **Detectorは信頼されたホストのコード:** ADR-049と同じ（本文を外へ送ること、同じプロセスの任意のコードからの隔離は防げない）。
- **ADR-050はproposed。**

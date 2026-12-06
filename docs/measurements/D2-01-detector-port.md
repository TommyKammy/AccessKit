# D2-01 | Detector portと結果の統合（`@accesskit/dlp`）

- 実施日: 2026-12-06 JST
- ブランチ: `d2/01-detector-port`（main `015f9f3`の上）
- 受入: L01（正常ゼロと検査失敗の区別、必須の失敗はblock）、L02（検出・effectの競合: block優先、未検査出力なし）。いずれもcontract/property
- 関係: ADR-008、ADR-018、ADR-029、ADR-049（新規）、04 §3〜§5、contracts/11 §3、INV-16、S09、S11
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0、TypeScript 6.0.3、fast-check 4.10.3

## 1. 変更範囲

| 対象 | 内容 |
|---|---|
| `packages/dlp`（新規、製品パッケージ`@accesskit/dlp`、private） | `src/detector.ts`: contracts/11 §3のport（`Finding`・`DetectionResult`・`DetectorPort`）、`RegisteredDetector`、`AbortSignalLike`。`src/profile.ts`: `compileDlpProfile`、`DLP_LIMITS`。`src/scan.ts`: `createScanner`（走査と統合、証跡、指標）。`src/text.ts`: UTF-8の長さ（上限で打切り）と整形式の検査、surrogate pairの分割の判定。依存なし |
| `packages/dlp/test`（新規、22件） | `profile.test.mjs`（4件）、`scan.test.mjs`（18件）、`support.mjs` |
| `scripts/check-boundaries.mjs` | `dlp`（pure、依存なし） |
| `scripts/package-check.mjs` | パッケージ`@accesskit/dlp`（依存・peerなし）。bundle `dlp` |
| `test/consumer/app.mjs`・`app.ts` | 公開面、深いimportの拒否、インストールしたパッケージでの1回のredact、型の検査（blockedに本文なし、signal必須） |
| `package.json`・`tsconfig.json`・`pnpm-lock.yaml` | workspaceの参照（lockfileはworkspaceのlinkの5行だけ） |
| ADR | ADR-049（proposed）を追加。READMEを更新 |

core・provider-casl・protector-json・enforcement・audit・参照ホストは変えていない。

## 2. 設計の要点（ADR-049）

- **profile:** Detector（ID・版・`required`）、分類からeffect（block・redact・allow）、空でない固定のmask、方向。regexや任意のコードは受けない。
- **走査:**
  - 本文の検査（整形式、64 KiB）の後、Detectorを同時に2つまで実行する。
  - 結果は検査してから複製する。形・範囲・ID・版が違えば、そのDetectorの失敗（`invalid`）とする。
- **統合の順:**
  1. 必須の失敗 → block
  2. 任意の失敗 → `skipped`
  3. findingsが512を超える → block
  4. 未知の分類 → block
  5. block → block
  6. redact → 範囲を併合してmaskで置換
  7. それ以外 → allow
- **締切:** ホストのsignalが持つ（パッケージはtimerを持たない）。締切は`timeout`、取消しは`aborted`。中断後に届いた結果は捨てる。指標portの呼出しの後にも取消しを確かめ、取り消されていれば本文を返さない。

## 3. 受入

| 受入 | 判定 | 根拠（試験） |
|---|---|---|
| L01 正常ゼロと検査失敗 | 満たす（scannerの範囲） | 下記の1〜4 |
| L02 検出・effectの競合 | 満たす（scannerの範囲） | 下記の5〜8 |

L01の根拠:

1. 検出ゼロは`ok`で、本文をそのまま許す。証跡は各Detectorが`ok`・0件であることを示す。
2. 必須Detectorの次の13通りは、すべて`blocked`/`DETECTOR_FAILED`になる。
   - error・timeout・unsupported
   - throw・reject
   - 形の違い7通り
   - prototypeの継承
3. 任意Detectorの失敗は`skipped`で、指標にも出る。
4. property（300回）: blockは「必須Detectorが`ok`でない」ときに限る。任意の失敗は`skipped`だけになる。

L02の根拠:

5. blockはredact・allowに勝ち、本文全体を返さない。未知の分類はblock。
6. 重なる範囲と接する範囲（複数のDetectorから）は1つにして、maskで置換する。
7. property（500回）: 結果はblock > 未知 > redact > allowの順に決まる。redactの本文は参照の実装と一致し、blockedは本文を持たない。
8. S11: 不正なfinding16通りは`invalid`（必須ならblock、任意ならskip）。
   - 範囲外・空・逆順・非整数・NaN
   - surrogate pairの中
   - 他のDetectorのIDか版
   - 無限のscore、不正な分類
   - 余分なキー、オブジェクトでない値
   - getter（呼ばない）

ここでの判定は、scanner（`@accesskit/dlp`）の範囲である。Enforcementの読取り・書込みへの組込み（入力DLP・出力DLP）はまだない（§6 #1）。D2-03のGateで、L01〜L05を経路ごとに確かめる。

その他の試験:

- **上限:**
  - ASCIIで64 KiBちょうどは許す。日本語と絵文字の混在で64 KiBちょうども許す。
  - 1 byte超えると`TEXT_TOO_LARGE`。上限を超えた時点で検査をやめ、残りは読まない（上限より後のlone surrogateも`TEXT_TOO_LARGE`）。
  - 上限までにあるlone surrogateと、文字列でない値は`INVALID_TEXT`。
  - いずれもDetectorは呼ばれない。
  - findingsは512件なら許し、513件（1つのDetector）や300 + 213件（2つ）はblock。
- **同時実行:** 4つのDetectorで同時に動いたのは最大2つ。各Detectorに同じ本文と凍結したcontextが渡る。
- **締切（`AbortSignal.timeout`）:**
  - 必須の未決着は`timeout`でblock。
  - 3つ目のDetectorは開始されない。
  - 任意の未決着は`skipped`。
- **取消し:**
  - `aborted`で本文なし。事前に中断済みなら、Detectorを呼ばない。
  - 指標port（ホストのコード）が同期に取り消しても、allow・redactは`aborted`になる。blockはblockのまま（どちらも本文なし）。
- **中断後の結果:** listenerがまだ呼ばれていなくても捨てる。
- **listener:** 追加した数だけ外す。
- **signal:** ない・不正なら`TypeError`。
- **指標:**
  - 送るもの: `dlp_result`×Detector、`protection_blocked`。ラベルは固定のコードとprofile IDだけ。
  - portのthrowとrejectは結果を変えない。throwの回数は証跡に入る。
- **証跡:** 凍結している。本文・範囲・Detectorの`code`を含まない。
- **profile:** 25通りの不正をpathつきで拒否する。任意の値（fast-check）とthrowするProxyでもthrowしない。scannerはcompileしたprofileと、ちょうどのDetectorだけを受け取る（7通りの`TypeError`）。

## 4. 欠陥注入

`packages/dlp/src/scan.ts`（と`text.ts`）を1か所ずつ変えて、`packages/dlp/test/`を実行し、元に戻した。14件とも失敗で検出した。最後の2件は、PRのレビュー（Codex）の指摘への修正で加えた。

| mutant | 失敗した試験の数 |
|---|---|
| 必須の失敗を無視する | 4 |
| blockの判定を除く（redactが先） | 4 |
| 未知の分類を通す | 2 |
| 接する範囲を併合しない | 2 |
| surrogate pairの分割を受け入れる | 1 |
| findingsの上限を外す | 1 |
| 中断後の結果を採る | 1（初回は0件で、生き残った。listenerを呼ばずに中断するsignalの試験を加えた） |
| 本文の上限を外す | 1 |
| listenerを外さない | 1 |
| 締切を取消しとして扱う | 1 |
| 同時実行を4にする | 2 |
| findingのIDと版を照合しない | 1 |
| 指標portの後に取消しを確かめない | 1 |
| 上限を超えた後も残りの本文を検査する（`text.ts`） | 1 |

## 5. 検証コマンドと結果

| コマンド | 結果 |
|---|---|
| `node --test packages/dlp/test/` | 22件中22件pass |
| `pnpm test`（typecheck、check:generated、check:boundaries） | 430件中430件pass、fail 0。boundariesはdlpを含む6パッケージでok |
| `pnpm run package:check` | ok。`@accesskit/dlp`のtarballは12ファイル、9,901 bytes。bundle `dlp`はgzip 3,503 bytes（`@accesskit/dlp`だけ）。consumerの実行と型の検査はok |
| `pnpm run bench` | `bench: ok` |
| `pnpm audit` | No known vulnerabilities found |
| `docs/plan/v0.1`で`shasum -a 256 -c MANIFEST.sha256` | ok |

## 6. 引継ぎ

| # | 内容 | 先 |
|---|---|---|
| 1 | Enforcementへの組込み。<br>- 入力DLP・出力DLPを`decideAndSeal`の前後に置く（ADR-028・ADR-029の`guard`の位置）。<br>- `ProtectionEvidence`の`detectorVersions`・`findingCount`・`redact`へ反映する（ADR-026）。<br>- 登録JSONの公開対象の文字列fieldを走査する。<br>- Detectorの要否で経路を分ける（必須・任意・不要の3経路、ADR-008） | D2-02の前か、D2-03（POの判断） |
| 2 | 定型Detectorの採否（Secretlintの選択rules、電話、メール）、code pointのoffsetの厳密な変換、Unicode正規化の扱い（L03） | D2-02 |
| 3 | Detectorごとの既定の締切（2秒、全体5秒）、budgetとlistenerの解放の計測（L04）、合成コーパスでの分類別precision/recall（L05） | D2-03 |

## 7. 安全上の残余リスク

- **Enforcementの経路は未接続:** 今のホストの読取り・書込みは、DLPを通らない（§6 #1）。scannerの判定はD2-01の試験の範囲である。
- **Detectorは信頼されたホストのコード:** 結果の形・範囲・IDは検査する。しかし、Detectorが本文を外へ送る、時間を使い切る、といった振る舞いは防げない（同じプロセスの任意のコードからの隔離は保証しない: 04 §4）。外部Detectorの通信と隔離はD3。
- **締切はホストが作る:**
  - signalを渡さなければ`TypeError`になる。
  - 締切のないsignal（中断されないsignal）を渡すと、必須Detectorが決着しない限り走査は終わらない。
  - 既定の締切はD2-03で決める。
- **検出の正しさ:** 実際の検出率はDetector（D2-02）と評価（D2-03）による。DLPの未検出を、開示の許可の根拠にしない（08 §3）。
- **ADR-049はproposed。**

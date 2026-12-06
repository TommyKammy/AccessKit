# D2-02b | Secretlintのadapter

- 実施日: 2026-12-06 JST
- ブランチ: `d2/02b-secretlint-adapter`（main `66a9ef6`の上）
- 位置付け: D2-02を3つのdeltaに分けた2つ目。D2-02aは定型Detector（メール・電話）、D2-02cは参照ホストへの組込み
- 受入: L03（範囲が原文の範囲であること、redactの後に何も残らないこと）を、秘密情報のDetectorで確かめる（contract/property）。02が求める調査（CLI/ファイル走査依存、出力漏えい、time budget、Node境界）の結果を残す
- 関係: ADR-008、ADR-019、ADR-049、ADR-051、ADR-052（新規）、02、04 §3、04 §5、INV-16、S11、S16
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0、TypeScript 6.0.3、fast-check 4.10.3、@secretlint/core 14.1.0

## 1. 変更範囲

| 対象 | 内容 |
|---|---|
| `packages/dlp-secretlint`（新規、private） | `src/index.ts`（規則の固定の一覧、lintの設定、`secretlintDetector()`）、`src/port.ts`（ライブラリの結果の検査とport。パッケージからはexportしない） |
| `packages/dlp-secretlint/test/secretlint.test.mjs`（新規、9件） | 下記§4 |
| 配線 | rootの`tsconfig.json`の参照とdevDependency、check-boundaries（pure、許す依存は`@accesskit/dlp`・`@accesskit/dlp-detectors`・`@secretlint/core`）、lockfile |
| `scripts/package-check.mjs` | このパッケージのtarballの検査。bundleのplatformの指定（このbundleはNode）。consumerで、製品パッケージ同士の依存をtarballへ解決するoverrides（dlp-secretlint → dlp-detectors） |
| `test/consumer/app.mjs`・`app.ts` | インストールしたパッケージで、exportの一覧、deep importの拒否、版とインストールされたライブラリの版の一致、offsetsがconsumerのdlp-detectorsから来ること、scannerでのredact。型の検査 |
| ADR | ADR-052（proposed）を追加。READMEを更新 |

core・provider-casl・protector-json・enforcement・audit・dlp・dlp-detectors・参照ホストは変えていない。

## 2. 調査（02の論点）

`@secretlint/core` 14.0.1と14.1.0を、作業用のディレクトリに入れて調べた（`--ignore-scripts`、`minimumReleaseAge: 20160`）。

| 論点 | 結果 |
|---|---|
| 規則の入手 | v14から、規則はcoreの組込み（`@secretlint/core/builtin`の`recommendedRules`、`getBuiltinRule`）。`@secretlint/secretlint-rule-preset-recommend` 13.1.0はdeprecated（「v14以降はcoreに組み込まれた」）。推奨の規則は28個（`filter-comments`を含む） |
| CLI/ファイル走査依存 | `lintSource`は文字列を受け取る。`noPhysicFilePath: true`で、規則にファイルのパスを見せない。CLI・設定ファイル・規則のパッケージの読込みは使わない。`npm`の規則の一部（`package.json`・`.npmrc`のパスに依存する物）は、固定の名前`accesskit-dlp.txt`では働かない |
| 範囲 | messageの`range`は、検査した文字列へのUTF-16のindex。`😀😀 token ghp_…`で`[11, 51]`（絵文字1つが2単位）。全角・日本語・`𠮷`の後でも、試験で確かめた |
| 出力漏えい | messageは秘密を`data`と`message`に持つ。`maskSecrets: true`で`****`になる。adapterは`ruleId`と`range`だけを読む |
| 文中の無効化 | `filter-comments`は、本文中の`secretlint-disable`・`secretlint-enable`・`secretlint-disable <規則>`の注釈でfindingを消す（試験で確かめた）。他の組込みの規則は、注釈を読まない（`secretlint-disable`を含むのは`filter-comments`のファイルだけ） |
| debugの出力 | 環境変数`DEBUG`で有効になると、filePathとoptionsをstderrに書く。本文は書かない |
| Node境界 | neutralのplatformではbundleできない（`node:perf_hooks`、`tty`、`util`を解決できない）。Nodeのplatformでは作れる |
| time budget | 下記§3 |
| recallの観察 | basicauthは、TLDが7文字以上（`.invalid`など）のURL、`password`を含むパスワードを報告しない。AWSのアクセスキーIDは、既定では報告しない（シークレットアクセスキーは報告する）。privatekeyは、本文が100文字未満の鍵を報告しない |

## 3. 計測（64 KiBの悪意のある入力、1プロセスで3回、ms）

| 入力 | 長さ | findings | 時間（1回目 / 2回目 / 3回目） |
|---|---|---|---|
| `a`の繰返し | 65,536 | 0 | 4.2 / 0.4 / 0.4 |
| `ghp_`の繰返し | 65,536 | 1 | 4.2 / 3.1 / 3.0 |
| `xoxb-1-`の繰返し | 65,534 | 0 | 0.9 / 1.2 / 0.8 |
| `sk-ant-api03-`の繰返し | 65,533 | 0 | 2.3 / 2.2 / 2.1 |
| `T3BlbkFJ`の繰返し | 65,536 | 0 | 0.4 / 0.3 / 0.3 |
| `https://a:`の繰返し | 65,530 | 0 | 0.5 / 0.4 / 0.4 |
| `postgres://a:b@`の繰返し | 65,535 | 0 | 0.6 / 0.6 / 0.4 |
| `aws_secret_access_key=`の繰返し | 65,516 | 0 | 1.0 / 0.7 / 0.5 |
| 秘密鍵のheaderの繰返し | 65,520 | 0 | 0.6 / 0.3 / 0.3 |
| 秘密鍵のheaderと64 KiBのbase64（ENDなし） | 65,524 | 0 | 0.3 / 0.2 / 0.2 |
| 秘密鍵のheaderと200文字のbase64の繰返し | 65,494 | 0 | 0.5 / 0.5 / 0.5 |
| `a:b@c `の繰返し | 65,532 | 0 | 0.2 / 0.2 / 0.2 |
| 合成のGitHubトークンの繰返し | 65,518 | 1,598 | 15.2 / 14.8 / 15.1 |
| 日本語の本文 | 65,532 | 0 | 0.2 / 0.2 / 0.2 |

- 締切（Detectorごとに2秒、04 §5）の内側。最悪は、findingが多い入力（約15 ms）。
- 1,598件はfindingsの上限（512）を超えるので、scannerはblockにする。
- `ghp_`の繰返しの1件は、`ghp_`の後に36文字の英数字（`ghp_ghp_…`の一部）が続く形への報告。
- p50/p95/p99と、1/16/64 KiBの日本語・英語の本文での計測は、D2-03で行う（08 §2）。

## 4. 受入

`packages/dlp-secretlint/test/secretlint.test.mjs`（9件）。秘密はすべて合成で、実行時に断片をつないで作る（リポジトリのリテラルに、認証情報の形の文字列を置かない）。

| 試験 | 確かめること |
|---|---|
| entry | exportの一覧、凍結、ID・版。版の後半がインストールされた`@secretlint/core`の版と一致する。規則の一覧が、推奨の規則から`filter-comments`を除いた物と、順序まで一致する（27個） |
| 範囲 | 合成の秘密10種（GitHub、Slack、秘密鍵、AWSのシークレットアクセスキー、basic認証のURL、DBの接続文字列、OpenAI、Anthropic、npm、Stripe）を、絵文字・日本語・全角・`𠮷`と改行の後に置き、正確な範囲を確かめる。秘密のない本文は0件。10種を1つの本文に並べると10件 |
| 文中の無効化 | `secretlint-disable`/`enable`、規則を指定した`secretlint-disable`の2つの形で、ライブラリの推奨のpresetはfindingを消し、adapterは消さない |
| 出力 | findingのkeyは5つだけ。結果に秘密の断片がない。分類は`secret.credential` |
| 誤った結果（16通り） | throw、結果なし、`messages`なし・配列でない → `LIBRARY_ERROR`。`null`のmessage、一覧にない規則（`filter-comments`を含む）→ `UNEXPECTED_RULE`。範囲なし、1要素・3要素、surrogate pairを分ける（2通り）、範囲外、空、整数でない、文字列 → `OFFSET_MISMATCH`。1つでも誤りがあれば、正しいmessageも返さない |
| 締切 | 呼出しの前に中断済みなら`timeout`でlintを呼ばない。lintの間に中断されたら`timeout`。文字列でなければ`unsupported` |
| 仕事の上限 | 64 KiBの悪意のある入力13種で、`error`にならず2秒未満 |
| scannerを通す | blockは本文全体を出さない（結果に秘密の断片がない）。redactは2つの秘密を正確に置き換える。証跡は`secretlint`・`ok`・2件 |
| 性質（L03、200回） | 日本語・全角・絵文字・改行の間に入れた秘密の、報告される部分の全体も末尾の8文字も、redactの後に残らない |

## 5. 欠陥注入

`packages/dlp-secretlint/src`を1か所ずつ変え、build後に`packages/dlp-secretlint/test/`を実行し、元に戻した。15件のうち13件を失敗で検出した。

| mutant | 結果 |
|---|---|
| S1 `filter-comments`も実行する | 検出 |
| S2 GitHubの規則を落とす | 検出 |
| S3 一覧にない規則を受け入れる | 検出 |
| S4 範囲を`isRangeOf`で検査しない | 検出 |
| S5 範囲の要素の数を確かめない | 検出 |
| S6 ライブラリのthrowを捕まえない | 検出 |
| S7 呼出しの前にsignalを確かめない | 検出 |
| S8 呼出しの後にsignalを確かめない | 検出 |
| S9 文字列かどうかを確かめない | 検出 |
| S10 誤ったmessageを飛ばして、残りを返す | 検出 |
| S11 分類を変える | 検出 |
| S12 版を別のリリースにする | 検出 |
| S13 `messages`のない結果を0件とする | 検出 |
| S14 `maskSecrets`を外す | 残った（防御: adapterはmessageの本文を読まないので、外からは見えない） |
| S15 組込みの規則かどうかの検査を緩める | 残った（等価: 今の一覧はすべて組込みの規則） |

## 6. 依存差分（ADR-019）

`@accesskit/dlp-secretlint`のdependencyとして、`@secretlint/core 14.1.0`を厳密pinで追加した。推移的に8つが入る。

| パッケージ | 版 | license | 保守者 | 公開日 | 依存 |
|---|---|---|---|---|---|
| @secretlint/core | 14.1.0 | MIT | 1 | 2026-11-22 | 下の6つ |
| @secretlint/profiler | 14.1.0 | MIT | 1 | 2026-11-22 | なし |
| @secretlint/types | 14.1.0 | MIT | 1 | 2026-11-22 | なし |
| @textlint/regexp-string-matcher | 2.0.4 | MIT | 2 | 2026-11-16 | なし |
| debug | 4.4.3 | MIT | 2 | 2025-09-13 | ms |
| ms | 2.1.3 | MIT | 55 | 2020-12-08 | なし |
| picomatch | 4.0.7 | MIT | 4 | 2026-08-24 | なし |
| structured-source | 4.0.0 | BSD-2-Clause | 2 | 2023-01-08 | boundary |
| boundary | 2.0.0 | BSD-2-Clause | 2 | 2023-01-07 | なし |

- すべて14日以上前の公開。`@secretlint/core` 14.1.0は、作業時（2026-12-06T10:20Z）に公開から14日と約6時間。
- install時のscript（`preinstall`・`install`・`postinstall`）はない。`@textlint/regexp-string-matcher`の`prepare`は、registryのtarballでは実行されない（install自体もscriptなし）。
- lockfileのintegrityは、9つともregistryの`dist.integrity`と一致した。
- `pnpm audit`: No known vulnerabilities found。
- SBOM: `pnpm sbom --sbom-format cyclonedx --filter @accesskit/dlp-secretlint --prod`で、CycloneDX 1.7、component 11（上の9つ、`@accesskit/dlp-detectors`、`libphonenumber-js`）。ファイルはコミットしていない。
- `@accesskit/dlp-detectors`はdependency（`workspace:*`、packすると`0.0.0`）、`@accesskit/dlp`はpeer（型だけ）。
- lockfile: 84行（このパッケージのimporter、rootのdevDependency、上の9つ）。
- 他のパッケージの依存は変わらない（`check:boundaries`）。

## 7. 検証コマンドと結果

| コマンド | 結果 |
|---|---|
| `node --test packages/dlp-secretlint/test/` | 9件中9件pass |
| `pnpm test`（typecheck、check:generated、check:boundaries） | 479件中479件pass、fail 0。boundariesは8パッケージでok |
| `pnpm run package:check` | ok（consumerの実行と型の検査を含む）。tarball: dlp-secretlint 6ファイル・3,213 bytes。bundle（Node、bytes / gzip）: dlp-secretlint 123,384 / 35,762（85 module、dlp-detectorsからは`offsets.js`・`fold.js`だけ）。consumerの第三者のlicenseに、BSD-2-Clauseが2つ（structured-source、boundary） |
| `pnpm run bench` | `bench: ok` |
| `pnpm audit` | No known vulnerabilities found |
| `docs/plan/v0.1`で`shasum -a 256 -c MANIFEST.sha256` | ok |

## 8. 引継ぎ

| # | 内容 | 先 |
|---|---|---|
| 1 | 参照ホストへの組込み（routeのplanにscannerを渡す、メール・電話・秘密のDLP profileの設定、指標portの共有） | D2-02c |
| 2 | precision/recall（L05: 分割された秘密、§2のrecallの観察、日本語の中の秘密）、p50/p95/p99、締切（L04）。ワーカーでの実行の要否 | D2-03 |
| 3 | ADR-052の採否。規則の選び方（推奨の27個、AWSのアクセスキーIDを報告するoptionを有効にするか） | PO |

## 9. 安全上の残余リスク

- **実行中の計算は止められない:** 締切が過ぎても、lintは最後まで走る（計測の最悪は約15 ms）。scannerは締切で結果を捨てる。
- **再現率:** §2の観察（TLDが7文字以上のbasic認証のURL、`password`を含むパスワード、AWSのアクセスキーID、短い秘密鍵）、規則のない種類の秘密、行をまたぐ秘密は見つけない（D2-03で測る）。
- **単一保守者:** `@secretlint/*`は保守者1名。規則の一覧と版を固定し、版を上げるときは、Detectorの版とprofileの更新を要する。
- **Node専用:** ブラウザやedgeのruntimeでは使えない。
- **BSD-2-Clause:** consumerがbundleするときは、structured-sourceとboundaryの著作権表示が要る。
- **ADR-052はproposed。**

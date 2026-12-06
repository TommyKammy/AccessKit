# D2-02a | 定型Detector（メール・国内電話）と、正規化・offsetの補助

- 実施日: 2026-12-06 JST
- ブランチ: `d2/02-fixed-detectors`（main `601a431`の上）
- 位置付け: D2-02を3つのdeltaに分けた1つ目（I1-08a〜eと同じ分け方）。D2-02bはSecretlintのadapter、D2-02cは参照ホストへの組込み
- 受入: L03（正規化とoffset: 見つけた範囲が原文の範囲であること、redactの後に何も残らないこと）を、contract/property試験で確かめる。D2-03のGateでL01〜L05を経路ごとに確かめる前提
- 関係: ADR-008、ADR-019、ADR-049、ADR-050、ADR-051（新規）、04 §3、04 §5、INV-16、S11
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0、TypeScript 6.0.3、fast-check 4.10.3、libphonenumber-js 1.13.17

## 1. 変更範囲

| 対象 | 内容 |
|---|---|
| `packages/dlp-detectors`（新規、private） | `src/fold.ts`（1:1の置換、長さの検査、`isRangeOf`、`codePointRangeToUtf16`）、`src/email.ts`（メール）、`src/phone.ts`（国内電話）、`src/offsets.ts`（adapter向けの再export）。entryは`./email`・`./phone`・`./offsets`（rootなし） |
| `packages/dlp-detectors/test/detectors.test.mjs`（新規、10件） | 下記§3 |
| 配線 | rootの`tsconfig.json`の参照、rootのdevDependency（`workspace:*`）、check-boundaries（pure、許す依存は`@accesskit/dlp`と`libphonenumber-js`）、package-check（tarballの検査、entryの指定、subpathのimportの許可、bundle 3つ）、lockfile |
| `test/consumer/app.mjs`・`app.ts` | インストールしたパッケージで、exportの一覧、deep importとrootのimportの拒否、電話の版とインストールされたライブラリの版の一致、2つのDetectorでのscan（全角の電話とメールのredact）、code pointの変換。型の検査 |
| ADR | ADR-051（proposed）を追加。READMEを更新 |

core・provider-casl・protector-json・enforcement・audit・dlp・参照ホストは変えていない。

## 2. 設計の要点（ADR-051）

- **正規化は1:1の置換:** UTF-16のcode unitを1つずつ置き換え、長さを変えない。見つけた範囲が、そのまま原文の範囲になる（対応表なし）。長さが変われば、throwする。
- **メール:** regexなしの手書きの走査。`@`ごとに64 + 253歩まで。長すぎるlocal partやdomainは、一部を拾わずにアドレスとしない。
- **電話:**
  - ライブラリの本文検索（`findPhoneNumbersInText`）は使わない。D2-02で試した結果、次の挙動があった。
    - `,`・`;`・`x`で次の番号の先頭をつなげ、残りを見落とす。
    - `+81 …`の隣や特定の空白の並びで、番号を見落とす（下記の性質試験で見つけた）。
  - 候補の切出しは自作し、ライブラリには`isValid`だけを聞く。
  - groupを丸ごとつないだ最も長い有効な候補を採る。短い候補で止めると、数字が残る（`0800-123-456-7`）。
- **版:** 電話は`2+libphonenumber-js.1.13.17`。ライブラリを上げると版が変わり、古い版を固定したprofileはscannerの作成で失敗する（ADR-049）。
- **port:** 文字列でなければ`unsupported`/`NOT_TEXT`。電話はライブラリのthrowを`error`/`LIBRARY_ERROR`、範囲の不一致を`error`/`OFFSET_MISMATCH`にする。

## 3. 受入

`packages/dlp-detectors/test/detectors.test.mjs`（10件）:

| 試験 | 確かめること |
|---|---|
| entry | exportの一覧。電話の版の後半が、インストールされたlibphonenumber-jsの版と一致する |
| メール | 正確な範囲（全角、絵文字の後、日本語の中、複数、先頭の`.`）、アドレスでない物（1文字のTLD、`-`で始まる・終わるラベル、`..`、数字を含むTLD、`localhost`など）。上限: local 64文字と63文字のラベルは見つけ、1文字多ければ見つけない。255文字と256文字のdomainは見つけない（先頭の253文字だけでは通る形も） |
| 電話 | 正確な範囲（日本語の中、全角、ダッシュとチルダの変種、`+81`、括弧、`tel:`）。`,`・`;`・`x`・改行で2つの番号をつながない。最も長い有効な候補（`0800-123-456-7`）、内側のgroupから探し直さない（`+81 03-1234-5678`）、空白2つの間（`090  1234  5678`）。番号でない物（日付、10桁の数字のID、桁の足りない番号） |
| 折り畳み | 長さを変えない（性質）。範囲の外の文字（lone surrogateを含む）は変えない |
| offset | code pointの範囲を正確に変換する（性質、300回）。範囲でない物（空、逆、負、範囲外、整数でない、surrogateを分ける）は拒否する |
| 仕事の上限 | 64 KiBの悪意のある入力11種で、メールと電話の両方が2秒未満 |
| scannerを通す（L03） | 2つのDetectorのfindingが`invalid`にならない。重なる範囲（電話番号のlocal partのメール）は1つのmaskになる |
| 性質（L03、300回） | 日本語・全角・絵文字・改行の間に入れた電話かメールの、全体も末尾の4文字も、redactの後に残らない |
| 性質（1,000回） | 両方のDetectorの範囲が、本文の範囲であり、並んでいて重ならない（lone surrogate、全角、改行、`+`・`(`を含む入力） |
| 文字列でない | `unsupported`/`NOT_TEXT`、throwしない |

性質試験の初期の実装（ライブラリの本文検索）は、L03の性質で失敗した（`+81 90 1234 5678  090-1234-5678`の後半の見落としなど）。失敗した入力は、電話の試験に回帰の例として残した。

### 計測（64 KiBの悪意のある入力、1プロセスで3回、ms）

| 入力 | 長さ | findings | 時間（1回目 / 2回目 / 3回目） |
|---|---|---|---|
| メール `@`の繰返し | 65,536 | 0 | 1.8 / 0.9 / 0.9 |
| メール `a@`の繰返し | 65,536 | 0 | 2.2 / 1.5 / 1.3 |
| メール `@`の後に`a.`の繰返し | 65,535 | 0 | 0.2 / 0.1 / 0.1 |
| メール 64文字の`a`と`@`の繰返し | 65,520 | 0 | 1.0 / 0.8 / 0.7 |
| 電話 `1`の繰返し | 65,536 | 0 | 1.3 / 0.7 / 0.8 |
| 電話 `1-`の繰返し | 65,536 | 0 | 38.8 / 38.1 / 37.4 |
| 電話 `0-`の繰返し | 65,536 | 0 | 43.3 / 38.8 / 45.2 |
| 電話 `0 `の繰返し | 65,536 | 0 | 42.8 / 41.5 / 42.5 |
| 電話 `(0`の繰返し | 65,536 | 0 | 52.0 / 40.3 / 42.4 |
| 電話 `01-`の繰返し（最悪） | 65,535 | 0 | 149.7 / 141.6 / 136.4 |
| 電話 `0 9 `の繰返し | 65,536 | 2,730 | 30.6 / 27.5 / 26.2 |
| 電話 `0  9  `の繰返し | 65,532 | 1,820 | 22.4 / 22.0 / 20.9 |
| 電話 `+1 `の繰返し | 65,535 | 0 | 2.7 / 1.6 / 1.5 |
| 電話 `090-1234-5678 `の繰返し | 65,534 | 4,681 | 14.9 / 14.3 / 14.1 |
| メール `taro@example.jp `の繰返し | 65,536 | 4,096 | 1.2 / 0.8 / 0.7 |

- 時間の大半は、ライブラリの呼出しである。安い検査（`+`なしは先頭が0、2桁目が0以外、10桁か11桁）で呼出しを減らした。2桁目の条件を入れる前は、`0-`・`0 `・`(0`の繰返しが約250〜270 msだった。
- `0 9 `の繰返しは、10〜11桁の有効な番号として見つかる（2,730件）。findingsが512を超えるので、scannerはblockにする（04 §5）。
- 締切（Detectorごとに2秒、04 §5）の内側である。p50/p95/p99と、1/16/64 KiBの日本語・英語の本文での計測は、D2-03で行う（08 §2）。

## 4. 欠陥注入

`packages/dlp-detectors/src`を1か所ずつ変え、build後に`packages/dlp-detectors/test/`を実行し、元に戻した。29件のうち25件を失敗で検出した。

| mutant | 結果 |
|---|---|
| P1 `,`を間の文字に加える | 残った（等価: ライブラリが`,`を含む候補を有効としない） |
| P2 空白2つ以上の間でrunを切る | 検出 |
| P3 `(`を候補に含めない | 検出 |
| P4 `+`を候補に含めない | 検出 |
| P5 候補を11桁までにする | 検出 |
| P6 最も長い候補でなく、最初の有効な候補を採る | 検出 |
| P7 長音符（U+30FC）を`-`にしない | 検出 |
| P8 チルダを`-`にしない | 検出 |
| P9 findingの内側のgroupから探し直す | 検出 |
| P10 portで範囲を検査しない | 残った（防御: findPhonesは正しい範囲しか返さず、外から誤った範囲を入れる口がない） |
| P11 ライブラリのthrowを捕まえない | 残った（防御: 固定した版でthrowする入力を見つけていない） |
| P12 改行を間の文字に加える | 残った（等価: ライブラリが改行を含む候補を有効としない） |
| E1 local partの上限を65にする | 検出 |
| E2 長すぎるlocal partの並びを受け入れる | 検出 |
| E3 ラベルの上限を64にする | 検出 |
| E4 最後のラベルに数字を許す | 検出 |
| E5 先頭の`.`を除かない | 検出 |
| E6 末尾の`.`と`-`を除かない | 検出 |
| E7 長すぎるdomainの並びを受け入れる | 検出 |
| E8 ラベル1つで足りるとする | 検出 |
| E9 `-`で始まる・終わるラベルを許す | 検出 |
| E10 width foldをしない | 検出 |
| F1 和字間隔を空白にしない | 検出 |
| F2 width foldの範囲を1つ狭める | 検出 |
| F3 置換で長さを変える | 検出 |
| F4 surrogateを分ける範囲を許す | 検出 |
| F5 code pointをcode unitとして数える | 検出 |
| F6 空の範囲を許す | 検出 |
| F7 整数でないoffsetを許す | 検出 |

P2・P6・P9・E7は、初回の注入では残った。試験を加えて検出した。

- E7: 255文字のdomainでは、先頭の253文字の最後のラベルがたまたま1文字だった。256文字の例を加えた。
- P6: 最初の版の例（`0800-123-4567`）は、10桁でgroupが切れていなかった。`0800-123-456-7`を加えた。
- P2: 当初の実装は、空白2つ以上でrunを切っていた。注入で、この規則が見つける物を変えないこと（最も長い有効な候補だけを採るため）が分かった。一方で`090  1234  5678`を見落とすので、規則を外し、その例を加えた（ADR-051のAlternatives）。

## 5. 依存差分（ADR-019）

- 追加: `@accesskit/dlp-detectors`のdependencyとして`libphonenumber-js 1.13.17`を厳密pinで追加した。
  - license MIT、依存なし、保守者1名。
  - 公開日2026-11-19（14日以上前）。1.13.18（2026-12-03）は14日未満のため対象外。
  - install時のscript（`preinstall`・`install`・`postinstall`）はない（`prepublishOnly`・`postversion`は公開者側）。
  - lockfileのintegrityは、registryの`dist.integrity`と一致した。
- `@accesskit/dlp`は、peerDependencyとdevDependency（`workspace:*`）にした。型だけを参照し、runtimeではimportしない。
- `pnpm audit`: No known vulnerabilities found。
- SBOM: `pnpm sbom --sbom-format cyclonedx --filter @accesskit/dlp-detectors --prod`で、CycloneDX 1.7、componentは`libphonenumber-js 1.13.17 MIT`の1つ（ファイルはコミットしていない）。
- lockfile: このパッケージのimporter、rootのdevDependency、`libphonenumber-js@1.13.17`の18行。
- 他のパッケージの依存は変わらない（`check:boundaries`）。

## 6. 検証コマンドと結果

| コマンド | 結果 |
|---|---|
| `node --test packages/dlp-detectors/test/` | 10件中10件pass |
| `pnpm test`（typecheck、check:generated、check:boundaries） | 470件中470件pass、fail 0。boundariesは7パッケージでok |
| `pnpm run package:check` | ok（consumerの実行と型の検査を含む）。tarball: dlp-detectors 10ファイル・5,796 bytes。bundle（bytes / gzip）: dlp-email 1,609 / 858（`email.js`と`fold.js`だけ）、dlp-phone 123,311 / 30,115（libphonenumber-js MIT）、dlp-contacts（scannerと2つのDetector）134,229 / 34,234 |
| `pnpm run bench` | `bench: ok` |
| `pnpm audit` | No known vulnerabilities found |
| `docs/plan/v0.1`で`shasum -a 256 -c MANIFEST.sha256` | ok |

## 7. 引継ぎ

| # | 内容 | 先 |
|---|---|---|
| 1 | Secretlintのadapter（`@secretlint/core`と選択rules、厳密pin。code pointなどのoffsetを`./offsets`で変換、不一致はerror） | D2-02b |
| 2 | 参照ホストへの組込み（routeのplanにscannerを渡す、DLP profileの設定、指標portの共有） | D2-02c |
| 3 | precision/recall（L05: 国際化ドメイン、引用符つきのlocal part、電話の書式の網羅）、1/16/64 KiBの日本語・英語でのp50/p95/p99、締切（L04） | D2-03 |
| 4 | ADR-051の採否 | PO |

## 8. 安全上の残余リスク

- **再現率:** メールは、引用符つきのlocal part、IPリテラル、国際化ドメインを見つけない。電話は、4文字以上の間、改行、`,`をまたぐ書式を見つけない（D2-03で測る）。
- **min metadata:** 有効かどうかは、min metadataの規則（番号の長さと先頭の桁）で決まる。番号の種別（携帯・固定）は区別しない。本文中の、電話でない10〜11桁の数字の並び（`0`で始まる物）をredactしうる。
- **単一保守者:** libphonenumber-jsは保守者1名。判定は`isValid`の1か所だけで、候補の切出しは自作なので、別の実装に差し替えられる。版を上げるときは、Detectorの版が変わり、profileの更新が要る。
- **走査の回数:** fieldごとに、Detectorの数だけ走査する（ADR-050と同じ、D2-03で計測）。
- **ADR-051はproposed。**

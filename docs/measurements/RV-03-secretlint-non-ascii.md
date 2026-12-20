# RV-03 | Secretlintのadapterは、ASCII以外の文字を含む接続文字列を見つける（DOC-17 R-03、ADR-052 改訂3）

- 実施日: 2026-12-20 JST（§10の再確認と、その指摘の直しを含む）
- ブランチ: `fix/rv-03-secretlint-non-ascii`（main `6e97c0e`の上）
- 位置付け: [DOC-17](DOC-17-review-findings.md) §5.1の決定の、P1の直しの3つめ（R-03）。直しの後、独立レビューのレビュアーに差分を見てもらう（DOC-16 §4.1の4）
- 関係: ADR-052 §6〜§8、ADR-049（必須のDetectorの誤りはblock、redactの範囲の併合）、04 §3・§5、L02・L03、D2-02d
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0、TypeScript 6.0.3、`@secretlint/core` 14.1.0

## 1. 問題

独立レビュー（[報告](../review/v0.1-independent-review-report.md)）のR-03。DOC-17 §3.1で再現した。

- D2-02d（ADR-052 §7）から、adapterはSecretlintに本文でなく写しを渡していた。写しでは、ASCIIの英字以外の文字を空白にする。日本語の文字のすぐ後のtokenを見つけるためである。
- 写しは、tokenの**中**にあるASCII以外の文字も空白にする。接続文字列のパスワードやユーザー名にかな・漢字・アクセントつきの文字があると、写しの中でtokenが切れる。
- `postgres://admin:秘密pass123@…`・`postgres://管理者:…`・`postgres://admin:sécret…`は、生の`@secretlint/core` 14.1.0（同じ規則）では各1件、`secretlintDetector()`では0件だった。このブランチの直す前のコードでも、5つの形（§4）がどれも0件であることを確かめた。
- D2-02dの記録の§9は「写しが変えるのは、tokenの前の境界だけ」と書いていた。誤りである（§2で訂正を追記した）。

## 2. 変更範囲

| ファイル | 中身 |
|---|---|
| `packages/dlp-secretlint/src/port.ts` | 本文をlintし、写しが本文と違えば写しもlintする。範囲の和（同じ範囲は1つ、位置の順）を報告する。どちらかの答えの誤りや例外は検出全体の`error`。signalは各lintの前・間・後に見る |
| `packages/dlp-secretlint/src/index.ts` | `SECRETLINT_DETECTOR_VERSION`を`3+secretlint.14.1.0`に上げた。冒頭の説明 |
| `packages/dlp-secretlint/test/secretlint.test.mjs` | 試験4件を追加、3件を改めた（§4。1件の追加と1件の改めは§10のM-02・M-03）。版の固定を3に |
| `examples/reference-host/config/ticket-output.dlp.json`、`ticket-input.dlp.json` | 参照ホストのprofileの版の固定を3に |
| `test/consumer/app.ts` | consumerの例の版の型を`3+secretlint.${string}`に |
| `scripts/faults/RV-03.mjs`（新規）、`scripts/faults/D2-02d.mjs`、`test/scripts/fault-injection.test.mjs` | 欠陥注入の一覧（§5）。D2-02dの2件は、置換の元の文を新しいコードに合わせた |
| `docs/adr/ADR-052-secretlint-adapter.md`、`docs/adr/README.md` | §6の版、§7の注記、§8（新規）、証跡、052の行 |
| `docs/measurements/D2-02d-secretlint-japanese.md` | §9の誤りの訂正を追記 |
| `docs/measurements/RV-03-dlp-eval.json`（新規） | 合成コーパスでの評価の出力（§6） |
| `docs/review/RV-03-recheck-report.md`（新規） | レビュアーの再確認の報告（§10）。受け取ったまま |

契約（contracts/11）、Detectorのport（`@accesskit/dlp`）、公開の型は変えていない。版が変わるので、`2+secretlint.14.1.0`を固定したprofileは、scannerの作成で失敗する（ADR-049。黙って古い挙動にはならない）。

## 3. 実装

| 本文 | 前（改訂2） | 後（改訂3） |
|---|---|---|
| ASCII以外の文字がない | 写し（=本文）を1回lint | 本文を1回lint（変わらない） |
| ASCII以外の文字がある | 写しだけをlint | 本文、次に写しをlintし、範囲の和 |

- **範囲の和:** 2つの答えの範囲を、`[start, end)`が同じものは1つにして、位置の順に並べる。重なる範囲はそのまま報告し、redactではscannerが併せる（ADR-049）。
- **重なりの例:** 本文に対する接続文字列の規則は、URLの後の日本語の文字（`…/appです`の`です`）まで範囲に含める（生のSecretlintと同じ）。写しではその文字が空白なので`…/app`まで。両方を報告し、redactは長いほうまで伏せる（伏せすぎる方向。安全側）。重なるときに写しの範囲だけを採る案は、短い範囲が本文の範囲の一部しか覆わないとき、ASCII以外の文字の部分を漏らしうるので採らなかった（ADR-052 §8）。
- **誤り:** どちらかの答えが、規則の外のID、本文の範囲でない範囲、messagesのない結果、例外なら、もう片方の答えがよくても検出全体が`error`（04 §3。必須のDetectorの`error`はblock、ADR-049）。部分的な結果は返さない。
- **締切:** signalを、1回目の前、1回目と2回目の間、2回目の後に見る。間でabortしていれば、2回目をlintせずに`timeout`。

## 4. 試験

| 試験 | 確かめること |
|---|---|
| 「RV-03 (DOC-17 R-03): a connection string with non-ASCII letters inside is reported…」 | パスワードがかな・漢字（`秘密pass123`）、ユーザー名が漢字（`管理者`）、パスワードがアクセントつき（`sécret…`）、ユーザー名がハングル（mysql）、パスワードが半角カナ（mongodb）の5つ。それぞれ単独・日本語の文の中（空白の後）・改行の後・日本語のすぐ後（空白なし、§10のM-03）の4つの置き方で、生のSecretlintが報告する範囲はどれもadapterの範囲にあり、パスワードを覆う。D2-02dの、日本語の文字のすぐ後のtokenも見つけたまま |
| 「RV-03 property (L03): nothing of a password with non-ASCII letters survives the redact…」 | 上の5つを日本語の文（空白なしで続けるものを含む）・絵文字・改行の間に1〜3個置き、scannerのredactの後にパスワードが残らない（性質試験、100 run） |
| 「RV-03: the port lints the text, then its copy if it differs…」 | ASCII以外の文字があれば本文・写しの順に2回lintし、範囲の和（同じ範囲は1つ、位置の順）。なければ1回。2回目の答えの誤り（messagesなし・範囲の誤り・規則の外のID）と例外は検出全体の`error`。2つのlintの間のabortは`timeout`で、2回目はlintしない。§10のM-03で足したもの: 1回目の答えの誤り・例外なら2回目をlintしない。2回目の途中のabortは`timeout`（1回目のfindingsも捨てる）。写しの範囲は写しでなく本文で確かめる（`a𠮷b`の写し`a  b`で`[1, 2]`は範囲だが、本文では`𠮷`を切るので`OFFSET_MISMATCH`） |
| 「RV-03 (re-check M-02): a range of raw Secretlint that splits a surrogate pair is an error…」 | 接続文字列の後に`あ`96個と`𠮷です`を続けた本文では、生のSecretlintの範囲が`𠮷`を切る。adapterは`OFFSET_MISMATCH`の`error`、必須のDetectorのscannerは`DETECTOR_FAILED`でblock |
| D2-02d「a token directly after a non-ASCII letter…」（改めた） | 接続文字列（`database`）では、写しの範囲（`…/app`）と、本文の範囲（`…/appです`）の両方を報告する |
| 「bounded work (04 §5)…」（改めた） | 64 KiBの悪意のある入力に、ASCII以外の文字を含む5つ（漢字だけ、日本語の後のtoken、ASCII以外の文字を含む接続文字列の形、それを含む文、半角カナの`a:b@`形）を足した。2回lintしても2000 msの中 |

- `secretlint.test.mjs`は16件（D2-02dの12件に4件を足した）。`pnpm test`は751件（RV-02の747件に4件を足した）。

## 5. 欠陥注入

`node scripts/fault-injection.mjs <ID> --allow-dirty --json <file>`。各一覧のbaselineはpassした。

| 一覧 | 結果 |
|---|---|
| RV-03（新規、10件。段: build・secretlint.test） | 10/10を検出（§10の直しの後。直す前の8件も8/8を検出） |
| D2-02d（置換の元の文を2件改めた: 「写しを使わず本文をそのままlintする」は、直したコードでは写しをlintしないことが同じ欠陥。「Detectorの版を上げない」は版3から） | 6/6を検出 |
| D2-03a（変えていない。段: build・評価の試験） | 16/16を検出 |

| # | 欠陥 | 結果 |
|---|---|---|
| 1 | 写しだけをlintする（直す前） | 検出（secretlint.test 4件） |
| 2 | 原文だけをlintする | 検出（secretlint.test 4件） |
| 3 | 写しが原文と同じでも2回lintする | 検出（secretlint.test） |
| 4 | 2つのlintの間でsignalを見ない | 検出（secretlint.test 2件） |
| 5 | 片方の答えの誤りを飛ばす | 検出（secretlint.test 2件） |
| 6 | 同じ範囲を2度報告する | 検出（secretlint.test 4件） |
| 7 | 範囲を並べない | 検出（secretlint.test 2件） |
| 8 | 写しの範囲を写しに対して確かめる | 検出（secretlint.test） |
| 9 | lintの例外を握りつぶす | 検出（secretlint.test 2件） |
| 10 | Detectorの版を3に上げない | 検出（secretlint.test 6件） |

- 8・9は§10の再確認の後に足した（M-03）。検出した試験の数は、§10の直しの後の実行のもの。

## 6. 合成コーパスでの評価（`pnpm run eval:dlp --json docs/measurements/RV-03-dlp-eval.json`）

- exit 0（`dlp-eval: ok`。`fixed`群の漏れ0）。
- D2-02dの評価（`D2-02d-dlp-eval.json`）と比べ、違うのはDetectorの版（`secretlint@3+secretlint.14.1.0`）だけである。秘密は36件中26件を覆い、誤検出0、precision 1、recall 0.7222で、D2-02dと同じ。
- 合成コーパスには、ASCII以外の文字を含む接続文字列の例がない。この直しの効果は§4の試験で確かめた。例をコーパスに足すかは§8に書く。

費用（手元で1回、各3 run、ms）。D2-02bの記録§3と同じく、`bench:dlp`ではなく、Detectorの`detect`を直接呼んだ（D2-02dの記録§6は`bench:dlp`）。

| 64 KiBの入力 | lintの回数 | 見つけた数 | ms |
|---|---|---|---|
| `a`だけ | 1 | 0 | 4 / 1 / 1 |
| 漢字だけ | 2 | 0 | 4 / 3 / 3 |
| 日本語の後のGitHub token（繰り返し） | 2 | 1524 | 16 / 14 / 12 |
| `postgres://管理者:秘密@`（繰り返し） | 2 | 0 | 2 / 2 / 2 |
| ASCII以外の文字を含む接続文字列の文（繰り返し） | 2 | 1129 | 9 / 9 / 8 |

## 7. 確かめたこと

| コマンド | 結果 |
|---|---|
| `pnpm test` | 751/751 pass（§10の直しの後。直す前は750/750） |
| `pnpm run package:check` | pass（consumerの例の版の型を含む。§10の直しの後にも） |
| `pnpm run eval:dlp --json docs/measurements/RV-03-dlp-eval.json` | exit 0（§6）。§10の直しの後に`node scripts/dlp-eval.mjs`を流し、出力がこのJSONと同じことを確かめた |
| 欠陥注入 RV-03・D2-02d・D2-03a | §5 |
| `cd docs/plan/v0.1 && shasum -a 256 -c MANIFEST.sha256` | 29件OK |
| `git diff --check` | 問題なし |

- `pnpm run test:postgres`は流していない（このdeltaはPostgreSQLの経路に触れない）。

## 8. 安全上の残余リスク

- **伏せすぎ:** 本文に対する接続文字列の規則が、URLの後の日本語の文字まで範囲に含めることがある（生のSecretlintと同じ）。redactでは、その文字も伏せる。参照ホストのprofileでは秘密はblockなので、答えは変わらない。
- **文字を切る範囲は誤り（§10の再確認のM-02）:** 上流の接続文字列の規則は、長さの上限をUTF-16の単位で数える（`/u`のない正規表現）。URLのすぐ後に空白なしでASCII以外の文字が長く続き、上限がsurrogate pairの文字（`𠮷`など）の途中にかかると、生のSecretlintはその文字を切る範囲を返す。adapterはそれを推し量って直さず、`OFFSET_MISMATCH`の`error`にする（04 §3、ADR-052 §4）。必須のDetectorならscannerは`DETECTOR_FAILED`でblock（参照ホストでは503。漏えいはしない）、必須でないDetectorなら`skipped`で、その秘密は通る（必須でないDetectorの誤りの扱い、ADR-049）。本文もlintするようになったので、`\p{L}`のsurrogate pairの文字（D2-02dの写しでは空白2つだった）でも起きうるようになった（絵文字などは前から）。手元で、`…/app`の後に`あ`96個と`𠮷です`を続けた本文で確かめ、§4の試験にした。
- **重なる範囲の数え方（M-02）:** URLのすぐ後に日本語の文字が続く接続文字列は、写しの範囲と本文の長い範囲の2つになり、1つの秘密が`findingCount`では2件に数えられる（`redactedRanges`は1）。findingsの上限（512）には早く届く（届けば`TOO_MANY_FINDINGS`でblock、安全側）。
- **生のSecretlintが見つけない形は、見つけない:** 本文もlintするので、生のSecretlintが見つけるものは見つける。生のSecretlintが見つけない形（例: ユーザー名やパスワードにASCII以外の文字があるbasic認証のURL。手元で確かめて0件）は、これまでどおり見つけない。
- **費用:** ASCII以外の文字がある本文は2回lintする。64 KiBで多くて16 ms（§6）。予算（04 §5）の中である。
- **版の変更:** profileが`2+secretlint.14.1.0`を固定するホストは、scannerの作成で失敗する。製品は公開前なので、参照ホストのprofileとconsumerの例だけを直した。
- **合成コーパス:** ASCII以外の文字を含む接続文字列の例がない（§6）。足すなら、別のdeltaで足す（評価の数値が変わるため）。

## 9. POの確認と次

- POは、再確認の報告（§10）とM-01〜M-03の直しをもとに、R-03を**解消で確定した**（2026-12-20、DOC-16 §4.1の4、09 §1）。DOC-17 §5.2に記録した。これで、独立レビューのP1（R-01・R-02・R-03・R-05）はすべて解消で確定した。
- RV-04（R-04、P2）。

## 10. レビュアーの再確認（2026-12-20）

DOC-16 §4.1の4により、独立レビューと同じレビュアー（Antigravity CLI 1.6.0、`gemini-4-neon-xhigh`、effort xhigh、同じ許可・禁止の一覧）に、commit `6000f39`のcloneで`git diff 6e97c0e 6000f39`を見てもらった。報告は[`docs/review/RV-03-recheck-report.md`](../review/RV-03-recheck-report.md)（受け取ったまま）。終わった後、cloneは変わっていなかった（`git status --porcelain`は空、HEADは`6000f39`、remoteなし）。

- **判定:** R-03は「解消」。レビュアーは、報告で使った2つの文字列を含む29の場合（かな・漢字・ハングル・アクセントつき（NFC・NFD）・半角カナ・`𠮷`を含む接続文字列、日本語のすぐ後、URLの後の日本語）で、生のSecretlintと`secretlintDetector()`・scanner（block・redact）を自分のscriptで比べ、生のSecretlintの範囲をすべて含み、redactの後にパスワードが残らないことを確かめた。参照ホストのprofile、D2-02dの直し、範囲の和、2回のlintの誤り・例外・abort、64 KiBの費用、版2の拒否も確かめた。`eval:dlp`の出力は記録のJSONと同じ。試験は750/750、MANIFESTは29/29。
- **新しい指摘と、このdeltaでの直し（2026-12-20、POの指示「RV-03で直す」）:** P0〜P2はなし。

| ID | 重要度 | 指摘 | 直し |
|---|---|---|---|
| M-01 | P3 | scannerの範囲の併合をADR-050と書いた（ADR-049）。費用の測り方を「D2-02dの記録§6と同じ」と書いた（D2-02dは`bench:dlp`。直接呼んだのはD2-02b）。`port.ts`のコメントに誤りだった旧文が残り、次の文と矛盾。ADRの一覧の052の行のstatusが改訂2のまま | 参照と書き方を直した。`port.ts`のコメントを1つの筋にした。052の行のstatusと決定の列を改訂3に合わせた |
| M-02 | P3 | 残余リスクに、生のSecretlintがsurrogate pairを切る範囲を返したときの`OFFSET_MISMATCH`（必須ならblock・503、必須でなければ飛ばされる）と、重なる範囲で`findingCount`が2件になることがない | §8とADR-052 §8に書いた。手元で再現して試験にした（§4） |
| M-03 | P3 | 写しの範囲を本文で確かめることを縛る試験がない。2回lintする経路で、1回目の誤りで2回目を呼ばないこと・2回目の途中のabortの試験がない。日本語のすぐ後（空白なし）の接続文字列の試験がない。`catch`を握りつぶす欠陥が一覧にない | 試験（§4）と欠陥2件（§5の8・9）を足した |

- 3件ともP3なので、DOC-16 §4.1の4により再確認は頼まない。

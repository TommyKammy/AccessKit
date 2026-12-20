# D2-02d | Secretlintのadapter: 日本語の文字のすぐ後のtoken（ADR-052 改訂2）

- 実施日: 2026-12-17 JST
- ブランチ: `d2/02d-secretlint-ja`（main `1b1275a`の上）
- 位置付け: D2-02b（Secretlintのadapter）の修正。D2-03aの記録の§7 #3を閉じる
- 受入:
  - DOC-06（2026-12-17）のPO決定: 「日本語の文字のすぐ後のtokenの見落とし（D2-03a §4）をadapterで直してから、ADR-052を採る」
  - L03（範囲が原文の範囲であること、redactの後に何も残らないこと）とL05（固定パターンの漏れ0）を保つ
- 関係: ADR-052、ADR-049、ADR-051、04 §3、08 §3、INV-14、INV-16、S11、S16
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0、TypeScript 6.0.3、@secretlint/core 14.1.0

## 1. 変更範囲

| 対象 | 内容 |
|---|---|
| `packages/dlp-secretlint/src/port.ts` | 走査用の写し`lintCopyOf`（§2）。portはライブラリに写しを渡し、範囲は本文で検査する |
| `packages/dlp-secretlint/src/index.ts` | 版を`2+secretlint.14.1.0`に上げた。説明の追記 |
| `examples/reference-host/config/ticket-output.dlp.json`・`ticket-input.dlp.json` | profileが固定するSecretlintの版を`2+secretlint.14.1.0`に |
| `test/consumer/app.ts` | 版の型（`2+secretlint.${string}`） |
| `packages/dlp-secretlint/test/secretlint.test.mjs` | 版の期待値。新しい試験3件（§3） |
| `test/dlp/corpus.mjs` | 日本語の文字のすぐ後のtokenを`fixed`群に（§4） |
| `docs/measurements/D2-02d-dlp-eval.json`（新規） | 評価の出力（§4の数値の元） |
| `scripts/faults/D2-02d.mjs`（新規）、`test/scripts/fault-injection.test.mjs` | 欠陥注入の一覧（6件、§5）と、一覧のIDの登録 |
| ADR-052、`docs/adr/README.md` | 決定の§6・§7、代替案、証拠、status |

依存差分: なし。

## 2. 原因と直し方

**原因:** `@secretlint/core` 14.1.0の組込みの規則のうち、このadapterが使う27個の中の20個は、tokenの直前に`(?<!\p{L})`を置く。語にくっついた文字列をtokenとしないためである。`\p{L}`はかな・漢字も含む。日本語は語を空白で区切らないので、かな・漢字のすぐ後のtokenは、どれも見つからなかった。

- 20個: npm、sendgrid、shopify、stripe、github、gitlab、grafana、anthropic、groq、huggingface、linear、notion、1password、hashicorp-vault、vercel、databricks、docker、figma、cloudflare、tailscale。
- インストールした規則のソースで確かめた。D2-03aの記録では推測と書いていた。
- Slack（`\b`）とOpenAI（境界なし）は、この形ではない。だから、日本語のすぐ後でも見つかっていた。

**直し方（`lintCopyOf`）:**

- Secretlintには、本文の写しを渡す。写しでは、ASCIIの英字以外の文字（`(?![A-Za-z])\p{L}`）を、UTF-16の1単位ごとに空白1つに置き換える。surrogate pairの文字（例: 𠮷）は空白2つになる。
- 写しは本文と同じ長さで、置き換えた位置のほかは本文と同じである。だから、写しの中の範囲はそのまま本文の範囲になる。範囲は、これまでどおり本文に対して`isRangeOf`で検査する。
- ASCIIの英字は置き換えない。`abc`のすぐ後のtokenを見つけないという規則自身の判断は、そのまま残る。
- 版は`2+secretlint.14.1.0`に上げた。古い版を固定したprofileは、scannerの作成で失敗する（ADR-049）。参照ホストのprofileは新しい版にした。

採らなかった案（ADR-052の代替案）:
- tokenの直前の文字だけを置き換える案。規則ごとのtokenの形を、adapterが知る必要がある。
- かな・漢字だけを置き換える案。ハングルや全角の英字の後で、同じ見落としが残る。
- 空白を挿入する案。写しの長さが変わり、範囲を本文に戻す変換が要る。

## 3. 試験（`packages/dlp-secretlint/test/secretlint.test.mjs`、12件中12件pass）

| 試験 | 確かめること |
|---|---|
| 走査用の写し | 例の文字列で、かな・漢字・surrogate pairの漢字・アクセントつきの文字が空白になり、`ghp_x`・絵文字・全角の句読点・全角の数字・改行は残る。ASCII・記号・絵文字・結合文字だけの文字列は変わらない。性質（300回、任意のUTF-16）: 同じ長さで、各単位は元のままか空白で、ASCII以外の文字が残らない |
| 文字のすぐ後のtoken | 13種のtoken（既存の10種と、GitLab・Hugging Face・Grafana）を、10種の文字列のすぐ後に置き、正確な範囲で見つける。10種は、かなで終わる語・漢字・半角カナ・surrogate pairの漢字・ハングル・全角の英字・アクセントつきの文字・数学用の英字。ASCIIの`abc`のすぐ後のtokenは、これまでどおり見つけない |
| 性質（L03、200回） | 日本語の文字の間にくっつけて置いた秘密は、scannerを通ると伏せられ、全体も末尾の8文字も残らない |

既存の試験9件（範囲、文中の無効化、漏えい、ライブラリの誤り、締切、64 KiBの悪意のある入力、scanner、L03の性質）は、そのまま通る。

## 4. 合成コーパスでの評価（`pnpm run eval:dlp`、`D2-02d-dlp-eval.json`）

コーパスの変更:
- D2-03aの`variant`の5件（sc-v01〜v04、sc-v15）を、`fixed`群のsc-f18〜f22に移した。いずれも日本語の文字のすぐ後のtokenで、GitHub・npm・Stripe・GitLab・Slackである。
- 同じ形の2件を足した。sc-f23（Hugging Face）とsc-f24（Grafana）。
- 元のIDは使い回さない。
- 件数は121件から123件になった（fixed 63、variant 24、negative 36。ja 49、en 74）。

| 秘密（`secret.credential`） | D2-03a | D2-02d |
|---|---|---|
| 全体のrecall | 0.59（34件中20件） | 0.72（36件中26件） |
| 全体のprecision | 1 | 1 |
| `fixed`群 | 19件中19件 | 26件中26件 |
| 日本語の文のrecall | 0.55（11件中6件） | 0.92（13件中12件） |
| 秘密の誤検出 | 0 | 0 |

- メールと電話の数値は変わらない。誤検出の一覧（9件）も、D2-03aと同じである。
- `fixed`群の値で配送されたものは0（72個）。
- 残余は27件から23件になった。秘密の残余はsc-v05〜v14の10件で、2行に分かれたtoken、全角のtokenなど、D2-03a §4のとおりである。

## 5. 欠陥注入（`scripts/faults/D2-02d.mjs`、6件）

段は、build、adapterの試験、評価のGate（`scripts/dlp-eval.mjs`。`fixed`群の見落としで失敗する）の3つ。

```
node scripts/fault-injection.mjs D2-02d --allow-dirty --json <file>
```

| # | 欠陥 | 結果 |
|---|---|---|
| 1 | 写しを使わず本文をそのままlintする | 検出（adapterの試験2件fail） |
| 2 | かな・カナだけを空白にする（漢字・ハングルなどは残す） | 検出（3件fail） |
| 3 | ASCIIの文字も空白にする（規則の自前の境界を外す） | 検出（8件fail） |
| 4 | 1文字を空白1つにする（surrogate pairで長さが変わる） | 検出（4件fail） |
| 5 | 文字を消す（写しが短くなり、範囲がずれる） | 検出（6件fail） |
| 6 | Detectorの版を上げない（profileの固定が旧版のまま通る） | 検出（4件fail） |

baselineはpass。6件中6件を検出し、等価な変異は0だった。実行後、ソースは元に戻った。どの欠陥も、最初の試験の段で止まった。

## 6. 費用（`pnpm run bench:dlp`、手元で1回、3 run。JSONは置いていない）

写しを作る分と、日本語が空白になって規則の前段の絞込みを通る行が増える分だけ、日本語の本文で遅くなった。予算（D2-03b）の中に収まる。

| 場面（3 runの最悪のp99、ms） | D2-03b（改訂1） | D2-02d（改訂2） | 予算 |
|---|---|---|---|
| Secretlint、日本語64 KiB | 0.05 | 1.02 | 20 |
| Secretlint、英語64 KiB | 0.14 | 0.29 | 20 |
| scanner、日本語64 KiB | 0.72 | 1.49 | 50 |
| scanner、英語64 KiB | 1.26 | 1.21 | 50 |
| 一覧の最大のページ（約1 MiB） | 15.2 | 22.2 | 500 |
| 走査の最も多いページ（6.25 MiB） | 115.8 | 127.3 | 1500 |
| 病的な64 KiB、Secretlint（max） | 18.4 | 18.5 | 200 |

D2-03bの記録の数値とCIの段は、改訂1のときのものである。予算は変えていない。

## 7. 検証コマンドと結果

| コマンド | 結果 |
|---|---|
| `node --test packages/dlp-secretlint/test/secretlint.test.mjs` | 12件中12件pass |
| `pnpm run eval:dlp --json docs/measurements/D2-02d-dlp-eval.json` | exit 0（`fixed`群の漏れ0） |
| `node scripts/fault-injection.mjs D2-02d --allow-dirty --json <file>` | 6/6検出、baseline pass |
| `node scripts/fault-injection.mjs D2-03a --allow-dirty --json <file>` | 16/16検出、baseline pass（コーパスを変えたので再実行） |
| `pnpm run bench:dlp --json <file>` | exit 0（`bench:dlp: ok`）。§6 |
| `pnpm test` | 564件中564件pass、boundaries ok |
| `pnpm run package:check` | exit 0（consumerの版の型を含む） |
| `pnpm audit` | 既知の脆弱性なし |
| MANIFEST（`docs/plan/v0.1/MANIFEST.sha256`） | 29件OK |

## 8. 引継ぎ

| # | 内容 | 先 |
|---|---|---|
| 1 | `@secretlint/core`を上げるとき: 規則の前の境界の書き方を確かめ直す（写しが前提にするのは`(?<!\p{L})`）。版を上げる | ライブラリの更新のとき |
| 2 | 残りの秘密のvariant（2行に分かれたtoken、全角のtoken、規則のない平文のパスワードなど。D2-03a §4） | 記録のみ（08 §3） |

## 9. 安全上の残余リスク

- **写しが変えるのは、tokenの前の境界だけ:** ASCII以外の文字を空白にするので、その文字が規則の一部になる形（全角の英字で書いたtoken、sc-v13）は、これまでどおり見つけない。
  - **（RV-03で訂正、2026-12-20）** この項は誤りだった。写しは、tokenの中にあるASCII以外の文字も空白にする。だから、接続文字列のパスワードやユーザー名にかな・漢字・アクセントつきの文字があると、写しの中でtokenが切れ、生のSecretlintなら見つけるものを見つけなかった（独立レビューのR-03、DOC-17 §3.1）。RV-03で、本文と写しの両方をlintして範囲の和をとるように直した（版3、ADR-052 §8、[RV-03の記録](RV-03-secretlint-non-ascii.md)）。
- **見つける量が増える方向の変化:** 日本語の文字のすぐ後の、tokenの形の文字列を見つけるようになった。合成コーパスでは、誤検出は増えなかった。ただし実データでは、tokenの形の識別子（例: 日本語の後の`ghp_`で始まる無関係の文字列）がblockになることがありうる。参照ホストのprofileでは、秘密はblockである。
- **版の変更:** profileが`1+secretlint.14.1.0`を固定するホストは、scannerの作成で失敗する。黙って古い挙動になることはない。製品は公開前なので、参照ホストのprofileだけを直した。

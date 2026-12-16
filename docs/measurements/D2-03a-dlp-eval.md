# D2-03a | DLPの検出の評価（合成コーパス、分類別のprecision/recall）

- 実施日: 2026-12-16 JST
- ブランチ: `d2/03-dlp-gate`（main `a8ea2c0`の上）
- 位置付け: D2-03を3つのdeltaに分けた1つ目（D2-02a〜cと同じ分け方）。
  - D2-03a（この記録）: L05。合成コーパスと、分類別のprecision/recall。
  - D2-03b: L04。1/16/64 KiBでのDetectorごとのp50/p95/p99、既定の締切、budget、listenerの解放。
  - D2-03c: 必須・任意・不要の3経路への停止の注入（ADR-008）と、D2のGateの報告。
- 受入: L05（診断・検出の評価: 原文なし、分類別のprecision/recall、残余の明示）。08 §3「既知の固定パターン合成fixtureで漏れ0は必須だが、未知情報の検出率100%とはしない」。
- 関係: ADR-008、ADR-049、ADR-051、ADR-052、ADR-053、04 §3、08 §3、INV-14、INV-16、S09、S16
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0、TypeScript 6.0.3、libphonenumber-js 1.13.17、@secretlint/core 14.1.0

## 1. 変更範囲

| 対象 | 内容 |
|---|---|
| `test/dlp/corpus.mjs`（新規） | 合成の評価コーパス、121件（§2） |
| `test/dlp/evaluate.mjs`（新規） | 照合（`judge`・`covers`）、Detectorと参照のoutput profileでの評価（`evaluate`）、組立て（`referenceSetup`） |
| `test/dlp/eval.test.mjs`（新規、7件） | コーパスの形、合成であること、照合、Gate、報告に原文がないこと、Gateが落ちること（§3） |
| `scripts/dlp-eval.mjs`（新規）、`package.json` | `pnpm run eval:dlp [--json <file>]`。報告を出し、Gateが落ちればexit 1 |
| `docs/measurements/D2-03a-dlp-eval.json`（新規） | この記録の報告（§4の数値の元） |
| `scripts/faults/D2-03a.mjs`（新規）、`test/scripts/fault-injection.test.mjs` | 欠陥注入の一覧（16件、§5）と、一覧のIDの登録 |
| ADR-051・ADR-052、`docs/adr/README.md` | 証拠の欄にD2-03aを足した（statusは変えていない） |

製品パッケージ（`packages/`）と参照ホストのコードは変えていない。

## 2. 評価の方法

### コーパス（`test/dlp/corpus.mjs`）

- **合成だけ:**
  - メールは予約されたdomain（`example.*`、`.test`、`.invalid`、`.example`、文書用のIP `192.0.2.0/24`）だけを使う。
  - 電話は、Detectorの試験と同じ慣用の見本の番号を使う。
  - 秘密の形の値は、実行時に部品をつないで作る。リポジトリに秘密の形の文字列そのものは置かない。試験で、コーパスのソースにSecretlintが何も見つけないことを確かめる。
- **件数:** 121件。うち日本語47件、英語74件。

| 群 | 件数 | 意味 |
|---|---|---|
| `fixed` | 56 | 定型Detectorの記録（ADR-051、ADR-052）が扱うと書いた範囲の値と表記。08 §3により、漏れは0でなければならない |
| `variant` | 29 | その範囲の外の表記や文脈。D2-02a・D2-02bで再現率の観察として挙げたもの、と、ほかの表記。測るだけで、漏れは残余として列挙する |
| `negative` | 36 | どの分類の値も含まない文（紛らわしいもの、一般の文）。見つけた物はすべて誤検出 |

- **値の範囲:** 部品から計算する。手で書いたoffsetはない。
- **注記:** 各件に、値を含まない説明（`note`）を付ける。報告は、件のIDとこの注記で残余と誤検出を示す。

### 照合（`judge`）

- 期待した範囲ごとに、同じ分類の発見のうち重なるものを集める。
  - それらの和集合が範囲全体を覆えば`covered`。
  - 一部だけなら`partial`。redactすると一部が残るので、漏れとして数える。
  - 重なるものがなければ`missed`。
  - 1つの発見が範囲と同じ境界なら`exact`。
- 発見は、同じ分類の期待した範囲と重なれば`correct`、そうでなければ誤検出。別の分類の値の上の発見も、誤検出に数える。
- recall = covered ÷ 期待した範囲。precision = correct ÷ 発見（発見がなければnull）。

### 効果（scanner）

- 参照ホストのoutput profile（`ticket-output`）でscanする。メールと電話はredact、秘密はblockで、Detectorはすべて必須。
- 本文を渡す結果（allowまたはredact）で、値の全体がredactの範囲に覆われていなければ「漏れた」と数える。

### Gate

- `fixed`群で、`partial`と`missed`が0、漏れた値が0であること。
- すべての件で、すべてのDetectorが`ok`と答えること（L01: 失敗を「見つからない」にしない）。
- 違反は報告の`failures`に入り、`pnpm test`（`eval.test.mjs`）と`eval:dlp`が失敗する。

### 原文なし（INV-14）

- 報告にあるのは、件のID、注記、分類、数だけである。本文、値、範囲は入れない。
- 試験で、報告のJSONに、6文字以上のどの値も、12文字以上のどの本文も含まれないことを確かめる。`text`・`start`・`end`・`ranges`・`value`というkeyもない。

## 3. 試験（`test/dlp/eval.test.mjs`、7件）

| 試験 | 確かめること |
|---|---|
| コーパスの形 | IDが一意、IDの群の文字と群の一致、範囲が本文の中、範囲が重ならない、negativeは値を持たない、凍結 |
| 件数の下限 | 分類ごとに、`fixed`の値が日本語・英語それぞれ3以上、`variant`の値が5以上、negativeが5件以上、一般の文が5件以上 |
| 合成だけ | メールのdomainが予約されたもの。コーパスのソースにSecretlintが何も見つけない |
| 照合 | 和集合での被覆、partial、missed、exact、別の分類の発見は誤検出 |
| Gate | `fixed`群で分類ごとにrecall 1、`partial`と`missed`が0、漏れた値0、`allow`の件なし。`failures`が空。残余は`variant`だけ |
| INV-14 | 報告に値・本文・範囲がない |
| Gateが落ちること | 電話のDetectorを何も見つけない物に替えると、`ph-f01`の見落としと漏れ、`mx-f01`の漏れが報告される（後者はメールだけredactされた本文に電話が残る）。Secretlintを`error`を返す物に替えると、その旨が報告され、scanはすべてblockする（漏れ0） |

## 4. 結果（`D2-03a-dlp-eval.json`）

Detector: `email@1`、`phone@2+libphonenumber-js.1.13.17`、`secretlint@1+secretlint.14.1.0`。profile: `ticket-output@1`。

### 分類別（全121件）

| 分類 | 期待 | covered | partial | missed | exact | 発見 | 誤検出 | precision | recall |
|---|---|---|---|---|---|---|---|---|---|
| contact.email | 30 | 23 | 0 | 7 | 23 | 29 | 6 | 0.7931 | 0.7667 |
| contact.phone | 30 | 24 | 0 | 6 | 24 | 28 | 4 | 0.8571 | 0.8000 |
| secret.credential | 34 | 20 | 0 | 14 | 17 | 20 | 0 | 1.0000 | 0.5882 |

### 群別

| 群 | 分類 | 期待 | covered | missed | 発見 | 誤検出 | precision | recall |
|---|---|---|---|---|---|---|---|---|
| fixed | contact.email | 23 | 23 | 0 | 26 | 3 | 0.8846 | **1** |
| fixed | contact.phone | 23 | 23 | 0 | 23 | 0 | 1 | **1** |
| fixed | secret.credential | 19 | 19 | 0 | 19 | 0 | 1 | **1** |
| variant | contact.email | 7 | 0 | 7 | 2 | 2 | 0 | 0 |
| variant | contact.phone | 7 | 1 | 6 | 1 | 0 | 1 | 0.1429 |
| variant | secret.credential | 15 | 1 | 14 | 1 | 0 | 1 | 0.0667 |
| negative | contact.email | 0 | - | - | 1 | 1 | 0 | - |
| negative | contact.phone | 0 | - | - | 4 | 4 | 0 | - |
| negative | secret.credential | 0 | - | - | 0 | 0 | - | - |

- `fixed`の秘密で`exact`が16/19なのは、basic認証とDB接続文字列（3件）である。期待した範囲は認証情報の部分で、規則はhostまでの長い範囲を返す。範囲は期待した範囲を含むので、covered。
- `partial`は、どの群でも0だった。

### 言語別

| 言語 | 分類 | 期待 | covered | 発見 | 誤検出 | precision | recall |
|---|---|---|---|---|---|---|---|
| ja | contact.email | 13 | 11 | 12 | 1 | 0.9167 | 0.8462 |
| ja | contact.phone | 16 | 14 | 16 | 2 | 0.8750 | 0.8750 |
| ja | secret.credential | 11 | 6 | 6 | 0 | 1 | 0.5455 |
| en | contact.email | 17 | 12 | 17 | 5 | 0.7059 | 0.7059 |
| en | contact.phone | 14 | 10 | 12 | 2 | 0.8333 | 0.7143 |
| en | secret.credential | 23 | 14 | 14 | 0 | 1 | 0.6087 |

### 効果（参照のoutput profile）

| 群 | 件数 | allow | redact | block | 値 | 漏れた値 |
|---|---|---|---|---|---|---|
| fixed | 56 | 0 | 37 | 19 | 65 | **0** |
| variant | 29 | 25 | 3 | 1 | 29 | 27 |
| negative | 36 | 32 | 4 | 0 | 0 | 0 |

negativeの4件のredactは誤検出による。値は漏れないが、無害な部分が伏せられる（可用性の費用）。

### 残余: 見落とし（すべて`variant`、27件）

| Detector | 件 | 内容 |
|---|---|---|
| メール | em-v01〜v07（7件） | `[at]`・`[dot]`での難読化、空白を含む引用符つきのlocal part、IPリテラル、国際化ドメイン、`@`の前後の空白、ASCII以外のlocal part、domainの中の改行 |
| 電話 | ph-v01〜v06（6件） | 番号の中の改行、漢数字、4文字の区切り、`,`の区切り、`/`の区切り、`+`の代わりの国際プレフィックス`00` |
| 秘密 | sc-v01〜v04（4件） | **日本語の文字のすぐ後に置かれたtoken**（GitHub、npm、Stripe、GitLab）。下記 |
| 秘密 | sc-v05〜v14（10件） | 2行に分かれたtoken、規則のない平文のパスワード、AWSのアクセスキーID、TLDが7文字のbasic認証、`password`を含むパスワードのbasic認証、短い秘密鍵、Bearer JWT、一般的な`api_key=`、全角のtoken、SendGridのkey |

見つけた`variant`は2件だった。数字を1文字ずつ空白で区切った電話（ph-v07）と、日本語の文字のすぐ後のSlackのtoken（sc-v15）である。

**新しく分かったこと（Secretlintと日本語）:**

- tokenが日本語の文字（かな・漢字）のすぐ後にあると、GitHub・npm・Stripe・GitLab・Hugging Faceの規則は見つけない。例:「トークンは」に続けてtokenを書いた文。
- 空白、全角のコロン、「の後では見つける。tokenのすぐ後に日本語が続くのは問題ない。
- SlackとOpenAIの規則は、日本語の文字のすぐ後でも見つける。
- この7つの規則と7つの文脈の組合せは、コーパスとは別に手元のスクリプトで確かめた（スクリプトは残していない）。コーパスには4つの規則の分（sc-v01〜v04）と、Slackの分（sc-v15）を入れた。
- 規則の前の境界の書き方によると推測するが、規則の中身は確かめていない。
- D2-02bの試験は、全角の句読点（`：`、`＝`）の後だけを試していた。日本語の文章では起こりやすい書き方なので、§7で直す候補に挙げる。

### 誤検出（9件、11個）

| 件 | 分類 | 内容 | 効果 |
|---|---|---|---|
| em-n02 | contact.email | `@2x`を含む画像のファイル名 | redact（無害な部分を伏せる） |
| ph-n04 | contact.phone | 先頭が0の10桁の請求番号 | redact |
| ph-n11 | contact.phone | 先頭が0でhyphenを含む品番 | redact |
| sc-n10 | contact.phone（2個） | commitのhash（16進の中の数字の並び） | redact |
| sc-f06、sc-f07、sc-v08、sc-v09、mx-f04 | contact.email | URLの認証情報の`パスワード@host`をメールとして見つける | 秘密が見つかればblockが勝つ。sc-v08・sc-v09では秘密を見つけないので、この誤検出のredactがパスワード（`@`の直前のatextの文字の並び。この2件では全体）とhostを伏せ、ユーザ名は残る |

秘密の誤検出は0だった（`sha256`のdigest、公開証明書、パスワードのない接続文字列、`sk-learn`、prefixだけ、placeholder、base64、URLのquery、commitのhash）。

## 5. 欠陥注入（`scripts/faults/D2-03a.mjs`、16件）

- 試験の段は評価（`eval.test.mjs`）だけにした。Detectorの単体試験は含めない。各欠陥が、コーパスのGate、または評価自身の試験で見つかることを確かめる。

```
node scripts/fault-injection.mjs D2-03a --allow-dirty --json <file>
```

| # | 欠陥 | 結果 |
|---|---|---|
| 1 | メール: 全角を畳まない | 検出（eval.test） |
| 2 | メール: local partに`+`を認めない | 検出 |
| 3 | メール: 最後のlabelを6文字までにする | 検出（下記） |
| 4 | メール: domainの末尾の`.`を除かない | 検出 |
| 5 | 電話: 全角を畳まない | 検出 |
| 6 | 電話: 長音記号をhyphenにしない | 検出 |
| 7 | 電話: 波線をhyphenにしない | 検出 |
| 8 | 電話: 前の`(`を候補に含めない（範囲が欠ける） | 検出（partial） |
| 9 | 電話: `+`を国際形式として扱わない | 検出 |
| 10 | 電話: 区切りを1文字までにする | 検出 |
| 11 | 秘密: GitHubの規則を外す | 検出 |
| 12 | 秘密: 範囲の終わりを1つ手前にする | 検出（partial） |
| 13 | 参照profile: 電話を許可にする | 検出（漏れ） |
| 14 | 評価: 一部だけ覆う範囲を覆ったと数える | 検出（照合の試験） |
| 15 | 評価: redactの結果の漏れを数えない | 検出（Gateが落ちることの試験） |
| 16 | 評価: `ok`でない答えを失敗にしない（L01） | 検出（Gateが落ちることの試験） |

- 結果: baselineはpass。16件中16件を検出。等価な変異は0。実行後、ソースは元に戻り、`git status`に変更は残らなかった。
- **1回目は15/16だった:**
  - #3を見落とした。コーパスの「長いTLD」の件が`.travel`（6文字）で、欠陥の上限の内側だった。
  - コーパスの欠陥として、件を7文字の予約TLD`.example`に直した（em-f15）。2回目で16/16。
  - #15は、はじめの試験では見つからない形だった（電話だけの件はallowで漏れるため、redactの経路を通らない）。一覧を書く段階で気づき、`mx-f01`（メールだけredactされる件）の漏れを確かめる行を試験に足した。

## 6. 検証コマンドと結果

| コマンド | 結果 |
|---|---|
| `pnpm test` | 551件中551件pass、boundaries ok |
| `pnpm run eval:dlp --json docs/measurements/D2-03a-dlp-eval.json` | exit 0（`dlp-eval: ok`）、§4 |
| `node scripts/fault-injection.mjs D2-03a --allow-dirty --json <file>` | 16/16検出、baseline pass |
| `pnpm audit` | 既知の脆弱性なし |
| MANIFEST（`docs/plan/v0.1/MANIFEST.sha256`） | 29件OK |

依存差分: なし（`package.json`はscriptの追加だけ。lockfileは変わらない）。

## 7. 引継ぎ

| # | 内容 | 先 |
|---|---|---|
| 1 | 1/16/64 KiBの日本語・英語でのDetectorごとのp50/p95/p99、timeout率、既定の締切（Detectorごと2秒、全体5秒）をどこが持つか、listenerの解放、一覧（最大100行 × 文字列field × 3つのDetector）の走査の費用（L04、08 §2で具体値を固定） | D2-03b |
| 2 | 必須・任意・不要の3経路への停止の注入（ADR-008）。D2のGateの報告。ADR-008・049〜053の採否の材料 | D2-03c |
| 3 | 日本語の文字のすぐ後のtokenをSecretlintが見つけない件（§4）。adapterで、走査用の写しの中の、tokenの直前の日本語の文字を空白に置き換える（長さを変えないので範囲はそのまま）などの対策が考えられる。Detectorの版が変わり、profileの版の固定も変わる。ADR-052の変更として別のdeltaで | PO判断（D2-02bの修正） |
| 4 | 電話の誤検出（先頭が0の10〜11桁の業務番号、16進の中の数字）。文脈（「請求番号」など）を見ないので、固定のDetectorでは避けにくい。redactなので漏れにはならないが、伏せる量が増える | 記録のみ |
| 5 | コーパスを増やすとき: 08 §3の「影響別評価」（秘密とPIIの重み付け）。D3（Presidio）の前に、閾値をリスクオーナーと決める | D3の前 |

## 8. 安全上の残余リスク

- **再現率は100%ではない:** §4の27件の見落としは、本番でもそのまま見落とす。DLPの未検出を、開示の許可の根拠にしない（08 §3）。特に、日本語の文の中のtoken（§7 #3）は起こりやすい。
- **コーパスの範囲:** 121件の合成データであり、実際の文書の分布を代表しない。precision/recallの値は、このコーパスでの値である。`fixed`群の漏れ0は、Detectorの記録が扱うと書いた表記についてだけの主張である。
- **群の分け方:** `fixed`と`variant`の境は、ADR-051・ADR-052の記録が扱うと書いたかどうかで決めた。表記を`variant`に置けばGateは通るので、件を足すときは、その根拠を注記に書く。
- **効果の評価はoutput profileだけ:** input profile（すべてblock）は、見つけた物がすべてblockになるので、見落としの集合はここと同じである。write経路での効果は、D2-01b・D2-02cの試験の範囲。

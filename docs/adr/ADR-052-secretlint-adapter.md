# ADR-052 | Secretlintのadapter（選択rules、文中の無効化の排除、Node専用の別パッケージ）

> [ADR-071](ADR-071-preview-export-boundaries.md)（2026-12-22）による変更。初回配布では `./offsets` を廃止し、SecretlintはUTF-16の範囲を内部で検査する。固定検査器との依存を外し、検査条件を維持する。

- Status: accepted（DOC-06、2026-12-17 PO決定「日本語の文字のすぐ後のtokenの見落とし（D2-03a §4）をadapterで直してから採る」に従い、D2-02dの修正（§7、改訂2）とともに採る）。起案: D2-02b、2026-12-06
- Date: 2026-12-06
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 関係: 02（秘密情報: Secretlint、coreと選択rulesだけ。CLI/ファイル走査依存、出力漏えい、time budget、Node境界を調査）、04 §3（Secretlintの選択rules、offsetの厳密変換）、04 §5、ADR-008（外部adapterは別entry・別パッケージ）、ADR-019、ADR-049、ADR-051（`./offsets`）、INV-16、S11、S16、受入L03

## Context

04 §3は、必須の定型Detectorの候補として、秘密情報（Secretlintの選択rules）を挙げる。02は、Secretlintの採用の条件として、次の調査を求める。

- CLI・ファイル走査への依存
- 出力の漏えい
- time budget
- Node境界

D2-02bで、`@secretlint/core` 14.1.0を調べた（記録§2）。

- **規則はcoreに入った:** v14から、規則はcoreの組込みになった。`@secretlint/secretlint-rule-preset-recommend`はdeprecated（「coreに組み込まれた」）。規則のパッケージを別に入れる必要はない。
- **API:** `lintSource({ source: { content, filePath, contentType }, options: { config, maskSecrets, noPhysicFilePath } })`。ファイル・CLI・設定ファイルを読まずに、文字列を検査できる。
- **範囲:** 結果のmessageの`range`は、検査した文字列へのUTF-16のindex（絵文字の後で確かめた）。
- **message:** 本文（秘密そのもの）を`data`と`message`に持つ。`maskSecrets: true`で`****`になる。
- **文中の無効化:** 推奨の規則の`filter-comments`は、本文中の`secretlint-disable`の注釈で、findingを消す。検査される本文が、自分の検査を止められる。
- **Node境界:** profilerが`node:perf_hooks`を、`debug`が`tty`・`util`をimportする。neutralのplatformではbundleできない（Node専用）。
- **推移的な依存:** 8つ（`@secretlint/profiler`・`types`、`@textlint/regexp-string-matcher`、`debug`、`ms`、`picomatch`、`structured-source`、`boundary`）。

## Decision（提案）

### 1. 別パッケージ`@accesskit/dlp-secretlint`（private、Node専用）

- `@accesskit/dlp-detectors`のentryにはしない（ADR-008）。そうすると、メールと電話だけを使うホストにも、Secretlintの依存8つが入るからである。
- 依存は`@secretlint/core 14.1.0`（厳密pin）と、`@accesskit/dlp-detectors`（`./offsets`の`isRangeOf`）。`@accesskit/dlp`はpeer（型だけ）。
- パッケージのソースは、Node・DOMの型も、`node:`のimportも使わない（check-boundariesのpure）。Nodeが要るのは依存である。package-checkは、このbundleをNodeのplatformで作る。
- 公開するのは、`secretlintDetector()`、ID・版・分類・規則の一覧の定数だけ。Secretlintの型は公開しない。

### 2. 選択rules: 推奨の規則から`filter-comments`を除いた27個

- 一覧は、規則のIDの固定の配列（`SECRETLINT_RULE_IDS`）。各IDを`getBuiltinRule`で取り出し、組込みの規則でなければ、`secretlintDetector()`がthrowする（起動時の設定の誤り）。
- `filter-comments`を除くので、本文中の`secretlint-disable`は効かない。他の規則は、注釈を読まない。
- 推奨でない規則（canary、`pattern`）は入れない。規則のoptionは既定のまま（AWSのアクセスキーIDは、既定では報告されない。IDであり秘密ではない、という上流の判断）。
- 一覧を変えたら、版を変える。

### 3. 出力の漏えいを防ぐ

- messageからは、`ruleId`と`range`だけを読む。`message`・`data`は読まない。`maskSecrets: true`で、ライブラリの中でも秘密を伏せる。
- findingは`{ detectorId, detectorVersion, classification, start, end }`だけ。
- 分類はすべての規則で1つ（`secret.credential`）。profileは、秘密に対して1つの効果を決める（取引先ごとには決めない）。規則の名前は、証跡にも出ない。
- `debug`は、環境変数`DEBUG`で有効になると、filePath（固定の名前）とoptions（規則の設定）をstderrに書く。本文は書かない（D2-02bで確かめた）。

### 4. 結果の検査（04 §3）

次のどれかなら、`error`にする。findingを一部だけ返すことはしない。

| 条件 | code |
|---|---|
| ライブラリのthrow、`messages`が配列でない結果 | `LIBRARY_ERROR` |
| 一覧にない`ruleId` | `UNEXPECTED_RULE` |
| `range`が2要素の配列でない、`isRangeOf`を満たさない（空・逆・範囲外・整数でない・surrogate pairを分ける） | `OFFSET_MISMATCH` |

必須のDetectorの`error`は、拒否になる（ADR-049）。

### 5. 締切

- `lintSource`は、1つのpromiseの後ろの同期の仕事である。signalは、呼ぶ前と後に確かめる（中断なら`timeout`/`ABORTED`）。
- 実行中に締切が過ぎた場合は、scannerが締切で打ち切る（ADR-049）。ただし、実行中の計算は止められない。
- 64 KiBの悪意のある入力で最悪約15 ms（記録§3）。

### 6. 版

`3+secretlint.14.1.0`（D2-02bは改訂1の`1+secretlint.14.1.0`。D2-02dで§7を加えて改訂2にした。RV-03で§8を加えて改訂3にした）。adapterの改訂とライブラリの版をつなぐ。ライブラリを上げると版が変わり、古い版を固定したprofileはscannerの作成で失敗する（ADR-049）。

### 7. 走査用の写し（D2-02d、改訂2）

- Secretlintに渡すのは本文ではなく写しである。写しでは、ASCIIの英字以外の文字（`\p{L}`: かな・漢字・ハングル・全角や半角カナ・アクセントつきの文字など）を、UTF-16の1単位ごとに空白1つに置き換える。
- 理由: 組込みの規則の多く（推奨27個のうち20個。GitHub・npm・Stripe・GitLab・Hugging Face・Grafanaなど）は、tokenの直前に`(?<!\p{L})`を置く（語にくっついた文字列をtokenとしない）。日本語は語を空白で区切らないので、かな・漢字のすぐ後のtokenをどれも見つけなかった（D2-03a §4）。
- 写しは本文と同じ長さで、置き換えた位置のほかは本文と同じである。写しの中の範囲は、そのまま本文の範囲になる。範囲は、これまでどおり本文に対して`isRangeOf`で検査する（§4）。
- ASCIIの英字は置き換えない。`abc`のすぐ後のtokenを見つけないという規則自身の判断は、変えない。
- 影響: 置き換えは、tokenの前の境界を外すだけである。合成コーパスで、秘密の誤検出は増えなかった（D2-02d、記録§4）。日本語の本文では遅くなるが、予算の中に収まる（記録§6）。
- （RV-03で改めた）写しだけを渡すと、tokenの中にASCII以外の文字があるもの（接続文字列のパスワードやユーザー名がかな・漢字・アクセントつきの文字）が、写しでは空白で切れて見つからなかった。§8。

### 8. 本文と写しの両方をlintする（RV-03、改訂3、DOC-17 R-03）

- Secretlintには、本文を渡し、写しが本文と違えば写しも渡す。見つかった範囲の和（同じ範囲は1つ、位置の順）を報告する。写しは日本語の文字のすぐ後のtokenを、本文はtokenの中にASCII以外の文字があるものを見つける。
- どちらかの答えが誤り（規則の外のID、本文の範囲でない範囲、messagesのない結果、例外）なら、検出全体が`error`である（§4）。signalは、それぞれのlintの前・間・後に見る（§5）。
- ASCII以外の文字のない本文は、写しと同じなので1回だけlintする（費用は変わらない）。
- 重なる範囲は、そのまま報告する（scannerがredactで併せる。ADR-049）。本文に対する接続文字列の規則は、URLの後の日本語の文字まで範囲に含めることがある（生のSecretlintと同じ）。そのときは写しの範囲と、それより長い本文の範囲の両方を報告し、redactは長いほうまで伏せる（安全側）。
- 本文に対する規則が、長さの上限でsurrogate pairの文字を切る範囲を返せば、これまでどおり`OFFSET_MISMATCH`の`error`である（§4。必須ならblock）。重なる2つの範囲は、findingとしては2件に数える（RV-03の再確認のM-02、記録§8）。
- 採らなかった案: 重なるときは写しの範囲を採る（短い写しの範囲が本文の範囲の一部しか覆わないとき、ASCII以外の文字の部分が漏れうる）。重なる範囲をadapterで1つに併せる（scannerが併せるので要らない。範囲は生の答えのまま残す）。

## Alternatives

- **`@accesskit/dlp-detectors`の`./secretlint`にする:** メールと電話だけのホストに、Secretlintの依存が入る。別パッケージにした。
- **推奨の規則をそのまま使う（`presetRecommend`）:** `filter-comments`が入り、本文が自分の検査を止められる（試験で確かめた）。採らない。
- **規則ごとに分類を分ける（`secret.github`など）:** profileが27個の分類を並べることになり、上流が規則を加えると、未知の分類（block）が出る。1つにした。
- **`isRangeOf`をこのパッケージに複製する:** 範囲の検査の実装が2つになる。`@accesskit/dlp-detectors/offsets`を使う（bundleに入るのは`fold.js`だけで、電話のライブラリは入らない）。
- **（D2-02d）tokenの直前の日本語の文字だけを置き換える:** 規則ごとのtokenの形を、adapterが知る必要がある。上流が規則を加えるたびに追う必要がある。採らない。
- **（D2-02d）かな・カナ・漢字だけを置き換える:** ハングル・全角の英字・アクセントつきの文字の後では、同じ見落としが残る。`\p{L}`のASCII以外すべてにした。
- **（D2-02d）空白を挿入する（置き換えずに）:** 写しの長さが変わり、範囲を本文に戻す変換が要る（範囲の誤りの種になる）。同じ長さの置き換えにした。
- **ワーカーで実行して、締切で止める:** 実行中の計算を止められる。一方で、本文をスレッドの境界を越えて渡し、起動の費用もかかる。計測した最悪の値（約15 ms）では不要と判断した。D2-03の締切の計測で見直す。

## Security invariants

- L03: 範囲は、検査した文字列のUTF-16のindex。報告の前に`isRangeOf`で検査する。誤りは`error`。
- INV-16: ライブラリのthrow、未知の規則、範囲の誤りは`error`（必須なら拒否）。
- S11: 範囲を推測で直さない。誤った結果の一部を使わない。走査用の写しは本文と同じ長さで、範囲の変換をしない（§7）。
- S16: findingと証跡に、本文・規則の名前・messageを含めない。
- 検査される本文は、検査を止められない（`filter-comments`を除く）。

## Compatibility

- 新しいパッケージ。既存のパッケージの公開面は変えていない。
- package-checkに、bundleのplatformの指定と、consumerでの製品パッケージ同士の解決（overrides）を加えた。
- 依存の追加: `@secretlint/core 14.1.0`と推移的な8つ（ADR-019の条件を満たす。記録§5）。
- 参照ホストは変えていない（D2-02c）。

## Verification evidence

D2-02b（[記録](../measurements/D2-02b-secretlint-adapter.md)）。

D2-03a（[記録](../measurements/D2-03a-dlp-eval.md)）: 合成コーパスでの再現率と誤検出。記録が扱うと書いた形（`fixed`群）はrecall 1で、誤検出は0。日本語の文字のすぐ後のtoken（GitHub・npm・Stripe・GitLab・Hugging Face）を見つけないことが新しく分かった（記録の§7 #3）。

RV-03（[記録](../measurements/RV-03-secretlint-non-ascii.md)）: §8。ASCII以外の文字を含む接続文字列（かな・漢字・ハングル・アクセントつきのパスワードやユーザー名）を、生のSecretlintと同じ範囲で見つける試験と性質試験。欠陥注入10/10。

D2-02d（[記録](../measurements/D2-02d-secretlint-japanese.md)）: §7の走査用の写し。日本語・ハングル・全角・アクセントつきの文字のすぐ後のtokenを、正確な範囲で見つける試験と性質試験。合成コーパスでは、日本語の文字のすぐ後のtoken 7件（GitHub・npm・Stripe・GitLab・Slack・Hugging Face・Grafana）を`fixed`群に移した。秘密の`fixed`群は26件中26件で、漏れは0。秘密の誤検出は0のまま。欠陥注入6件をすべて検出した。

## Rollback

`@accesskit/dlp-secretlint`を使わない（scannerにDetectorを登録しない）。他のパッケージは、このパッケージに依存しない。

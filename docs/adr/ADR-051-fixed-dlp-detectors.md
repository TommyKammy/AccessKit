# ADR-051 | 定型Detector（メール・国内電話）と、正規化・offsetの規則

> [ADR-071](ADR-071-preview-export-boundaries.md)（2026-12-22）による変更。初回配布では `./offsets` を廃止し、SecretlintはUTF-16の範囲を内部で検査する。固定検査器との依存を外し、検査条件を維持する。

- Status: accepted（DOC-06、2026-12-17 PO決定。提案どおり。variantの見落としと電話の誤検出は残余として受け入れる（D2-03a、08 §3））。起案: D2-02a、2026-12-06
- Date: 2026-12-06
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 関係: 04 §3（定型Detector、自作は固定・短い・計算量を制限できる演算だけ、正規化は検査方式ごと、offsetの厳密変換）、04 §5（64 KiB、findings 512、Detectorごとの締切2秒）、ADR-008（外部adapterは別entry・別パッケージ）、ADR-019（依存の採用）、ADR-049（Detector port、版の照合）、ADR-050、INV-16、S11、受入L03

## Context

ADR-049はDetector portとscannerを作り、ADR-050はEnforcementに組み込んだ。Detectorそのものは、テスト用の物しかない。

04 §3は、定型Detectorとして、Secretlintの選択rules、国内電話（libphonenumber-js）、メールなどを挙げる。また、次を求める。

- 自作のDetectorは、固定・短い・計算量を制限できる演算だけを使う。policyにregexを受け付けない。
- Unicode正規化は検査方式ごとに決める。offsetを原文へ戻せない場合は、redactでなくblockにする。
- 外部のDetectorがcode pointなどでoffsetを返す場合は、adapterで厳密に変換する。surrogateを分ける・範囲外・不一致はerrorにする。

D2-02では、libphonenumber-jsの本文検索（`findPhoneNumbersInText`）を試した。DLPには使えない挙動があった。

- 複数の番号から1つの長い候補を作り、それが不正なら全体を落とす（間に`+81 …`がある、空白の並びが特定の形のとき、番号を見落とす）。
- `,`・`;`・`x`をポーズや内線として読み、次の番号の先頭の数字をfindingにつなげる。その番号の残りは見つからない。redactすると、数字の一部が残る。

## Decision（提案）

### 1. 製品パッケージ`@accesskit/dlp-detectors`（private）

- entryはDetectorごとに分ける（ADR-008）。rootのentryは置かない。
  - `./email`: メール。依存なし。
  - `./phone`: 国内電話。`libphonenumber-js`（`/min`のmetadata）に依存する。
  - `./offsets`: adapterのための範囲の検査と、code pointからUTF-16への変換。
- `./email`だけを読み込むホストに、電話のライブラリは入らない（package-checkのbundleで確かめる）。
- `@accesskit/dlp`はpeer（型だけ）。scannerを読み込まない。
- 各Detectorは`{ id, version, port }`を返す。版は、見つける物が変わるたびに上げる（ADR-049: findingが持ち、profileが固定する）。電話の版は、Detector自身の改訂とライブラリの版をつなぐ（`2+libphonenumber-js.1.13.17`）。ライブラリを上げると版が変わり、古い版を固定したprofileはscannerの作成で失敗する。

### 2. 正規化は1:1の置換だけ

- 置換は、UTF-16のcode unitを1つずつ、別の1つに置き換える。長さは変わらない。折り畳んだ写しで見つけた範囲は、そのまま原文の範囲になる。offsetの対応表は持たず、戻せない場合も生じない。
- 長さを変える正規化（NFKC、展開を含むcase folding）は使わない。
- 置換の後に長さが変わっていたら、throwする（バグであり、黙ってずらさない）。
- 置換の内容:
  - 共通（width fold）: 全角のASCII（U+FF01〜FF5E）→ASCII、和字間隔（U+3000）→空白。
  - 電話だけ: ダッシュの変種（U+2010〜2015、U+2212、U+30FC、U+FF70）とチルダ（`~`、U+301C、全角のチルダはwidth foldの後に`~`）→`-`。

### 3. メール（自作、regexなし）

- 折り畳んだ写しの、各`@`（前のfindingの内側でない物）について調べる。
  - local part: `@`の直前の、RFC 5322のatextと`.`の並び。64文字まで。それより長い並びは、アドレスとしない（一部だけを拾わない）。先頭の`.`は除く。末尾が`.`なら、アドレスとしない。
  - domain: `@`の直後の、英数字・`-`・`.`の並び。253文字まで。それより長い並びは、アドレスとしない。末尾の`.`と`-`は除く。ラベルは2つ以上、それぞれ1〜63文字、先頭と末尾は`-`でない。最後のラベルは英字だけで2文字以上。
- 仕事は`@`ごとに64 + 253歩まで。本文に対して線形。
- 検出しない物: 引用符つきのlocal part、IPリテラル、国際化ドメイン（D2-03で再現率を測る）。

### 4. 国内電話（候補の切出しは自作、判定だけライブラリ）

- 候補の切出し:
  - 数字の連続を1つのgroupとする。
  - 2つのgroupの間が1〜3文字で、全部が` - . ( )`のどれかなら、同じrunにつなげる。改行・`,`・`;`・4文字以上の間・その他の文字は、runを切る。
  - runの最初のgroupの直前の`+`と、groupの直前の`(`は、そこから始まる候補に含める。
- 探索:
  - runの各groupから、groupを丸ごとつないだ候補のうち、安い検査を通り、ライブラリが有効とする最も長い物をfindingにする。続きはその後から探す（findingは重ならない）。見つからなければ、次のgroupから探す。
  - 最も長い物を採るのは、短い候補で止まると、残りの数字が見えるからである（`0800-123-456-7`）。
  - 候補は数字15桁まで。
- 安い検査（ライブラリを呼ぶ前）:
  - `+`あり: 8〜15桁（E.164）。
  - `+`なし: 先頭が0、2桁目が0以外（`00`は国際電話の識別番号）、10桁か11桁。
- 判定: `parsePhoneNumberFromString(候補, 'JP')?.isValid()`。ライブラリの本文検索は使わない（Context）。
- ライブラリの呼出しはgroupごとに数回まで。本文に対して線形（64 KiBで最悪約150 ms、記録§3）。
- portは、ライブラリのthrowを`error`/`LIBRARY_ERROR`にする。報告の前に、全範囲を`isRangeOf`で確かめ、外れていれば`error`/`OFFSET_MISMATCH`にする（04 §3）。どちらも必須なら拒否になる（ADR-049）。

### 5. offsetの補助（`./offsets`）

- `isRangeOf(text, start, end)`: 両端が整数、空でない、本文の内側、surrogate pairを分けない。
- `codePointRangeToUtf16(text, start, end)`: code pointの範囲を、UTF-16の範囲に厳密に変換する。範囲でなければ`undefined`（推測しない）。
- Secretlintのadapter（D2-02b）と、ホストが書くadapterが使う。

## Alternatives

- **libphonenumber-jsの`findPhoneNumbersInText`:** Contextの理由で採らない（DLPでは、見落としと一部の露出になる）。
- **regexで電話・メールを探す:** 04 §3の「固定・短い・計算量を制限できる演算」を満たすことを、パターンごとに示す必要がある。手書きの走査なら、仕事の上限を数えられる。
- **NFKCで正規化してから探す:** 長さが変わり、offsetの対応表が要る。対応表の誤りは露出になる。1:1の置換に限る。
- **2つ以上の空白でrunを切る:** 表の列の区切りを想定した規則だった。最も長い有効な候補だけを採るので、隣の番号とつながっても、見つける物は変わらない。一方で`090  1234  5678`を見落とす。切らないことにした。
- **1つのentryに全Detectorを入れる:** `./email`だけを使うホストに、電話のmetadata（gzip約29 KiB）が入る。entryを分ける。

## Security invariants

- L03: 折り畳みは長さを変えない。見つけた範囲は原文の範囲そのもので、報告の前に検査する。範囲の誤りは`error`（必須なら拒否）。
- INV-16: ライブラリのthrow、範囲の不一致は`error`。scannerは必須の失敗を拒否にする（ADR-049）。
- S11: 範囲の誤りを推測で直さない（`codePointRangeToUtf16`は`undefined`、portは`error`）。
- 04 §5: 64 KiBの悪意のある入力でも、仕事は線形（記録§3の計測、試験で2秒未満を確かめる）。findingsが512を超えれば、scannerがblockにする。

## Compatibility

- 新しいパッケージ。既存のパッケージの公開面は変えていない。
- 依存の追加: `libphonenumber-js 1.13.17`（MIT、依存なし、install時のscriptなし。ADR-019の条件を満たす。記録§5）。
- 参照ホストは変えていない（D2-02c）。

## Verification evidence

D2-02a（[記録](../measurements/D2-02a-fixed-detectors.md)）。

D2-03a（[記録](../measurements/D2-03a-dlp-eval.md)）: 合成コーパスでの再現率と誤検出。記録が扱うと書いた表記（`fixed`群）は、メール・電話ともrecall 1で、漏れは0。扱わない表記の見落とし（メール7件、電話6件）と、誤検出（先頭が0の業務番号、16進の中の数字、`@2x`のファイル名、URLの認証情報）を列挙した。

## Rollback

`@accesskit/dlp-detectors`を使わない（scannerにDetectorを登録しない）。他のパッケージは、このパッケージに依存しない。

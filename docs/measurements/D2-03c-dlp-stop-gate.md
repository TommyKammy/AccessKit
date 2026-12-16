# D2-03c | 3経路への停止の注入と、D2のGateの報告

- 実施日: 2026-12-17 JST
- ブランチ: `d2/03c-dlp-stop`（main `1e82c3e`の上）
- 位置付け: D2-03を3つに分けた3つ目（D2-03a: L05、[記録](D2-03a-dlp-eval.md)。D2-03b: L04、[記録](D2-03b-dlp-budget.md)）。D2の最後のdelta
- 受入:
  - ADR-008「Detectorを必要としない操作は、Detectorの停止の影響を受けない。D2-03で、任意・必須・不要の3経路それぞれについて停止を注入して確かめる」
  - D2のGate（09 Workplan「L01〜05、検出評価・必須停止契約」）。L01〜L05を経路ごとにまとめる（§4）
  - ADR-008・049〜053の採否の材料（§5）
- 関係: ADR-008、ADR-049、ADR-050、ADR-051、ADR-052、ADR-053、04 §3、04 §5、INV-14、INV-16、S09、S12、S16
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0、TypeScript 6.0.3、libphonenumber-js 1.13.17、@secretlint/core 14.1.0

## 1. 変更範囲

| 対象 | 内容 |
|---|---|
| `examples/reference-host/test/dlp-stop.test.mjs`（新規、7件） | 参照ホストのrouteへの停止の注入（§2、§3） |
| `scripts/faults/D2-03c.mjs`（新規）、`test/scripts/fault-injection.test.mjs` | 欠陥注入の一覧（8件、§3）と、一覧のIDの登録 |
| ADR-008・ADR-049・ADR-050・ADR-053、`docs/adr/README.md` | 証拠の欄（statusは変えていない） |

製品パッケージ（`packages/`）と参照ホストのコードは変えていない。

## 2. 停止の注入の方法

1つのホストに2つの型を載せる。実loopback HTTPと実SQLiteを使う。

- **Ticket:** DLPあり（`config/ticket-output.dlp.json`、`config/ticket-input.dlp.json`、定型Detector 3つ）。
- **Project:** DLPなし（I1-08bの第2のfixture）。

Detectorの停止は、次の7通り（`STOPS`）。止めたDetectorのportは、呼ばれた回数を数える。

| 停止 | Detectorの振る舞い | scannerの扱い（`dlp_result`のoutcome） |
|---|---|---|
| `error` | `{ status: 'error' }`を返す | `error` |
| `timeout` | `{ status: 'timeout' }`を返す | `timeout` |
| `unsupported` | `{ status: 'unsupported' }`を返す | `unsupported` |
| `throw` | 同期に投げる | `error` |
| `reject` | rejectする | `error` |
| `invalid` | 形の違う答え（`findings`が配列でない）を返す | `invalid` |
| `hang` | 答えない | 要求の締切（試験では500 ms）で`timeout` |

経路は次の3つ。

| 経路 | 設定 | 止めるもの |
|---|---|---|
| 必須 | Ticketのprofileのまま（3つのDetectorすべて必須） | 3つのDetectorのそれぞれを、7通りで（21通り） |
| 任意 | 出力profileで`phone`だけを任意にした、明示のprofile（試験の一時ディレクトリに書く。`config/`には置かない）。入力profileはそのまま（`phone`は必須） | `phone`を7通りで。比べるために、このprofileで必須の`email`も |
| 不要 | 同じホストのProjectのroute（DLPなし）と、DLPの前に終わるTicketの要求 | 3つのDetectorすべてを、7通りで |

## 3. 結果

`node --test examples/reference-host/test/dlp-stop.test.mjs`: 7件中7件pass（約6秒。大半は`hang`の締切待ち）。

| 試験 | 確かめたこと |
|---|---|
| 健全なホスト（基準） | 同じ`s-clean`の行は、健全なDetectorなら200で配送される（`allow`）。下の503が「検出ゼロ」ではなく停止によることの基準（L01） |
| 必須（21通り） | GET・一覧・PATCHのすべてが503（`unavailable`）。本文に行の値はない。証跡は`dlp_output`・`dlp_input`で`DETECTOR_FAILED`（`hang`は`DEADLINE_EXCEEDED`）。更新はcommitされない。指標に、止めたDetectorの`dlp_result`（上の表のoutcome）と`protection_blocked`（`DETECTOR_FAILED`）が数えられる。`hang`でも、各要求は締切で返る |
| 任意（答える停止6通り） | GETと一覧は200で配送される。`email`は伏せ、`phone`は検査されずにそのまま出る（profileが許す範囲）。証跡は`outcome: 'redact'`、`skipped: ['phone']`。指標に`phone`の`dlp_result`が数えられる。証跡・指標に本文の値はない。同じ停止で、PATCHは入力profile（`phone`は必須）で503、commitされない。このprofileで必須の`email`を止めると、GETは503 |
| 任意（`hang`） | 答えない任意Detectorは、要求の締切まで要求を止め、その後は何も配送しない（503）。下の「分かったこと」 |
| 不要: Project | 3つのDetectorを7通りで止めても、ProjectのGET・一覧・PATCHは、健全なホストと同じ答え。止めたportは0回しか呼ばれない。`dlp_result`は数えられず、Projectの証跡にDLPの記録はない |
| 不要: DLPの前に終わるTicketの要求 | sessionなし（401）、ないID（404）、読めない行（404）、不正なquery（400）、不正な本文（400）は、7通りのどれでも健全なホストと同じ答えで、Detectorは呼ばれない |
| 不要: 同時の要求 | 3つのDetectorが答えないホストで、Ticketの読取りが締切を待つ間に、ProjectのGETを5回続けて行える。Projectが先に終わり、Ticketは締切の後に503 |

**分かったこと（任意経路の`hang`）:**

- 任意Detectorが「答えて失敗する」なら、任意経路は続く（上の6通り）。
- 「答えない」なら、要求の締切（全体5秒）まで待ち、その後は配送しない（503）。scannerは締切で任意Detectorをskipするが、そのときには要求のsignalも締切を過ぎているので、enforcementは結果を使わない（`DEADLINE_EXCEEDED`）。
- 安全側（未検査の出力は出ない）だが、ADR-008の「任意Detectorの失敗時に処理を続けてよい」は、答えない任意Detectorには成り立たない。成り立たせるには、Detectorごとの締切（2秒）が要る。D2-03b §4で、これはI/Oを待つ外部Detectorのadapterが持つと決めた（D3）。定型Detectorは同じthreadの計算で、答えないことはない（最悪約20 ms、D2-03b §3）。
- D3でadapterを作るとき、「任意Detectorのadapterは、要求の締切より短い自分の締切を持つ」を契約に入れる（§7 #1）。

### 欠陥注入（`scripts/faults/D2-03c.mjs`、8件）

試験の段は`dlp-stop.test.mjs`だけにした（scannerの単体試験を含めない）。

```
node scripts/fault-injection.mjs D2-03c --allow-dirty --json <file>
```

| # | 欠陥 | 対象 | 結果 |
|---|---|---|---|
| 1 | 必須Detectorの失敗を任意に格下げする（skipして続ける） | `packages/dlp/src/scan.ts` | 検出（3件fail） |
| 2 | `unsupported`を検出ゼロとして扱う | 同上 | 検出（2件fail） |
| 3 | 同期に投げたDetectorを検出ゼロとして扱う | 同上 | 検出（2件fail） |
| 4 | rejectしたDetectorを検出ゼロとして扱う | 同上 | 検出（2件fail） |
| 5 | 形の違う答え（`findings`が配列でない）を検出ゼロとして扱う | 同上 | 検出（2件fail） |
| 6 | 任意Detectorの失敗もblockにする | 同上 | 検出（1件fail） |
| 7 | 任意Detectorのskipを証跡に残さない | 同上 | 検出（1件fail） |
| 8 | DLPのない型（Project）の読取りに、最初の型（Ticket）のDLPを使う | `examples/reference-host/src/host.mjs` | 検出（2件fail） |

baselineはpass。8件中8件を検出し、等価な変異は0だった。実行後、ソースは元に戻った。

## 4. D2のGate（L01〜L05、経路ごと）

判定は、このリポジトリの試験と記録の範囲である。`docs/plan/v0.1/planning/acceptance-matrix.csv`は凍結しているので、`NOT_RUN`のまま変えない。この節が判定の記録になる。

| ID | 受入 | 必須 | 任意 | 不要 | 根拠 |
|---|---|---|---|---|---|
| L01 | 正常ゼロと検査失敗を区別する。必須の失敗はblock | 満たす。7通りの停止のどれも、読取り・一覧・入力・応答でblock（503）。検出ゼロ（`allow`）とは証跡（`DETECTOR_FAILED`・`DEADLINE_EXCEEDED`）と指標で区別できる | 満たす。任意の失敗は`skipped`と`dlp_result`に残り、検出ゼロと区別できる。必須の失敗は同じprofileでもblock | 該当しない（Detectorを呼ばない）。停止の影響がないことを確かめた | D2-01、D2-01b、D2-02c、D2-03a（評価の`ok`検査）、この記録 |
| L02 | 検出・effectの競合でblockを優先する。未検査の出力を出さない | 満たす。block優先と未検査出力なしを、scanner・enforcement・参照ホストで確かめた | 条件付きで満たす。任意Detectorの範囲だけは未検査で配送される。ADR-008が明示したprofileに限って許し、そのことが証跡と指標に残る。答えない任意Detectorでは何も配送しない | 該当しない（DLPなしの型・DLPの前の拒否） | D2-01、D2-01b、D2-02c、この記録 |
| L03 | 位置offset・重複・Unicode。誤った範囲はblock、正当な範囲だけ置換 | 満たす（経路によらないscannerと定型Detectorの性質）。参照ホストのroute（GET・一覧・PATCH・受領証）でも確かめた | 同じ（任意Detectorの答えも同じ検査を通る） | 該当しない | D2-01、D2-02a、D2-02b、D2-02c |
| L04 | 時間・件数・bytesの上限、listenerの解放 | 満たす。予算を`bench:dlp`でCIに固定（1/16/64 KiB、一覧、走査の最も多いページ、病的な本文、memory）。答えないDetectorは締切で返り、listenerは残らない | 満たす。ただし答えない任意Detectorは、Detectorごとの締切がないので要求の締切まで待つ（§3、D3へ） | 満たす。答えないDetectorを待つTicketの要求があっても、Projectのrouteは止まらない | D2-03b、この記録 |
| L05 | 診断・検出の評価。原文なし、分類別のprecision/recall、残余の明示 | 満たす。合成コーパス121件、固定パターンの漏れ0、分類別のprecision/recallと見落としの列挙をGate（`eval:dlp`）にした。証跡・指標に原文はない | 同じ。任意経路で検査されずに出た値も、証跡・指標には出ない | 該当しない | D2-02c、D2-03a、この記録 |

**Gateの結論:** D2の受入（L01〜L05）は、上の条件と残余（§8）のもとで満たす。条件は2つ。

1. 任意経路の「処理を続けてよい」は、答える停止にだけ成り立つ。答えない任意Detectorには、D3のadapterの締切が要る。
2. 未知の情報の検出率は100%ではない（08 §3）。D2-03aの見落とし（variant 27件、Secretlintの日本語の文字のすぐ後のtoken）は、残余として明示した。

## 5. ADR-008・049〜053の採否の材料

statusは変えていない（採否はPO）。この節は、各ADRの証拠と、採るときに残る点をまとめたものである。

2026-12-17のPO決定（DOC-06）: ADR-008は条件付きでaccepted（Detectorごとの締切をD3でadapterの契約にする）。ADR-049・050・051・053はaccepted（提案どおり）。ADR-052は、日本語の文字のすぐ後のtokenの見落としを直してから採る（proposedのまま）。

| ADR | 決めていること | 証拠 | 採るときに残る点 |
|---|---|---|---|
| 008 | 外部Detectorは非同期portと明示budget。必須の失敗はblock、任意の格下げなし。不要の操作は停止の影響を受けない | D2-01、D2-03b、この記録（3経路の停止） | 答えない任意Detectorは要求の締切で503になる。Detectorごとの締切はD3のadapterの契約にする（D2-03b §4、この記録§3） |
| 049 | Detector portと結果の統合（`@accesskit/dlp`）。必須の状態、effectの優先、締切はホストのsignal | D2-01、D2-03b、この記録（7通りの停止の扱い、欠陥1〜7） | なし（この範囲で） |
| 050 | EnforcementへのDLPの組込み（入力・出力、draftとseal、書込み可能fieldのredact） | D2-01b、D2-02c、D2-03b（行ごとのbudget）、この記録（入力の必須、出力の任意） | 一覧のページ全体でDLPの予算を共有するかは決めていない。走査の最も多いページで約0.12秒（D2-03b §3） |
| 051 | 定型Detector（メール・国内電話）と、正規化・offsetの規則 | D2-02a、D2-03a（fixed群のrecall 1） | variantの見落としと電話の誤検出（D2-03a §4、§7 #4）。08 §3のとおり、未知情報の検出率100%を約束しない |
| 052 | Secretlintのadapter（選択rules、文中の無効化の排除、Node専用の別パッケージ） | D2-02b、D2-03a（fixed群のrecall 1） | **日本語の文字のすぐ後のtokenの見落とし**（D2-03a §4）。adapterで直すなら、Detectorの版とprofileの版の固定が変わる（ADR-052の変更、別delta）。直すかどうかはPO判断 |
| 053 | 参照ホストへのDLPの組込み（Ticketのprofile、応答の対応、指標portの共有） | D2-02c、この記録（型ごとのDLP、503の対応、DLPのない型への影響なし） | なし（この範囲で） |

## 6. 検証コマンドと結果

| コマンド | 結果 |
|---|---|
| `node --test examples/reference-host/test/dlp-stop.test.mjs` | 7件中7件pass |
| `pnpm test` | 561件中561件pass、boundaries ok |
| `node scripts/fault-injection.mjs D2-03c --allow-dirty --json <file>` | 8/8検出、baseline pass |
| `pnpm run eval:dlp` | exit 0（D2-03aのGate、変化なし） |
| `pnpm audit` | 既知の脆弱性なし |
| MANIFEST（`docs/plan/v0.1/MANIFEST.sha256`） | 29件OK |

依存差分: なし。

## 7. 引継ぎ

| # | 内容 | 先 |
|---|---|---|
| 1 | 外部Detectorのadapterの締切（Detectorごと2秒、要求の締切より短い）を契約に書く。任意Detectorのadapterが答えないとき、任意経路が続くことを、この記録の`hang`と同じ形の試験で確かめる | D3 |
| 2 | 日本語の文字のすぐ後のtokenの見落とし（D2-03a §7 #3）。2026-12-17のPO決定で、直してからADR-052を採る | ADR-052の変更（別delta） |
| 3 | ADR-008・049〜053の採否（§5） | 2026-12-17にPOが決定（§5の注） |
| 4 | 一覧のページ全体でDLPの予算を共有するか（D2-03b §8） | 必要になれば別delta |

## 8. 安全上の残余リスク

- **任意経路と答えないDetector:** Detectorごとの締切を持たない任意Detectorが答えないと、要求は締切（5秒）まで待って503になる。未検査の値は出ないが、任意経路の可用性は失われ、要求ごとに締切まで資源を使う。D3のadapterが締切を持つまでは、答えないことのない定型Detectorだけを使う。
- **任意経路で出る未検査の値:** 任意にしたDetectorが止まると、その分類（試験では電話番号）は検査されずに配送される。ADR-008が明示したprofileに限って許し、証跡（`skipped`）と指標（`dlp_result`）で分かる。参照ホストの`config/`のprofileは、すべて必須のままである。
- **停止の注入は合成のDetectorで:** 7通りの停止は、portを差し替えて作った。実際の外部Detector（D3）の止まり方（接続の切断、部分的な答え、遅い答え）は、adapterを作るときに試す。
- **検出率:** 未知の情報の検出率は100%ではない（D2-03a）。Gateは固定パターンの漏れ0と、見落としの明示までである。

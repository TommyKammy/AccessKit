# E1-04 | 統合Gate（D1/E1）

- 実施日: 2026-12-04 JST
- ブランチ: `e1/04-integration-gate`（main `7e4e00e`の上）
- 受入: E01〜E05（backlog）。08 §4のD1/E1 Gate（D/E系、E05を含む。出力閉鎖・エラー時非配送。未許可field漏えい0、未検査データ配送0）
- 範囲（backlog）: 配布、negative test、性能
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0、TypeScript 6.0.3、fast-check 4.10.3、esbuild 0.28.2

## 1. 変更範囲

| 対象 | 内容 |
|---|---|
| `examples/reference-host/test/gate.test.mjs`（新規） | D1/E1 Gateの負の試験。実loopback HTTPと実SQLiteの参照ホストに、全主体×全行×3 profile×9つの障害（1,944件）を送る。libraryの期待値（確定bytesとの一致）と、手で書いたpolicyのモデル（field・値）の両方と照合する。もう1件で、loadの途中でclientが切断したときに何も届かず、次のリクエストに答えることを確かめる |
| `scripts/bench.mjs`（新規）、`pnpm run bench` | 性能・memoryのGate。独立3 run（別process）、warm-up 1000回の後に1000回を測り、08 §2の予算をrunごとのp95で判定する。`--raw`でraw samplesを保存する |
| `.github/workflows/ci.yml` | PRごとに`pnpm run bench`を実行する（ubuntu-24.04・macos-15） |
| `docs/measurements/E1-04-bench-raw.json`（新規） | 下の§4の3 runのraw samples（ms、7 scenario×1000×3） |
| `docs/measurements/E1-04-sbom.cdx.json`（新規） | 製品workspaceのSBOM（CycloneDX 1.7、19 components） |
| ADR | ADR-031（proposed）を追加し、一覧とREADMEを更新した |

製品package（`packages/`）のコードと公開APIは変えていない。

## 2. Gateの判定

| 受入 | 判定 | 主な証拠 |
|---|---|---|
| D01 許可field投影 | 満たす | D1-01の単体・性質試験。統合: 手書きのモデルと照合して、1,944件で漏えい0（§3） |
| D02 未知field・配列・型・Unicode | 満たす | D1-01・D1-02の単体・性質試験。統合: 型の違う行（`title`が数値）は、どの主体・profileでも配送しない（216件すべて404） |
| D03 参照共有・serializer・検査後変更 | 満たす | D1-02の単体・性質試験（確定bytesと防御コピー）。統合: 200の本文が確定bytesとbyte単位で一致し、何も足されない |
| D04 write DTO | 満たす | D1-03の単体・性質試験（Ajvとの照合）。E1-01のwriteの合成、実tarball consumer。統合の負の試験は、参照ホストにwriteのrouteがないため対象外（I1） |
| E01 検査と配送の同一性 | 満たす | E1-01の単体・性質試験。統合: 未検査データ配送0（200はすべて確定bytesと一致）。拒否の本文は`code`と`correlationId`だけ |
| E02 失効と古い非同期結果 | 満たす | E1-02の単体・モデル試験。統合: 1回だけ変わる行は新しい行で答え（再試行）、毎回変わる行と最終チェックの失敗は、どの行も配送しない |
| E03 証跡と例外 | 満たす | E1-03の単体・性質試験。統合: 1,944件のログに、行の値・主体・tenantのIDがない。evidenceの`outcome`は応答と一致する |
| E04 cancel/abortとtimeout | 満たす | E1-02の単体・モデル試験。統合: 期限切れは503で遅れた行を使わない。clientの切断は`ABORTED`になり、次のリクエストに答える |
| E05 運用指標 | 満たす | E1-03の単体・性質試験。統合: 例外を投げる指標portでも、応答は障害なしと同じ |
| 性能（08 §2） | 満たす | 独立3 runすべてで予算内（§4） |
| memory（08 §2） | 満たす | ADR-031の判定を3 runすべてで満たす（§5） |
| 配布（Q03） | 満たす | 実tarball consumer、bundle予算、license、audit（§6） |

未許可field漏えい0、未検査データ配送0（§3）。

**実行したコマンド:**

| コマンド | 結果 |
|---|---|
| `pnpm test`（typecheck、check:generated、check:boundariesを含む） | 246 tests / pass 246 / fail 0（E1-03の244件に、gate testの2件を加えた） |
| `node --test examples/reference-host/test/gate.test.mjs`（5回続けて） | 5回とも2件pass |
| `pnpm run bench --raw docs/measurements/E1-04-bench-raw.json` | bench: ok（3 run、failures 0） |
| `pnpm run package:check` | ok |
| `pnpm audit` | No known vulnerabilities found |
| `pnpm sbom --sbom-format cyclonedx` | 19 components |

## 3. 統合の負の試験（`gate.test.mjs`）

**主体（9）:**

- employee 2人
- agent
- admin（未登録のroleを持つ）
- auditor
- serviceのl1-responder
- membershipが無効の主体
- 無効の主体
- 別tenant（policyなし）のadmin

**行:**

- org-aの6行: restricted、ownerなし、`priority`が安全な整数を超える行、別のownerの閉じた行を含む。
- org-bの2行。
- 要求するIDは7つ（存在しないIDを含む）。

**profile（3）:** plain、mask（`internalNote`を固定文字列に置き換える）、block（`internalNote`があれば応答を出さない）。

**障害（9）:**

| 障害 | 内容 | 期待 |
|---|---|---|
| なし | — | 手書きのモデルの答え |
| 指標portの例外 | portがすべての件数で例外を投げる | 障害なしと同じ（E05） |
| loadの例外 | 最初のlookupが例外を投げる | 500（E01） |
| 最終チェックの例外 | 2回目のlookupが例外を投げる | 200になるはずだったものも404 |
| 型の違う行 | `title`が数値 | すべて404（D02） |
| 1回だけ変わる行 | 2回目以降のlookupでversionとtitleが変わる | 新しい行で答える（E02） |
| 毎回変わる行 | lookupのたびにversionが変わる | 1回の再試行の後も404（E02） |
| 期限切れ | loadが60 ms、期限15 ms | 503（E04） |
| policyなし | 有効なpolicyがない | すべて404 |

**照合（応答ごと）:**

- **状態:** libraryの期待値（同じ行に対する`authorize`と`protectRead`）と一致し、手書きのモデルとも一致する。
- **200の本文:**
  - libraryの確定bytesと、byte単位で一致する（未検査データ配送）。
  - JSONにすると、手書きのモデルのfieldと値に一致する（未許可field漏えい）。
- **200以外の本文:** 鍵は`code`と`correlationId`だけで、行の値を含まない。
- **ログ:**
  - 行の値、主体・tenantのID、要求したIDを含まない。
  - evidenceの`outcome`が`deliver`なのは200のときだけである。
  - blockのprofileが許可fieldを止めたときは、evidenceが`BLOCKED_FIELD`である（ほかのerrorとして記録しない）。

手書きのモデル（`model`）は、例のpolicy（mandatory deny 1つ、read grant 4つ）とprofileを、`@accesskit/core`・`@accesskit/protector-json`を使わずに書いたものである。そのため、libraryの誤りも漏えいとして見える（§7）。

**結果:**

| 件数 | 値 |
|---|---:|
| リクエスト | 1,944 |
| 配送（200） | 102 |
| 拒否 | 1,842 |
| 未許可field漏えい | **0** |
| 未検査データ配送 | **0** |

| 障害 | 200 | 404 | 500 | 503 |
|---|---:|---:|---:|---:|
| なし | 34 | 182 | | |
| 指標portの例外 | 34 | 182 | | |
| loadの例外 | | 24 | 192 | |
| 最終チェックの例外 | | 216 | | |
| 型の違う行 | | 216 | | |
| 1回だけ変わる行 | 34 | 182 | | |
| 毎回変わる行 | | 216 | | |
| 期限切れ | | 24 | | 192 |
| policyなし | | 216 | | |

- **404の内訳:** 「loadの例外」「期限切れ」の404（24件）は、policyのないtenant（org-b）の主体である。loadの前に404になる。

## 4. 性能（`pnpm run bench`）

**条件:**

- 独立3 run（別process、順に実行）。
- 各scenarioで、warm-up 1000回の後、1000回を測った。
- 時間は`process.hrtime.bigint()`で測った。callbackはasyncである。
- raw samplesは`E1-04-bench-raw.json`にある。
- 開発機の値なので、本番環境へ一般化しない（08 §2）。CIでは予算だけを判定する。

**scenario:**

| scenario | 内容 | 予算 |
|---|---|---|
| `authorize.hot` | 典型の32 rules（mandatory deny 4、grant 28）×各4条件、全ruleが候補。CASL。入力検証を含む | p95 ≤ 1 ms |
| `authorize.hot.halfDynamic` | 同じ。grantの半数が`eqPrincipalId` | p95 ≤ 1 ms |
| `projectRead.10KiB` | 10,247 bytesの登録済みDTO（日本語を含む） | p95 ≤ 2 ms |
| `protectRead.10KiB` | 投影、mask・remove、確定bytes | — |
| `enforceRead.10KiB` | requestのcontrollerと期限、非同期のloadと最終チェック、指標port、evidenceのJSON化（ログの1行）。確定bytesは7,204 bytes | — |
| `enforceWrite.respond` | 検証、commit、commit後の判定・最終チェック・保護による応答 | — |
| `enforceRead.max` | 1,048,265 bytesの確定bytes（出力の上限は1 MiB） | — |

**結果（ms）:**

| scenario | run | p50 | p95 | p99 | max |
|---|---:|---:|---:|---:|---:|
| `authorize.hot` | 1 | 0.0268 | 0.0384 | 0.0780 | 0.5050 |
| | 2 | 0.0270 | 0.0382 | 0.0850 | 0.1283 |
| | 3 | 0.0273 | 0.0376 | 0.0795 | 0.2411 |
| `authorize.hot.halfDynamic` | 1 | 0.0480 | 0.0597 | 0.1130 | 0.1793 |
| | 2 | 0.0486 | 0.0597 | 0.1055 | 0.1497 |
| | 3 | 0.0488 | 0.0544 | 0.1107 | 0.1664 |
| `projectRead.10KiB` | 1 | 0.0151 | 0.0195 | 0.0199 | 0.1109 |
| | 2 | 0.0180 | 0.0197 | 0.0199 | 0.0748 |
| | 3 | 0.0157 | 0.0177 | 0.0195 | 0.1011 |
| `protectRead.10KiB` | 1 | 0.0442 | 0.0546 | 0.0617 | 0.1207 |
| | 2 | 0.0446 | 0.0548 | 0.0621 | 0.1400 |
| | 3 | 0.0450 | 0.0506 | 0.0608 | 0.1195 |
| `enforceRead.10KiB` | 1 | 0.0589 | 0.0725 | 0.1201 | 0.2367 |
| | 2 | 0.0592 | 0.0734 | 0.1249 | 0.1849 |
| | 3 | 0.0590 | 0.0669 | 0.1197 | 0.1596 |
| `enforceWrite.respond` | 1 | 0.0740 | 0.0912 | 0.1484 | 0.1722 |
| | 2 | 0.0739 | 0.0842 | 0.1553 | 0.2742 |
| | 3 | 0.0743 | 0.0862 | 0.1546 | 0.2330 |
| `enforceRead.max` | 1 | 5.3273 | 5.8987 | 6.2130 | 6.5618 |
| | 2 | 5.3374 | 5.9694 | 6.1686 | 6.3792 |
| | 3 | 5.3302 | 5.9791 | 6.1918 | 6.4466 |

- **予算に対する余裕:** hot authorizeのp95は予算の約4〜6%、投影のp95は約1%である。
- **範囲:** ホストのDB・ネットワークの時間、指標の送信先は含まない。

## 5. memory

ADR-031の判定。gcを2回行った後の値で、単位はbytes。

| run | AuthZ: 1回目の1000回（baselineから） | AuthZ: 2回目の1000回 | JSON protection: 1回目の1000回 | JSON protection: 2回目の1000回 |
|---:|---:|---:|---:|---:|
| 1 | −69,960 | +36,672 | −296 | +38,376 |
| 2 | −70,344 | +37,056 | −296 | +38,408 |
| 3 | −70,344 | +37,056 | +21,864 | +38,440 |

2回目の1000回での増加は、どれも閾値（1 MiB）の4%未満である。1回あたりにすると40 bytes未満で、gcとJITのばらつきの範囲と見ている。

**並列: 1 MiBの`enforceRead`を64件同時に動かすbatchを、2回行った。**

| run | baselineのheap | ピークのheap（増加） | ピークのarrayBuffers（増加） | ピークのRSS（増加） | 2回のbatchとcleanupの後のheap | 同、arrayBuffers |
|---:|---:|---:|---:|---:|---:|---:|
| 1 | 7,377,776 | +9,352,200 | +67,088,960 | +31,621,144 | +11,640 | 0 |
| 2 | 7,376,152 | +9,379,320 | +67,088,960 | +35,291,160 | +11,640 | 0 |
| 3 | 7,397,072 | +9,401,000 | +67,088,960 | +38,453,272 | +11,520 | 0 |

- **ピーク:** arrayBuffersの増加は、64件の確定bytes（64×1,048,265 bytes）と同じである。応答1件あたりの確定bytesは1つで、複製はない。
- **cleanupの後:** 応答のbufferは残らない。

**計測で分かったこと:**

- **`AbortSignal.timeout`:** 1回目の版のbenchは、リクエストごとに`AbortSignal.timeout(5000)`を作っていた。そのため、2回目の1000回でheapが約650 KB増えた。発火していないtimerとsignalが、期限まで残るためである（libraryではなく、計測側）。
  - benchは、ホストの形（requestのcontrollerと、終わったら解除するtimer）に変えた。
  - 参照ホストは今も`AbortSignal.timeout(deadlineMs)`を使う。リクエストが多いと、期限（既定5秒）までの分のtimerがheapに残る（§9）。
- **計測側のframe:** 計測側のframeが最後の応答を保持していると、1件分（約1 MiB）がcleanupの後にも残る。batchを別の関数に分けて確かめた。単発の`enforceRead`を50回ずつ5回繰り返しても、arrayBuffersは増えなかった。

## 6. 配布（Q03）

`pnpm run package:check`: **ok**（E1-03から変化なし。製品packageのコードを変えていないため）。

| package | files | bytes |
|---|---:|---:|
| `@accesskit/core` | 22 | 29,389 |
| `@accesskit/provider-casl` | 6 | 3,834 |
| `@accesskit/protector-json` | 20 | 10,663 |
| `@accesskit/enforcement` | 16 | 13,813 |

| bundle（gzip） | bytes | 予算 |
|---|---:|---|
| core-authz（pure core） | 10,004 | 20 KiB |
| authz-profile | 16,901 | 60 KiB |
| json-protection-profile | 22,784 | 100 KiB |

**その他:**

- **consumer:** authorization-cases 32件、投影・封印・合成・cancel 各7件、write 1件。型検査はok。
- **第三者のlicense:** `@casl/ability` 7.1.3（MIT）、`@ucast/*`（Apache-2.0、NOTICEあり）。E1-03から変化はない。
- **audit:** `pnpm audit`は、No known vulnerabilities foundだった。
- **SBOM:** `pnpm sbom --sbom-format cyclonedx`で`E1-04-sbom.cdx.json`を作った（19 components）。
  - A1-06のSBOM（17 components）との差は、`@accesskit/protector-json`と`@accesskit/enforcement`だけで、第三者のcomponentは同じである。
  - ローカルのpathや利用者の情報を含まないことを確かめた。

## 7. Gateが欠陥を検出すること

16通りの欠陥を、1つずつ入れて確かめた。

- **gate test（13通り）:** core・protector-json・enforcement・参照ホストに欠陥を入れ、`gate.test.mjs`だけを実行した。
- **bench（3通り）:** `pnpm run bench`を1 runで実行した。

**結果: 16通りすべてで失敗した。**

| 区分 | 欠陥 | 検出した検査 |
|---|---|---|
| core | mandatory deny（restricted）を無視する | 手書きのモデル（restrictedの行が配送される） |
| core | membershipの無効を無視する | 手書きのモデル |
| protector-json | 許可fieldでなく、actionの全fieldを投影する | 手書きのモデル（employeeに`internalNote`） |
| protector-json | maskを適用しない | 手書きのモデル |
| protector-json | blockを適用しない | evidenceの`BLOCKED_FIELD`（下の注） |
| enforcement | 最終チェックの`'stale'`を受け入れる | 状態（1回だけ変わる行で、古い行を配送） |
| enforcement | 最終チェックの例外を受け入れる | 状態 |
| 参照ホスト | 最終チェックで行のversionを比べない | 状態 |
| 参照ホスト | errorの本文に段階を入れる | 拒否の本文の鍵 |
| 参照ホスト | 期限切れを404で答える | 状態（503） |
| 参照ホスト | resourceのIDをログに出す | ログ（下の注） |
| 参照ホスト | `restricted`を常にfalseに変換する | 手書きのモデル |
| 参照ホスト | `internalNote`を`title`の列から読む | 手書きのモデル |
| bench | `protectRead`が確定bytesをすべてmoduleに保持する | memory（2回のbatchの後に128 MiBが残る） |
| bench | `authorize`を1〜2 ms遅くする | 性能（`authorize.hot`のp95が2.03 ms） |
| bench | 投影を3 ms遅くする | 性能（`projectRead.10KiB`のp95が3.02 ms） |

**libraryと共有する欠陥:** core・protector-json・snapshotの欠陥（7通り）は、hostの応答とlibraryの期待値に同じように現れる。そのため、libraryの期待値だけでは検出できない。手書きのモデルとの照合が検出した（ADR-031）。

**最初の実行で残った2通り（試験を強めた）:**

- **blockを適用しない:** 出力schemaの検査（`OUTPUT_INVALID`）でも応答が止まる。そのため、HTTPの応答は変わらない。evidenceの`stage`・`reasonCode`・`protection.reasonCode`が`BLOCKED_FIELD`であることを、試験に加えた。
- **resourceのIDをログに出す:** ログの検査は、行の値と、主体・tenantのIDだけを見ていた。要求したIDも見るようにした。

試験を強めた後、gate testの13通りをもう一度実行し、すべてで失敗することを確かめた。

## 8. 後続Issueへの引継ぎ

| # | 事項 | 反映先 |
|---|---|---|
| 1 | 参照ホストのwriteのroute。統合の負の試験に、writeのDTO（D04）と`commit_unknown`を加える | I1 |
| 2 | 参照ホストの期限を、`AbortSignal.timeout`から、終わったら解除するtimerに変える（§5） | I1（参照SQLite host） |
| 3 | DB一覧（10万rows、p95 100 ms）、epoch粒度（I10）の計測 | I1 |
| 4 | DLPの性能（1/16/64 KiB、Detector別）。benchにscenarioを加える | D2 |
| 5 | policy compile（256 rules）のcold time・heapをbenchに加える（G0・A1で測ったが、Gateのscriptにはない） | 予算の見直しのとき |

GitHubのIssueは作成していない（外部サービスへの書込みは、POの指示があるときだけ行う）。

## 9. 依存差分

外部依存の追加はなく、lockfileの差分もない。

## 10. 安全上の残余リスク・未検証

- **手書きのモデルの範囲:** モデルは、例のpolicyと3つのprofileだけを写したものである。別のpolicyの組み合わせは、A1・D1の性質試験（参照評価器との差分）で扱っている。モデル自体の誤りは、libraryの期待値との不一致として見える。ただし、両方が同じように誤れば見えない。
- **CIの性能値:** CIの共有runnerでは、予算だけを判定し、値は記録しない。runnerの負荷で予算を超えると、変更と関係なくCIが失敗する。予算に対する余裕は20倍以上ある（§4）。
- **memoryの判定:** leakがないことの証明ではない。1回あたり1 KiB未満の保持、2,000回を超えて初めて現れる増加は見えない。RSSは判定していない。
- **参照ホストのtimer:** `AbortSignal.timeout(deadlineMs)`は、期限までtimerとsignalを残す。高い負荷では、その分のmemoryが要る（§8 #2）。
- **writeの統合試験:** 参照ホストにwriteのrouteがないので、writeは単体・性質試験と実tarball consumerだけである。
- **Linux・CIでのbench:** 記録した値はdarwin-arm64だけである。CIのubuntu-24.04・macos-15では、PRのCIで予算を判定する（このPRで初めて動く）。
- **ADR-031はproposed:** 採否はPOが決める。ADR-023〜030もproposedのままである。

# V2-23　試験の移植と再現手順

[保証照合表](../v2-22/guarantees.md)と[ADR-064](../../adr/ADR-064-first-release-policy.md)に基づく。[2026-12-21のV2-23検証結果](../../measurements/V2-23-migration.md)はV2-22の `45616f9` を起点に旧構成を一時退避した合成環境の記録。検証対象の2つのtreeとlockは同記録を参照。V2-23では既存パッケージ、公開API、ポリシー、依存とlockを変更していない。[V2-26の撤去後試験](../../measurements/V2-26-cleanup.md)とは時点が異なる。

## 1. 統合先での再現

ルートでNode 26.13.0、pnpm 12.23.0を使う。PG 17.12とPresidioは既存の専用ランナーで起動する。事前に固定イメージと依存のキャッシュを用意する。旧比較用の3ディレクトリは不要。

```bash
unset DATABASE_URL RUN_LIVE_PRESIDIO
export AK_SEED=20261203 AK_RUNS=2000
pnpm install --offline --ignore-scripts --frozen-lockfile
pnpm run test
pnpm run test:postgres
pnpm run test:presidio
pnpm run test:ticket
pnpm run package:check -- --ticket-postgres
```

`test:postgres` の最後に `test:gate` が独立した一時PGで走る。Gate単独でも実行できる。両方の件数を重複集計しない。`test:ticket` は生成物照合、SQLiteの詳細、PGの一覧・更新を実Presidioで順に検証する。旧CIの4入口は移設先の各スクリプトを呼んでいたため、V2-26で削除した。

| V2-22の行 | 独立した期待値と実行先 | 判定の範囲 |
|---|---|---|
| V01〜06・08〜11・14 | [既存の受入表と試験](../v2-22/guarantees.md)、[共通更新試験](../../../test/integration/write-cases.mjs)、[参照ホスト](../../../examples/reference-host/README.md) | 共通更新試験はSQLiteとPGで同じものを使う。既存の認可・失効・必須検査・監査・再送を継続。旧代理分は[保存表](../v2-13/deferred-mcp.md)に残す |
| V07 | [起動プローブ](../../../test/integration/test_readiness.py)、[実投影](../../../integration/presidio/startup.mjs)、[集計](../../../test/gate/startup.mjs) | 通常の検出とPERSON限定の範囲、置換漏れ、停止を検査。冷起動・両方2回・各単独の順に、10件の投影と20箇所の置換、一覧・詳細、実呼出しと決定監査を照合。欠落・重複・失敗は合格不可 |
| V12・16 | [Ticketの固定・生成・障害試験](../../../test/gate/ticket.pg.mjs) | [統合契約第4節](../v2-05/ticket-contract.md)の19件を本人HTTPで照合。継続ページは1ケース内で検証する。本人の詳細、一覧、更新、受領証2形式に対し期限切れを注入。読取は決定監査、更新は成功outbox、照会は受領証の保存先を停止し、復旧後の照会・再送で二重確定がないことを確認 |
| V13 | [実列の登録前後](../../../test/gate/stored-column.pg.mjs)と[分類変更](../../../examples/reference-host/test/project-cases.mjs) | Ticketの3項目上限を守り、追加列はProjectで試す。合成の前版では請求コードを未登録、後版ではRESTRICTEDとする。SQL・権限・列値は共通で、版と分類から投影・書込・監査項目を導出。通常の取得で列が返ったことを詳細・一覧・拒否更新・許可更新ごとに確認。両版で非開示・更新不可、後版のみ除外・項目拒否を記録。既存のINTERNALからの機密化試験も維持 |
| V15 | [旧入力と期待値](../../../test/gate/reference.mjs)、[比較試験](../../../test/gate/reference.test.mjs)、[観測の集計](../../../test/gate/observation.mjs) | 旧許否・全ページの項目と順序・配列末端・マスク・cursor・記録欠損を旧ホストなしで照合する。移植元の実比較では同じ入力を読む。複数インスタンスの集計は[既存試験](../../../packages/plan-kysely/test/observation.test.mjs)で確認 |
| V17 | [計測の再集計](../../../scripts/check-measurements.mjs)、[境界試験](../../../test/gate/measurement.test.mjs)、[旧版の復元](replay.sh) | 候補・lockの違い、欠損、並び、失敗と欠測の併存、丸め前の境界を確認。旧Week 6と統合版の性能証拠を分離する |

生成試験は固定・障害試験と別に、合成署名の資格と実HTTPを使って最低2,000件を順に実行する。正常・期限切れ、担当内外、制限行、別テナント、不在、フィルター、禁止項目混在、版競合、外部検査停止を組み合わせる。期待値は手書きの初期状態と許可した更新だけで進める。成功・拒否・障害、検査した文字列の順、DBの版・受領証・監査を照合する。生成では検査器の応答を制御し、実Presidioの結果は別集計とする。再現には同じseed、回数と失敗位置までの操作列が必要。件数だけの一致や、許可すべき結果が全て拒否される状態を合格にしない。

## 2. 計測と判定の復元

### 旧Option D

Node 22.12.0、pnpm 12.23.0、固定コミットが読めるGit履歴と旧依存キャッシュがあれば、ルートで `bash docs/plan/v2-23/replay.sh` を実行できる。固定版の5単位、CASL基準、専用workflow、測定器、判定器、テストとlockを一時展開する。tree・blob・候補・両lockを確認し、型・境界と判定等の単体試験を実行して閉じる。正式負荷や実ホストには接続しない。

旧手順が必要な場合は[復元手順](../v2-13/deferred-mcp.md)に従う。復元先の `v2/docs/plan/d03-measurement-protocol.md` が旧正式測定の正本。`scripts/bench-d12.ts`、`scripts/bench-baseline.ts`、`scripts/week6-go-nogo.ts` は旧環境だけで使う。旧G3の未達・G5未観測・追加最適化保留を維持する。

### 初回候補のHTTP計測手順（REL-11以降の追記）

[REL-11の測定器と原票照合](../rel-11/README.md)・[測定と障害試験の記録](../../measurements/REL-11-measurements.md)を参照。

[ADR-064第4節](../../adr/ADR-064-first-release-policy.md)の上限と[実行環境表](../v2-12/runtime-matrix.md)に合わせた旧規約 `ADR-064-HTTP-1` と、[ADR-072](../../adr/ADR-072-preview-http-performance.md)採択後の初回版用 `ADR-072-HTTP-1`。実測前にREL-09〜11で基準CASL側と候補の同等性を実証し、以下の入力、DB初期状態、両実装、測定器と実行条件を同じ候補に固定する。異なる条件を使うなら測定前に版を分ける。性能基準の変更には別ADRとPO判断が必要。旧原票から新規約の判定を作らない。旧CASLのmanager免除、priorityやコメントの返却は現行Ticketとの同等条件を満たさない。

1. Linux x64、Node 26.13.0、pnpm 12.23.0、PG 17.12、固定した実Presidioを専用環境で使う。同時要求1、他の試験と並行しない。英語の合成データ、2テナント、担当・制限・版・所属・監査の同じ初期状態に各系列の前に戻す。先頭20件以上が開示可能で、ページ境界を確認できること。AはCASL基準、Dは統合版。認証・許可・投影・順序・継続・検査・監査と更新結果を一致させる。どちらも必須検査を有効とする。
2. 各案で一覧・詳細・PATCHの順。一覧は先頭20件、詳細は先頭行、PATCHは2行目に前回確定版と一意の操作IDを渡し英語のタイトルを交互更新。各操作で準備30回、測定300回。単発A→D（pair 0）と、A→D、D→A、A→D（pair 1〜3）を別に記録する。同じ単調時計で送信直前から全応答bytesの取得までを測り、検証は区間外。失敗を捨てて取り直さない。
3. その後、各組1〜3でTicket、Projectの順に、実検査を伴う一覧10件・詳細・PATCHを各準備3回、測定25回。Projectでは名称を交互更新。試験用の検出なしの文面を使い、全行のAnalyzer呼出し、応答、監査を確認。検出・停止・不正応答・取消の試験は別に実施する。
4. [入力例](../../../test/gate/measurement.test.mjs)の形で、候補のcommit・ルートlockのSHA-256、環境・同等性・完了・検査期限と全系列を記録。各系列の `ms` と実検査系列の `dlpMs` は準備を除く要求ごとのミリ秒。要求順を保ち、同じ添字で同じ要求を示す。`dlpMs` はその要求の最初の実検査開始から最後の実検査完了までの経過時間。`audits` と `analyzer` は準備を含む確定監査件数と実呼出し回数。原文・IDを記録しない。測定結果はリポジトリ外に保存する。
5. 変更のない候補のルートで[新規約の手順](../rel-14-adr-072/README.md)に従い `node scripts/check-measurements.mjs --adr-072 <結果JSON>` を実行。p95は昇順の `ceil(0.95 × n)` 番目。共通HTTP一覧20件は各組 +10 ms以内で +5 ms超の全組を開示し、詳細とPATCHは各組 +5 ms以内。旧規約はフラグを付けず12差すべて +5 ms以内。両規約とも必須検査の正常応答p95と検査期限は300 ms以内。`dlpMs` が対応する `ms` を超える記録は矛盾として扱う。詳細・PATCHは同じ添字の両方が正の有限値で区間が整合する場合に、単一検査の300 ms超過を判定する。他の要求の欠測や矛盾は不足として別に残し、確定した超過はNO-GOとする。欠測を詰めて比較しない。HTTPのp95は規定数の有効なHTTP標本がそろった場合だけ算出する。一覧の `dlpMs` は10回分にまたがるため、各検査の期限は個別の原票で確認する。既知の失敗はNO-GO（終了1）、不足だけならINCOMPLETE（2）、全項目成立で計測欄のみGO（0）。集計だけで同等性や実サービスの利用を証明できないため、別途原票を照合する。公開判定・実ホスト受入には使わない。

## 3. 削除条件

従来の更新試験の直接参照は解消した。V2-24でworkspace・依存と利用側lockを再審査し、V2-25で通常・夜間、実サービス、workerd、配布、性能、監査の実行条件を照合した。[V2-26](../../measurements/V2-26-cleanup.md)で復元と撤回を確認して旧入口・旧専用CIを整理した。M1〜7の再開、実ホストや期間の指定、公開は別判断とする。

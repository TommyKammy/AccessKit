# V2-17　固定検査と実Presidioの検証（2026-12-21 JST）

V2-16の `c0a4c48` を基点に、[検査契約とD3の配布判断](../plan/v2-17/dlp.md)を整理した。検証用の接続部と起動試験をルートへ移し、Ticketの3本の実サービス試験から旧workspaceのimportと起動処理を除いた。製品パッケージ、公開API、依存、lockfile、Ticketの開示・更新範囲は変更していない。

## 起動直後の5条件

[専用Compose](https://github.com/TommyKammy/AccessKit/blob/c47749a8d158b6e3beb0260a59066dbe35c6ff5a/integration/presidio/compose.yml)のイメージをdigestで固定し、[起動確認](https://github.com/TommyKammy/AccessKit/blob/c47749a8d158b6e3beb0260a59066dbe35c6ff5a/integration/presidio/readiness.py)でメール、電話、英語人名の範囲と置換を確認した。プロジェクトは毎回新規で、[起動試験](https://github.com/TommyKammy/AccessKit/blob/c47749a8d158b6e3beb0260a59066dbe35c6ff5a/integration/presidio/startup.mjs)は対象サービスだけが再起動したことをDockerの開始時刻で照合する。アプリからの予備要求、待機時間の追加、失敗した要求の再送は行わない。

各条件の最初に、合成Contact 10件の本文と配列要素、計20文字列を検査した。全件の順序、固定マスク、非開示項目の除外、各2件の検出を独立した期待値に照合した。次に実HTTPと一時PostgreSQL 17によるTicketの10件一覧と詳細を実行し、各1件の許可監査を照合した。回数はこの3処理の合計である。

| 条件 | Contactの10件を認可・検査・封印する時間（切上げ） | Analyzer | Anonymizer | Ticket一覧 / 詳細 |
|---|---:|---:|---:|---|
| 新規起動 | 136 ms | 31 | 20 | 200 / 200 |
| 両方の再起動1回目 | 115 ms | 31 | 20 | 200 / 200 |
| 両方の再起動2回目 | 107 ms | 31 | 20 | 200 / 200 |
| Analyzerだけ再起動 | 109 ms | 31 | 20 | 200 / 200 |
| Anonymizerだけ再起動 | 110 ms | 31 | 20 | 200 / 200 |

各条件1回の機能試験。Contactのページ共通期限と外部検査の期限は300ms。TicketのHTTP全体のp95、正式な性能比較、Week 6の再判定には使用しない。

**途中の問題と是正**　当初のファイルマウント方式では作業ツリー上で5条件が通ったが、旧workspaceを除いた一時コピーではDockerが起動確認用ファイルをディレクトリとして扱い、最初の起動で停止した。専用環境を破棄し、[fixture](https://github.com/TommyKammy/AccessKit/blob/c47749a8d158b6e3beb0260a59066dbe35c6ff5a/integration/presidio/fixture.mjs)がリポジトリ内の同じPythonコードを読み込み、シェルを経由せず引数として渡す方式に修正した。表は修正後の一時コピーで5条件を最初から実行した結果である。

## 検出と障害

- [実サービス試験](https://github.com/TommyKammy/AccessKit/blob/c47749a8d158b6e3beb0260a59066dbe35c6ff5a/integration/presidio/live.mjs)では英語の人名・メール・電話を各1件検出し、種別と原文上の範囲が一致した。各検査で同じ陰性例1件も確認した。これは限定した接続試験で、言語全体の精度評価には足りない。
- AnalyzerとAnonymizerで実HTTP 200を確認した直後に、各1件の不正な応答と各1件の応答停止を注入した。別に実コンテナの停止も各1件検証した。6件ともTicket詳細は503で、応答は公開コードと相関IDに限られた。固定検査の拒否1件、正常1件を含む決定監査8件が一致した。
- 外部検査が必須ならサービス停止で拒否した。明示的な任意profileでは省略を記録して固定メール検査を適用した。外部検査不要のprofileでは外部呼出し0件で同じ置換を確認した。[オフライン試験](https://github.com/TommyKammy/AccessKit/blob/c47749a8d158b6e3beb0260a59066dbe35c6ff5a/test/dlp/presidio.test.mjs)では、中断を無視する通信、本文読取りの停止、必須・任意の時間切れ、指標、UTF-16位置換算、不正な範囲や置換、HTTP・JSON・サイズ違反を確認した。
- [Ticket詳細](https://github.com/TommyKammy/AccessKit/blob/c47749a8d158b6e3beb0260a59066dbe35c6ff5a/integration/ticket/live.sh#L15-L29)で制限行・検出の拒否と停止時503、[一覧](https://github.com/TommyKammy/AccessKit/blob/c47749a8d158b6e3beb0260a59066dbe35c6ff5a/integration/ticket/live-list.sh#L21-L37)で2件目の拒否とカーソル発行なし、[PATCH](https://github.com/TommyKammy/AccessKit/blob/c47749a8d158b6e3beb0260a59066dbe35c6ff5a/integration/ticket/live-write.sh#L18-L38)で停止時の全取消、成功時の受領証・outbox各1件、再送時の受領証単独を確認した。

## 検出範囲の留保

`pnpm run eval:dlp` で[既存の固定検査器の評価](D2-03a-dlp-eval.md)を再実行した。英語74例、日本語49例の合成入力に対する参照出力profileの結果である。

| 群 | 入力数 | 対象値 | 原文が残った値 | 置換した入力 | 拒否した入力 |
|---|---:|---:|---:|---:|---:|
| 定型 | 63 | 72 | 0 | 37 | 26 |
| 表記変形 | 24 | 24 | 23 | 3 | 0 |
| 陰性 | 36 | 0 | 0 | 4 | 0 |

定型群の既存基準に合格した。変形群ではメール7、電話6、資格情報10の見逃しが残り、陰性群では4件が過剰に置換された。これは合成テキストの単体評価であり、Ticketの実配信件数ではない。

旧 `v2/` の別の言語別試験でも、合成人名の原文が日本語20例中20例、混在文20例中10例で残った。英語の合成人名20例では原文の残存0件だったが、余分な検出があった。日本語・混在文の提供保留を維持する。**D3の個別配布承認は未取得で、検証用アダプターを初回配布に含めない。**

## 再現と検証範囲

macOS arm64、Node 26.13.0、pnpm 12.23.0、PostgreSQL 17.12。`git archive` で `v2/` を除いたコピーに `pnpm install --offline --ignore-scripts --frozen-lockfile` を適用し、ルートの試験・配布物と実サービスを確認した。合成データ、ループバックと専用の一時DBのみ使用した。

| コマンド | 結果 |
|---|---|
| `AK_SEED=20261203 AK_RUNS=2000 pnpm run test` | 型、生成、依存境界と876件合格、省略0 |
| `AK_SEED=20261203 AK_RUNS=2000 pnpm run test:postgres` | 165件合格、省略0 |
| `pnpm run package:check` | 14 tarball、利用側の型・実行、26 bundle合格 |
| `pnpm run test:presidio` | 起動5条件、検出・陰性、障害注入、実停止、必須・任意・不要の確認に合格 |
| `integration/ticket/` の `build.sh`、`live.sh`、`live-list.sh`、`live-write.sh` | 生成物の照合と実サービス3経路に合格 |

作業ツリーでは `pnpm run bench` と `pnpm run bench:dlp` が既存予算に各3回合格した。凍結仕様29件のハッシュも一致した。旧 `v2/` はNode 22.12.0で型検査、単体123件合格（集計上の省略1件）、配布検査、専用PG 16と実Presidioによるlive 24件・gate 7件合格（省略0）。旧経路の合格数をルートに加算しない。

[ルートCI](https://github.com/TommyKammy/AccessKit/blob/c47749a8d158b6e3beb0260a59066dbe35c6ff5a/.github/workflows/ci.yml)に `test:presidio` を追加し、[参照比較](https://github.com/TommyKammy/AccessKit/blob/c47749a8d158b6e3beb0260a59066dbe35c6ff5a/.github/workflows/reference-comparison.yml#L46-L55)にTicketの実サービス3経路を維持した。GitHub Actionsでの実行、独立レビュー、実ホスト接続、公開は未実施。

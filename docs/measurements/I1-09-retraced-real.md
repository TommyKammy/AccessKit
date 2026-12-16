# I1-09 | Retracedとの実結合（I09）

- 実施日: 2026-12-06 JST
- ブランチ: `i1/09-retraced-real`（main `dbe06b8`の上）
- 受入: I09（Retraced実結合: 実配送と閲覧scopeの確認、mockと区別）。I1-07の引継ぎ#1・#2
- 関係: ADR-010、ADR-041、ADR-043、ADR-048（新規）、05 §3、07 §5、08 §4 I1、06 S22、INV-14、INV-15
- 環境: Node v26.13.0 / darwin-arm64、`node:sqlite`（同梱SQLite 3.54.1）、pnpm 12.23.0、TypeScript 6.0.3、Docker CLI 29.2.0、Docker Engine 28.4.0（linux/arm64）、Docker Compose 5.1.1

## 1. 変更範囲

| 対象 | 内容 |
|---|---|
| `examples/reference-host/retraced/compose.yaml`（新規） | Retraced v1.13.1の最小構成（postgres、nsqd、tick、migrate、api、processor）。イメージはdigest固定。§3 |
| `examples/reference-host/retraced/run.mjs`（新規） | 実行ごとの秘密の生成、`up --wait`、bootstrap、loopbackのportの確認、試験、`down -v` |
| `examples/reference-host/retraced/i09.integration.mjs`（新規、7件） | I09の結合試験（§4）。`pnpm test`の対象外（ファイル名が`*.test.mjs`ではない） |
| `packages/audit/src/retraced.ts` | targetのIDを`<tenant>/<type>/<id>`に修飾（`retracedTargetIdOf`を公開）。ADR-048 §1 |
| `packages/audit/test/retraced.test.mjs` | 修飾したIDの試験（1件追加）。対応付けの期待値。同じeventを2回送ったときのhash |
| `test/support/retraced-mock.mjs` | hashにmockのIDを含める。未知のpropertyについてのコメント。ADR-048 §6 |
| `examples/reference-host/test/audit.test.mjs` | targetの期待値。失われた結果の試験のhash |
| `test/consumer/app.mjs` | サブパス`./retraced`の公開名に`retracedTargetIdOf` |
| ルートの`package.json` | `test:retraced`（`tsc -b && node examples/reference-host/retraced/run.mjs`） |
| ADR | ADR-048（proposed）を追加。ADR-043・READMEを更新 |

参照ホストのHTTPの経路、outbox（`audit.mjs`・`db.mjs`）、core・provider-casl・protector-json・enforcementは変えていない。

## 2. イメージ

2026-12-06にDocker Hubから取得した（POの指示による）。digestはmulti-archのindex。

| イメージ | 版 | index digest | arm64のmanifest | 圧縮時 | 作成日 | 土台 | license |
|---|---|---|---|---|---|---|---|
| `retracedhq/retraced` | 1.13.1 | `sha256:4454b85971af62c5b5e44d8e31210d02fd3a509ecab720f08cc7aa5185cfcb4f` | `sha256:698830c23ab7bb0bcdb2960a870da5895ee82146b41b373de977a28ebb75c211` | 83.4 MiB | 2024-11-06 | Alpine 3.19.4、Node 20.17.0、rootで実行 | Apache-2.0 |
| `postgres` | 16.4 | `sha256:e62fbf9d3e2b49816a32c400ed2dba83e3b361e6833e624024309c35d334b412` | `sha256:f6a3e92973e341fb60ad892159e2089711f3ce3ba5a1ea99dff58d6aeb443241` | 144.6 MiB | 2024-09-26 | Debian 12 | PostgreSQL License（イメージの構成はMIT） |
| `nsqio/nsq` | v1.2.1 | `sha256:aa1ac075d45fc3dccaafbe180b8dea5421bfc17df7a9699693987ef35b5be4ad` | `sha256:6cb7e6d86d545394c23015137047d73c594772d6c47754d5d8193fadd755c7d5` | 21.4 MiB | 2021-08-16 | Alpine 3.14.1、Go 1.16.7 | MIT |

- **土台のEOL:** Node 20（2026-04-30）、Alpine 3.19（2025-11-01）、Alpine 3.14（2023-05）、Go 1.16（2022）は、いずれもEOLを過ぎている。
- **脆弱性:** scanは実行していない（scannerは外部サービスへの接続が要るため）。
- **Retraced image内のcron:** supercronicの同梱はamd64版だけ（`supercronic-linux-amd64`）なので、arm64では動かない（§3のtick）。

## 3. 構成

- **最小構成:** `PG_SEARCH=1`で、PostgreSQLで検索する。Elasticsearchは使わない。
  - 起動時、processorは`PG_SEARCH  set, using Postgres search`を出力する。
- **ネットワーク:**
  - postgres・nsqd・processor・tick・migrateは、`internal: true`のネットワークだけに置く（外へ出られない）。
  - APIは、portを出すためだけに2つ目のネットワークにも置く。portは`127.0.0.1::3000`（loopbackのアドレス、一時的な番号）。
  - `run.mjs`は、`docker compose port`の答えが`127.0.0.1:<port>`であることを確かめる。
- **外部通信を止める設定:** `DO_NOT_TRACK`・`RETRACED_NO_ANALYTICS`・`RETRACED_DISABLE_GEOSYNC`。
- **tick:** 単体のevent（`POST …/event`）は、まずbacklogの表に入る。上流のcrontabの`every_second`（毎秒、nsqdの`/pub`）がそれを`ingest_task`へ移す。
  - このcronはarm64で動かないので、nsqのイメージで`every_second`だけを毎秒発行するserviceを置いた。
  - tickなしでは、201を返したeventが検索に出なかった（2026-12-06、手動の構成で確認。backlogに1件残っていた）。
- **秘密:** `run.mjs`が実行ごとに`crypto.randomBytes`で作る。DBのpassword、HMAC（admin・viewer）、admin root token、publisherのkeyである。
  - 子processの環境にだけ置き、ファイルにも出力にも出さない。
  - `compose.yaml`は、これらがないと展開を拒否する（`${…:?}`）。
- **後始末:**
  - DBはtmpfsに置く。
  - 終了時は、成功・失敗にかかわらず`down --volumes --remove-orphans`を実行する（`--keep`を除く）。
  - 所有のlabelは`org.accesskit.owner=i1-09`、project名は`accesskit-retraced-i109`。2回の実行の後、このlabelのコンテナと、このproject名のネットワークは0だった。

## 4. 結果

`pnpm run test:retraced`を2回実行した（各回で新しいstack）。2回とも7件passした（2回目はexit 0を確認）。1回の所要時間は約30秒（起動・bootstrap・試験・削除を含む）。

| 試験 | 確かめたこと | 結果 |
|---|---|---|
| delivery | 参照ホストのticketの更新・policyの公開・有効化（実HTTP、実SQLite）が、outbox配送で各1回、送ったとおりに保存される | pass。対象は次のとおり。<br>- action、crud、group、actor、target、is_failure、component、全fieldsのキーと値<br>- receiptの`id`が保存されたeventのID（32 hex）<br>- description・source_ip・external_id・versionはnull<br>- 値（タイトル、internal note）・文書・tokenは含まれない<br>- `created`は秒に切り捨てて保存される |
| viewer scope | group（tenant）のviewer tokenは、そのgroupのeventだけを見る。targetに絞ったtokenは、そのtargetだけを見る | pass（下記） |
| targetのID | 素のIDでは型が取り違えられる。修飾したIDでは、各scopeの型が残る | pass（§5の1） |
| 同じ`fields.eventId`の2回 | Retracedは2件保存し、IDもhashも別になる。読む側は1件にまとめる | pass |
| 未知の結果1（受理から検索まで） | processorを止めると、201とreceiptを返したeventが3秒間見つからない。再開後は見つかり、receiptのIDと一致する | pass。再開から検索まで224〜235 ms |
| 未知の結果2（timeout） | APIを止めると送信がtimeoutし、`timeout`のretryになる。再開後の再送で配送済みになる。読む側の重複処理で1件になる | pass。再開の5秒後に、timeoutした送信の1件がすでに保存されていた（出力を確かめた4回とも: runnerの2回と、手動の構成の2回）。再送の後は2件 |
| 実際の答えの分類 | 違うkey・存在しないprojectは401で、`retry`/`unauthorized`になる。何も保存されない | pass |

viewer scopeの試験で確かめたことは次のとおり。

- **group（tenant）で絞る:** org-aのviewerには、org-aのeventだけが返る。次の検索語でも、返るのはorg-aのeventだけだった。
  - 空
  - `group.id:org-b`
  - org-bのeventId
  - org-bのtargetのID
- **targetで絞る:** `target_id = org-a/Ticket/t-1`のviewerには、その1件だけが返った。org-aの`t-2`と、org-bの`t-1`は返らなかった。
- **publisherのkey:** 全groupのeventを検索できる。
- **tokenの取り違え:**
  - viewerのsessionは、publisher APIでは401になる。
  - sessionなし・偽のsessionのviewer検索は500になる（拒否ではあるが401ではない）。
- **viewer descriptorの再利用:** 作成から5分間は2回目のsessionも作れた。未知のdescriptorは401。
- **viewerの検索自体の記録:** そのgroupに`audit.log.view`（crud `r`、actorはviewer）として記録される。

検索に出るまでの時間（配送から、publisherの検索で見つかるまで。200 ms間隔のpolling）は次のとおり。runnerの1回目は、この行の出力を残していない。

| | 1件目 | 2件目 | 3件目 |
|---|---|---|---|
| 手動の構成（§7と同じstack） | 870 ms | 234 ms | 229 ms |
| runnerの2回目 | 882 ms | 226 ms | 14 ms |

backlogの取込みが毎秒なので、1秒以内に出る。

## 5. 所見

1. **targetは環境で1つ。** Retracedの`target`表は`(environment_id, foreign_id)`が一意で、groupをまたいで共有される。
   - processorのupsertは、`type`を更新せず（最初の値が残る）、`name`・`fields`・`url`は後の値で上書きする。
   - 実測: org-aの`Ticket` `bare-X`の後にorg-bの`Project` `bare-X`を送ると、後者は`type: Ticket`で保存された。
   - 対応: ADR-048 §1で、adapterのtargetのIDを`<tenant>/<type>/<id>`にした。
   - 欠陥注入: 素のIDに戻すと、3件の試験が失敗する（§7）。
2. **冪等性のキーがない。** 単体のeventは、受理のたびに新しいIDになる。
   - hashはRetracedのIDを含めて計算されるので、同じbytesでも違うhashになる。
   - mock（I1-07）は同じhashを返していたので、合わせた（ADR-048 §6）。
3. **受理と検索の間に遅れがある。** 経路は「backlog → 毎秒のtick → `ingest_task` → processorの正規化 → `indexed_events`」。201はbacklogに書いた時点で返る。
4. **未知の結果は、送る前の検索では決められない。** 3と、timeoutした送信が後で保存されることによる（§4）。
   - 対応: I1-07 #2は「照合しない、同じeventIdで送り直す、読む側が`fields.eventId`の完全一致でまとめる」とした（ADR-048 §2）。
5. **検索の自由語は近い値も返す。** `PG_SEARCH`の自由語は`to_tsvector('english', doc)`との照合で、`fields`のキーで絞る構文はない。
   - 実測: `e-probe`で検索すると、`e-probe`と`e-probe-2`の2件が返った。
   - 試験の`storedEvents`は、`fields.eventId`の完全一致で絞り直す。
   - `external_id`は完全一致で検索できるが、一意ではない（ADR-048 Alternatives）。
6. **実際のサーバーの検証。**
   - 未知のpropertyは400（`"bogus" is not allowed`）。swaggerは`additionalProperties`だが、実際は拒否する。adapterは未知のpropertyを送らない。
   - `crud`が不正なら400。
   - 違うkey・存在しないprojectは401（adapterでは`unauthorized`のretry）。
7. **閲覧のtoken。**
   - viewer descriptor（publisher APIの`viewertoken`）は、5分間何度でもsessionを作れる。
   - sessionのtokenはHMACのvoucher（`Authorization`ヘッダーにそのまま置く）。
   - publisherのkeyは全groupを読める。
   - 対応: ADR-048 §3の扱いにした。
8. **公開イメージの状態。** §2のとおりで、本番相当には採らない（ADR-048 §5）。

## 6. mockとの違い

| 項目 | mock（I1-07） | 実際のRetraced v1.13.1 | 対応 |
|---|---|---|---|
| 201の本文 | `{ id, hash }`（32・64 hex） | 同じ | なし |
| hash | 受け取ったbytesのsha256 | Retracedが付けたIDを含むeventのhash（同じbytesでも違う） | mockを合わせた |
| 未知のproperty | 400 | 400 | mockのコメントを直した |
| `actor`の`id`・`name` | 必須（mockが厳しい） | 任意 | なし（mockの方が厳しい） |
| 保存 | 受け取った順に記録 | backlog → 正規化 → 検索。targetとactorは環境で共有、`created`は秒 | ADR-048 §1・§2 |
| 違うkey・project | 401 | 401 | なし |

## 7. 欠陥注入

手動で起動したstack（§3と同じ構成）に対して、`i09.integration.mjs`の7件を実行した。各mutantの後に元へ戻した。

| mutant | 失敗した試験 |
|---|---|
| 読む側の重複処理をしない（`dedupeByEventId`がそのまま返す） | 2件（同じeventIdの2回、未知の結果2） |
| viewerの検索をpublisherの検索にする | 1件（viewer scope） |
| adapterのtargetのIDを素のresource IDに戻す | 3件（delivery、viewer scope、targetのID） |

## 8. 検証コマンドと結果

| コマンド | 結果 |
|---|---|
| `pnpm run test:retraced`（1回目） | 7件中7件pass。stackは削除された |
| `pnpm run test:retraced`（2回目） | 7件中7件pass、exit 0。削除後、labelのコンテナ0、ネットワーク0 |
| `node --test packages/audit/test/ examples/reference-host/test/audit.test.mjs` | 38件中38件pass |
| `node --test examples/reference-host/test/` | 148件中148件pass |
| `pnpm test`（typecheck、check:generated、check:boundaries） | 408件中408件pass、fail 0 |
| `pnpm run package:check` | ok。`@accesskit/audit`のtarballは10ファイル、9,540 bytes。bundle `audit-retraced`はgzip 3,092 bytes |
| `pnpm run bench` | `bench: ok`、failures 0 |
| `docs/plan/v0.1`で`shasum -a 256 -c MANIFEST.sha256` | ok |

`pnpm test`とCIは、`test:retraced`を含まない（Dockerとイメージの取得が要る）。

## 9. I1 Gateの判定の更新

[I1-08eのGateの報告](I1-08e-i1-gate-report.md)は、I09が未実施のためConditional Goだった。I1-09で、受入は次のように変わる。

| 受入 | I1-08e | I1-09の後 | 根拠 |
|---|---|---|---|
| I06 audit event | 満たす（mockまで） | 満たす | 実配送で、保存されたeventのscope・fieldsが送ったとおりで、値を含まないことを確かめた（§4 delivery） |
| I09 Retraced実結合 | 未実施 | 満たす | §4: digest固定のRetracedへの実配送、閲覧scope（groupとtarget）、重複の扱いの実測、未知の結果。mockとの違いは§6 |

他の受入（I01〜I05、I07、I08、I10）とDB一覧・epoch粒度の計測は、I1-08eのとおりである。I1-09で参照ホストの経路は変えていない。

**判定（提案）: Go。** 参照ホストでAccessKitを使える判断であり、既存業務ホストの認可を置き換える許可ではない（08 §4）。Retracedの公開イメージを本番相当で採る判断でもない（ADR-048 §5）。判定はPOが確定する。

追記（DOC-02、2026-12-16）: POがI1のGateを**Go**と確定した（[DOC-02の記録](DOC-02-adr-review.md) §11）。上の但し書き（既存業務ホストの認可を置き換える許可ではない、Retracedの公開イメージを本番相当で採る判断ではない）は、そのまま残る。

## 10. 引継ぎ

| # | 内容 | 先 |
|---|---|---|
| 1 | Retracedの本番相当の採否。保守された土台でのbuildとscan、保守の引受け、別adapterのどれにするか（ADR-048 §5） | POの判断 |
| 2 | dead letterの再投入の経路とその監査（ADR-046 §3、I1-08eの引継ぎ#2） | POの判断 |
| 3 | ホストの閲覧の経路（利用者の認可 → viewer descriptorの要求 → 渡し方）。参照ホストにはまだない（ADR-048 §3） | I2以降（POの判断） |
| 4 | Retracedのeventを読む側の重複処理（`fields.eventId`の完全一致）を、export・照合の部品にするか | 閲覧の経路と同時 |

## 11. 安全上の残余リスク

- **公開イメージの土台はEOL:**
  - Node 20、Alpine 3.19・3.14、Go 1.16。
  - Retracedはrootで動く。
  - 脆弱性のscanは未実施。
  - 結合試験は、外へ出られないネットワーク、loopbackのport、tmpfs、実行ごとの秘密で隔離した。
  - 本番相当には採らない（ADR-048 §5）。
- **APIのコンテナは外へ出られる:**
  - portを出すため、APIのコンテナは内部でないネットワークにもいる。
  - analyticsは切った。processorは内部ネットワークだけ。
  - APIの外への通信は計測していない。
- **at-least-once:** 未知の結果では、同じeventが2件保存されうる（実測）。読む側が`fields.eventId`の完全一致でまとめる前提である。
- **viewer descriptorは5分間再利用できる:** 漏れると、その間は別のsessionを作れる。ホストは渡し方と記録を制御する必要がある。
- **認証のない閲覧の答えが500:** 拒否はされるが、監視上は障害に見える。
- **actorは環境で共有:** 同じ主体IDが2つのtenantにあると、Retracedのactorの行（件数、最終活動）を共有する。eventの内容は変わらない。
- **実行した範囲:**
  - 実行環境は1台、Retraced v1.13.1の単一instance、PostgreSQL検索だけ。
  - Elasticsearchの構成、bulk API、高負荷、長時間の運用は確かめていない。
- **上流のcrontab:** tickは`every_second`だけを置き換えた。他の定期処理は動かしていない。
  - 例: `every_ten_minutes`のviewer descriptorの削除、正規化の修復。
  - 長時間の運用で、それらが要るかは確かめていない。
- **ADR-048はproposed:** 判定のGoは、POが確定する。

# REL-11　本人HTTPの性能測定と障害試験

[ADR-064第4節](../../adr/ADR-064-first-release-policy.md)のうち、共通HTTPの増分、実検査を伴う応答と検査期限、障害時の拒否・取消・復旧を検証する。[測定規約](../v2-23/migration.md)は `ADR-064-HTTP-1`。[結果と残課題](../../measurements/REL-11-measurements.md)は候補の外に記録する。

以下は旧規約での再現手順。採択済みの[ADR-072](../../adr/ADR-072-preview-http-performance.md)は、今後固定する初回版候補に[別の手順](../rel-14-adr-072/README.md)で適用する。旧原票に新規約を適用しない。

## 対象を固定する

[REL-09](../rel-09/README.md)の製品候補 `80ec071c4ea72ef9b491b4a6c540e0c195deac59` と、測定器 `5a92b602f0af670ae99e703ef4cc54976fb87ae3` を別のチェックアウトに置く。[候補の読込み](candidate.mjs)は候補ルートを基準とする。測定器側に依存を導入しない。凍結lock、lifecycle script無効、[対象環境](../v2-12/runtime-matrix.md)とPG・Presidioのイメージdigestを固定する。DB接続先の持込みや外部の検査サービスを使わない。

- **A**　[比較専用のCASL基準](casl.mjs)。Ticketの本人・担当・制限なしの条件を明示したSQLとCASLの項目判定を使い、明示的に投影する。統合版の認可、強制処理、Facade経路は使わない。JWT検証、HTTPリスナー、厳格JSON、固定検査器、実Presidio、テナント設定、cursor保存、更新・監査の永続化などは候補と共通。契約の版とポリシー参照も共有する。
- **D**　候補のTicket参照ホスト。実検査系列では同じTicketとProjectの参照ホストを順に使う。Projectは比較差の対象外。
- **比較できる範囲**　下記の合成入力、出力、拒否とDB効果。PATCHは新規の操作IDによるタイトル変更に限る。Aは試験用で、委任、全エラー、再送などの一般的な挙動の一致は検証しない。差にはHTTP処理とDB往復が含まれ、CASL単体の実行時間には換算できない。

## DB処理の違いと比較の限界（REL-12 R-01）

同等性試験で揃えるのは、対象の合成入力に対する応答・検査・監査・更新結果。DBへのアクセス回数と確認のタイミングは実装ごとに異なる。以下は製品 `80ec071`、測定器 `5a92b60` での正常な1要求について、[Aの処理](casl.mjs)と[Dの参照ホスト](../../../examples/reference-host/src/ticket-detail/host.mjs)のコードから数えた。実DBのトレース値ではない。SQL文数は認証時の取引外の照会を含み、`BEGIN`、`COMMIT`、`set_config` は除く。

| Ticketの操作 | Aの取引数 | Dの取引数 | AのSQL文数 | DのSQL文数 |
|---|---:|---:|---:|---:|
| 一覧（先頭20件、続きあり） | 3 | 3 | 16 | 16 |
| 詳細 | 6 | 5 | 21 | 17 |
| PATCH（新規操作ID、タイトル変更） | 10 | 10 | 36 | 32 |

- **詳細**　Aは取得時の失効照会に加え、監査の確定後にもう一度資格・権限・行を確認する。Dは[監査取引内](../../../examples/reference-host/src/ticket-detail/pg-host.mjs)で最終確認を終える。
- **PATCH**　[更新取引](../../../examples/reference-host/src/ticket-detail/pg-operations.mjs)内は両案とも15文。この取引の前後では可視性の確認、更新前の再読込み、[確定後の確認](../../../examples/reference-host/src/ticket-detail/operations.mjs)の組合せが異なり、Aは21文、Dは17文となる。

詳細とPATCHはAの方が4文多く、D−Aの増分が小さく見える可能性がある。個別のSQL所要時間は測っていないため、差の原因を特定したりp95を補正したりできない。拒否・競合・再送時の件数や、DB処理量を揃えた場合の性能はこの比較から推定しない。

## 同等性と順序

[初期化と検証](fixture.mjs)は系列ごとに使い捨てPG内に新規DBと権限を制限したロールを作る。2テナント、3人、開示可能21行、制限中またはアーカイブ済み1行、別担当1行、別テナント1行。全24行の内容と版、cursor、決定監査、受領証、outboxを開始時と終了時に照合する。決定監査は全件、cursorは全発行数と一意性、[既定の保持上限](../../../packages/plan-kysely/src/cursor.ts)を適用した直近100件までのdigest集合と所属を照合する。応答のcursorとdigestは原票に残さない。

同等性と保持境界だけを確認する場合は、[REL-09第1節](../rel-09/README.md)の凍結インストール後に候補ルートで以下を実行する。[事前試験](preflight.mjs)はAとDで各101回、先頭1件の一覧を要求し、99・100・101回目の発行・保持・監査を確認する。正式測定の標本には含めない。

```bash
h=$(cd "$(dirname "$verify")/../rel-11" && pwd -P)
unset DATABASE_URL RUN_LIVE_PRESIDIO
pnpm run build
node packages/plan-kysely/test/run-postgres.mjs --run "$h/preflight.mjs"
bash "$verify" --inputs
```

正式測定では次の順に実行する。

1. [同等性試験](trial.mjs)の共通期待値をA、D、Projectにそれぞれ適用する。チャネル不一致の401、開示対象外3件の404、一覧20件と続き1件、一覧10件、詳細、2回の交互更新を確認する。各10要求、9監査、Analyzer 34回。実測前に1件でも不一致があれば止める。
2. 同時要求は1。[測定器](measure.mjs)が各案で一覧・詳細・PATCHの順に実行。単発0と交互1〜3の順はAD、AD、DA、AD。一覧20件、先頭の詳細、2行目の交互更新を各準備30回・測定300回。その後、各組でTicket、Projectの順に一覧10件・詳細・PATCHを各準備3回・測定25回。検出のない英文を使う。失敗した系列は失敗を残して終了し、次の系列は新規DBで始める。取り直し、順序変更、外れ値の除外はしない。
3. HTTPは送信直前から全応答bytes受信まで単調時計で測る。応答内容、no-store、ETag、検査対象と回数は区間外で照合。原票の系列内で `ms` と `dlpMs` は準備を除く同じ要求順。後者は最初の検査開始から最後の検査終了まで。`inspections` は準備も含む各要求の検査ごとの所要時間。先頭の準備件数分をずらして対応させる。一覧全体の検査区間と1回ごとの300 ms期限は別に評価する。

[測定ジョブ](../../../.github/workflows/rel-11.yml)と[障害試験ジョブ](../../../.github/workflows/rel-11-faults.yml)は検証ブランチ専用で、同じ同時実行グループを使う。各ジョブは該当するworkflowの変更時、測定は測定器の変更時にも起動する。文書の更新だけでは起動しない。障害試験は同一候補で `pnpm run test:presidio`、`pnpm run test:ticket`、`AK_SEED=20261203 AK_RUNS=2000 pnpm run test:postgres` の順。起動直後、検出・停止・異常応答・期限、更新取消、再送と監査配送を測定から切り離す。

## 既存の原票を再集計する

[測定run](https://github.com/TommyKammy/AccessKit/actions/runs/50948659137)の試行1、head、artifactの由来とdigestを確認する。`rel-11-evidence` の保存設定は30日。照合用の原本はリポジトリ外に保管し、消失時は原票不足を明記する。本文や業務識別子を保存しない。結果表から原票を復元したり別runで欠測を補ったりしない。

[REL-09第1節](../rel-09/README.md)の候補ルートで、展開先の絶対パスを `evidence` に設定する。再集計にはサービスの起動も依存の導入も不要。以下の終了値は候補の判定を維持する。原本の照合や補助検査の失敗時は停止し、既知の不合格を残す。

```bash
(
  set -eu
  : "${verify:?REL-09 verifier required}" "${evidence:?evidence directory required}"
  h=$(cd "$(dirname "$verify")/../rel-11" && pwd -P)
  bash "$verify" --inputs
  (cd "$evidence" && shasum -a 256 -c "$h/../../measurements/REL-11-evidence.sha256")
  tmp=$(mktemp)
  trap 'rm -f "$tmp"' EXIT
  code=0
  node scripts/check-measurements.mjs "$evidence/report.json" > "$tmp" || code=$?
  cat "$tmp"
  cmp "$tmp" "$evidence/decision.json"
  python3 -B "$h/check_samples.py" "$evidence"
  exit "$code"
)
```

[候補の判定器](../../../scripts/check-measurements.mjs)は順位 `ceil(0.95 × n)` のp95を使う。旧規約のD−Aは12差すべて +5 ms以内、Dと実検査系列の応答p95は300 ms以内。[補助検査](check_samples.py)は完全な原票を対象に、実行元、検査数、個別期限、要求との時間関係、再計算した差と実検査系列のp95を照合する。合格を上書きする別の判定器には使わない。既知の失敗はNO-GO（1）、不足のみはINCOMPLETE（2）。GO（0）は測定欄に限る。旧Week 6の判定、追加最適化の保留、実ホスト受入、公開承認は変更しない。

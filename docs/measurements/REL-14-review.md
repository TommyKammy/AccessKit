# REL-14　固定候補 06e553f の独立レビュー

2026-12-22 JST。**REQUEST_CHANGES**。[正式HTTP測定](REL-14-linux.md)はGO、[公開判定](REL-14-decision.md)はNO-GO。製品は変更していない。

| 区分 | P0 | P1 | P2 | P3 | 合計 |
|---|---:|---:|---:|---:|---:|
| 独立担当の初回指摘 | 0 | 2 | 17 | 14 | 33 |
| 証跡の追補・再照合で担当が承認 | 0 | 0 | 3 | 3 | 6 |
| 要対応 | 0 | 2 | 14 | 11 | 27 |

**初回判定後の追記**　[R-17とR-40の修正と独立再確認](REL-14-r17-r40.md)は完了し、POが両件の解消を承認した。残る[P2 14件・P3 11件の是正と回帰確認](REL-14-p2-p3.md)は製品差分 `daf011c` までを対象とした。今回の25件の独立再確認は未実施。表と以下の指摘は固定候補に対する初回判定を保持する。

**初回の優先確認対象はR-17とR-40。** いずれも独立担当がP1と申告した契約範囲の問題で、固定候補での実害を確定したものではない。Projectの起動時保証と独立APIの一覧保証をそれぞれ切り分ける。[ADR-064 §4](../adr/ADR-064-first-release-policy.md)に沿い、P1は別の変更単位で対応し、同じ担当の再確認とPOの解消確認を要する。P2は各件の修正か制限の明記をPOが個別に判断する。新しい製品候補は再固定・再検証する。

## 対象と方法

- [製品と入力](REL-14-candidate.md)は `06e553f`、専用ジョブは `514bf0e`。今回の検証コード、証跡と取りまとめはOpenAI Codex（GPT-6）。過去の実装モデルを特定できない範囲は[方針C](REL-13-R06.md)の制限を維持する。
- PO指定のAntigravity CLI（Gemini系列）を使用。取りまとめ側がCLI 1.6.1の `gemini-4-neon-xhigh` を選択。実装会話を共有せず、読み取り用に範囲ごとに新規セッションを作成した。17時13分〜17時52分の約39分間。経路とガイドの各1回は時間切れで回答を取得できず、同じ資料で別セッションを開始した。未完了分は集計外。
- [確認範囲](REL-14-review-scope.tsv)は重複を除き612パス。各入力が指定commitのGitの内容とバイト一致することを確認した。製品側の全182ファイル、例85、scripts 56、test 82、integration 6、ADR 72を含む。1回の担当範囲を1件とし、[有効回答46件](REL-14-review-results.tsv)はAPPROVE 34件、REQUEST_CHANGES 12件。後続確認前の2件も含む。多数決は行わない。
- 基本資料は `b6ddaa1`、正式測定の追加証跡は `0f01ecd`、独立試験と文書の再照合は `39432f1`、測定手順の再照合は `50f78c6`。入力一覧のsessionsは担当範囲の略号で、実セッションのIDは含めない。結果表のSHA-256は非公開保管した依頼文と回答ファイルの識別用。
- 別途、[試験専用のクローン](REL-14-candidate.md)で独立担当がオフライン凍結導入後に `AK_SEED=20261203 AK_RUNS=2000 pnpm test` を実行。初回の子プロセス起動失敗後、同じCLIセッションで再実行し、955件合格、失敗・取消・省略各0。許可後に別途サンドボックス外での実行は行っていない。取りまとめ側も証跡版 `39432f1` の別クローンで凍結導入・通常試験955件の合格を確認した。

## 証跡に関する初回指摘と再確認

次の6点は、後続記録と独立実行を含めた再確認でいずれも **APPROVE**。初回の指摘は保存し、要対応件数には加えていない。P2の扱いは修正・根拠明示としてPOに提示し、受容済みとは扱わない。

| 初回 → 再確認 | 初回の指摘 | 確認した結果 |
|---|---|---|
| decision1 → decision2 | P2 独立実行の証拠、P2 旧候補用のリリースノート、P3 計画とSBOMの参照 | [独立実行記録](REL-14-candidate.md)、[今回のノート](../release-notes/0.1.0-06e553f.md)と旧ノートの分離、計画とREADMEの候補参照を照合した |
| measure1 → measure2 | P2 原本を変更しない固定候補の再判定、P3 追加seedの件数、P3 PGの実版確認 | [再判定スクリプト](../plan/rel-14/replay.sh)が入力とrunを固定し一時コピーで照合する。追加seedでも生成HTTPの下限は2,000件。[DBランナー](../../packages/plan-kysely/test/run-postgres.mjs#L62)が実版と文字コードを確認する |

## 要対応の指摘

重要度は独立担当の申告を保持した。番号はREL-12〜13の後続。以下の「読解」は対象コードと仕様に基づく指摘で、実行して観測した事象と区別する。試験での未再現も、指摘の解消やPOによる制限の受容を意味しない。

| ID | 重要度・担当範囲 | 位置と差分、確認方法、次の確認 |
|---|---|---|
| R-17 | P1・details1 | [Project設定](../../examples/reference-host/src/project/settings.mjs#L28)は権限、公開フィールドの並び、保護設定などを照合するが、archivedの必須拒否、カタログ属性、公開スキーマ全体の一致までは検査しないとの指摘。読解。[生成契約](../../examples/reference-host/config/project-contract.mjs#L33)、[分類変更試験](../../test/contracts/v2-21-project.test.mjs#L38)、実PGでの通常の拒否は確認済み。**固定した配布物での誤許可は観測していない**。[起動時に保証する範囲](../plan/v2-21/project.md)と生成時の保証を突き合わせ、不整合時の起動停止を試験で明示する |
| R-18 | P2・details1 | [PG詳細](../../examples/reference-host/src/ticket-detail/pg-host.mjs#L231)で監査挿入前の失効は401、挿入後の最終照合での失効は他の変化と同じ503となる。読解。途中失効の仕様と確定前の取消・エラー監査を両立する応答を決め、両時点を検証する |
| R-19 | P2・details1 | [SQLite詳細](../../examples/reference-host/src/ticket-detail/store.mjs#L183)で不正な行を欠落扱いにする条件、正整数の版検査と取消時の取引状態の扱いがPGと異なるとの指摘。読解。参照実装双方で型不整合時の応答と取引終了を揃える |
| R-20 | P2・identity1 | [詳細の処理枠](../../examples/reference-host/src/ticket-detail/host.mjs#L231)は一覧と異なりコールバック単位で保持する。早期503の後、次の拒否監査が始まる前に参照数が0になる可能性。読解。遅延終了時の拒否監査の件数、返却時点、二重記録の有無を検証する |
| R-21 | P2・trade1 | [PATCH](../../packages/gateway/src/facade/write.ts#L307)でホスト照会や再準備の例外は完了通知経路を通らない場合がある。読解。500と期限超過503の優先順位、確定済み処理の通知を各例外点で確認する。通知と必須の監査保存は別 |
| R-22 | P2・routes1 | [入力検査](../../packages/gateway/src/facade/write.ts#L451)の中断・期限理由による503と、未確認の入力拒否に対する404の優先順位。読解。実際の要求期限と検査側の終了理由を区別し、到達条件を確認して仕様・試験を揃える。期限後の再照会は禁止のまま |
| R-23 | P2・routes1 | [Gateway](../../packages/gateway/src/index.ts#L617)と[Node入口](../../examples/reference-host/src/ticket-detail/host.mjs#L316)でURLの正規化と検査の順序に差が生じ得る。読解。HTTPの受信時点とWeb Requestで観測できる範囲を区別し、経路形式・上限をどの層で保証するか明記する |
| R-24 | P2・tests1 | [型試験](../../test/consumer/gateway.ts#L12)は手書きの経路を正常例に使うが、[実行時](../../packages/gateway/src/index.ts#L263)はFacadeの印を必須とする。読解。正常例はFacade生成経路に統一し、型で制約するかを公開契約として決める |
| R-25 | P2・checks1 | [ソース境界検査](../../scripts/check-boundaries.mjs#L183)はFacadeの依存先の一部しか識別しない。合成ファイルでパッケージ直下とサブパス、相対参照の判定差を確認。[梱包検査](../../scripts/package-check.mjs#L261)では実行時参照を別途制限しており、今回の梱包は合格。正当な型参照を維持し、両検査の対象を揃える |
| R-26 | P2・checks1 | [欠陥注入の判定](../../scripts/fault-injection.mjs#L140)はnode:testの失敗件数を要求するが、[D2-02d](../../scripts/faults/D2-02d.mjs)の最終段は専用CLIのため、検出を試験基盤エラーと区別できない可能性。読解。通常評価は成功。全変異試験は未実施。出力契約と集計を試験する |
| R-27 | P3・checks1 | [部品測定](../../scripts/bench-dlp.mjs#L143)の短文生成関数を単独確認。日本語974 B・英語999 Bの単位が128 Bに収まらず、通常一覧の400項目は空白のみ。部品予算の通過と代表性を区別し、非空の短文を用いる。正式HTTP試験は別のデータを使用 |
| R-28 | P3・identity1 | [鍵種別の選択](../../packages/identity-jose/src/keys.ts#L97)で未対応種別を除外する契約と表のプロパティ参照が一致しない場合がある。読解。定義済み種別だけを参照する |
| R-29 | P3・identity1 | [JWKS取得](../../packages/identity-jose/src/jwks.ts#L163)は本体読取と異なり、応答開始までの停止を取得実装の中断対応に依存する。読解。中断時の保留解除と遅延完了の扱いを確認する |
| R-30 | P3・tests1 | [利用側型試験](../../test/consumer/app.ts#L200)のメトリクス対象に実行時の enforcement_result が含まれない。読解。公開イベントの全種類と引数型の一致を検査する |
| R-31 | P3・routes1 | [ホストのラッパー](../../examples/reference-host/src/ticket-detail/host.mjs#L245)が同期の完了通知も非同期化し、[Facade](../../packages/gateway/src/facade/write.ts#L333)の同期例外処理だけでは失敗を扱えない可能性。読解。同期通知の契約と処理枠終了後の動作を検証する |
| R-32 | P3・guides1 | [更新契約の表](../plan/v2-11/public-api.md#L101)は本文で使う任意のconfirmを説明していない。読解。受領証のvisibleと、拒否理由を示す前のconfirmの区別、未指定時の扱いを追記する |
| R-33 | P3・guides1 | [移植対応表](../plan/v2-10/migration-map.md)の冒頭と第2・3節に移設前の現在形が残る。読解。第4節とV2-26の記録に合わせ、当時の削除保留と撤去完了を区別する |
| R-34 | P2・modules4 | [応答予算試験](../../packages/gateway/test/facade-write.test.mjs#L473)は追加属性付きの受領証で500を確認する。読解。[再送時の型](../../packages/gateway/src/facade/write.ts#L112)はJsonObjectで、受領証単独ルートの項目制約と異なる。両経路の契約を照合し、正規の受領証と長いitemで上限超過・緩和時の両方を確認する。実際の誤開示を確認したものではない |
| R-35 | P3・modules4 | [E02・E04](../../packages/enforcement/test/lifecycle.test.mjs#L260)で再取得が失敗した際にstaleRetryの値が段階によって異なるとの指摘。読解。開始と成功のどちらを表すか定義し、例外・中断時も試験する |
| R-36 | P3・modules4 | [期限試験](../../packages/gateway/test/answer.test.mjs#L54)の待機用タイマーが後続のタイマー件数検査に重なり得る。読解。試験用タイマーを後処理で停止して計数を分離する |
| R-37 | P2・mapping1 | [旧v2保証表と再開条件](../plan/v2-22/guarantees.md#L69)・[本人HTTPへの引継ぎ](V2-26-cleanup.md#L23)でM1・3・4・6に対応するV番号の範囲が異なる。読解。移植時の根拠、将来の再開条件、実際の引継ぎ先を区別し、差の理由を明記する |
| R-38 | P2・mapping1 | [撤去後の検証](V2-26-cleanup.md#L49)の919件・179件の対象版と、[移植手順](../plan/v2-23/migration.md)の検証時点を追いにくい。読解。当時の記録から確認できる版と時点に限定して明記する。今回の955件・203件とは別 |
| R-39 | P3・mapping1 | [保証照合表](../plan/v2-22/guarantees.md#L9)から凍結版のS番号、旧v2のT番号とV17の後続状態を直接追いにくい。読解。凍結版を維持し、番号体系・対応表の注記と後続参照を補う |
| R-40 | P1・plan1 | 独立公開APIの[listPage](../../packages/plan-kysely/src/list.ts#L357)は先読みを含めて取得した後、返却分だけを実体判定・版再照合する。読解。**先読み行を返したとの指摘ではない**。[ADR-066 §2](../adr/ADR-066-public-api.md#L27)はこのAPIとTicket側の追加条件を区別する。[TicketのFacade](../../packages/gateway/src/facade/list.ts#L70)は先読みも判定し、[実PG回帰](../../packages/plan-kysely/test/ticket-http.pg.mjs#L170)も成功。独立APIのcursor発行条件をADR-055・065と照合し、先読みの再確認要否を明文化・試験する。P1の適用は未確定 |
| R-41 | P2・plan1 | [cursorの照合](../../packages/plan-kysely/src/cursor.ts#L248)と[listPage](../../packages/plan-kysely/src/list.ts#L333)でsortの確認とtenantの照合責務が不明確。読解。前段にtenant照合があり、[Ticket](../../examples/reference-host/src/ticket-detail/pg-host.mjs#L132)はsortも明示検査する。独立APIの各段の前提を照合し、差を検証する |
| R-42 | P2・plan1 | [一覧確定](../../examples/reference-host/src/ticket-detail/pg-host.mjs#L190)で行・継続条件の変化と資格失効が重なったとき、照合順序と取消後の監査が詳細と異なる可能性。読解。[既存回帰](../../packages/plan-kysely/test/ticket-http.pg.mjs#L394)の継続取消と、新たな競合時の応答・監査要件を区別する。確定状態が不明なときの再記録は禁止のまま |
| R-43 | P3・plan1 | [継続位置の照合](../../examples/reference-host/src/ticket-detail/pg-host.mjs#L132)でforget指定を個別削除に使わない。読解。発行時の100件上限とは別に、無効な記録の保持・削除条件を確認する |

## 確認範囲と限界

[統合版の指示書](../review/v0.1-independent-review.md)第4節に対応する。収録はレビュー入力の範囲を示す。全行を同じ深さで精査したことや、すべての実行経路を確認したことまでは保証しない。

| 観点 | 確認対象 | 今回確認していないこと |
|---|---|---|
| 1・2 保証と登録簿 | 凍結版のINV・S番号、保証照合表、移植記録、契約・fixture・試験 | 旧版の再実行、全項目の個別再立証 |
| 3 障害時動作 | 期限、中断、DLP、取引、監査、障害試験記録 | 独立担当によるPG・Presidioの再実行、全変異試験 |
| 4 主体・テナント | 認証、認可、一覧とcursor、更新と受領証の契約・通常試験 | 実環境のIdP・テナント・失効運用 |
| 5 入口 | Ticketの5経路、Project、Gateway、Facade、参照ホスト | 実ホスト・中継設備・ブラウザでの観測 |
| 6 公開契約 | 13製品20入口、型、実行時の取扱い、利用側試験 | 公開レジストリからの導入 |
| 7 設計 | ADR、API、移植資料、リリースノート | 過去の設計資料すべての再審査 |
| 8 試験とCI | 境界・梱包・欠陥注入のコード、CI、固定手順、正式測定の集計と判定 | 独立担当による全原票の再計算。原票の再判定と再導入は取りまとめ側で実施 |
| 9 供給網 | lock、依存設定、配布用SBOM、ライセンス、NOTICE、梱包の照合結果 | 独立担当による全依存原典とtarballの再審査、スコープ権限 |
| 10 公開範囲 | 対象ファイルと証跡の記載内容。試験・レビューの原ログはリポジトリ外に保管 | Git全履歴や未収録の旧資料。過去の担当不明区間の復元は方針Cで終了 |

本記録の集約、入力一覧の照合、判定文書の反映はOpenAI Codex（GPT-6）。集約後の記録自体は独立レビュー対象外。公開、実ホストへの接続、タグ作成、窓口への送信は行っていない。

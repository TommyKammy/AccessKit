# ADR一覧

採否はPOが決める。G0-05のPO決定（2026-12-03、D1〜D9）と、A1-02・A1-03のPO決定（ADR-021、ADR-022）、DOC-01のPO決定（2026-12-05、D11〜D18。[記録](../measurements/DOC-01-fit-gap-review.md)）を反映済み。Ownerは当面すべてPO。statusは `proposed` / `draft` / `accepted` / `deferred` / `rejected` / `superseded`。G0の証跡は `docs/measurements/` を参照。

| ID | 決定 | status | G0の証跡 |
|---|---|---|---|
| [001](ADR-001-casl-provider.md) | CASLを無改造Providerで採用 | accepted（D1）。DOC-01でstrict/1とCASL維持を再確認（D11） | G0-03, G0-04, A1-04（provider実装、差分試験） |
| [002](ADR-002-pure-core-and-adapters.md) | 純粋coreとadapter分離 | accepted（DOC-01、2026-12-05。根拠は各ADR） | G0-04（core依存0、2.5 KiB） |
| [003](ADR-003-mandatory-deny-separate.md) | mandatory deny独立、通常はallow-only | accepted（DOC-01、2026-12-05。根拠は各ADR） | G0-03 |
| [004](ADR-004-prebuilt-ajv-validators.md) | 固定Schema＋事前生成Ajv | proposed（`require()`書換え条件付き。配置はADR-021） | G0-04, A1-02 |
| [005](ADR-005-allow-list-projection-first.md) | 許可リスト投影→任意マスク→封印（redactは延期推奨） | accepted（DOC-01、2026-12-05。根拠は各ADR） | G0-04 |
| [006](ADR-006-host-is-source-of-truth.md) | Hostの権限版・業務DBを正本 | proposed | I1で検証 |
| [007](ADR-007-restricted-query-plan.md) | I1の一覧は限定query plan | proposed。DOC-01で受入条件を追記 | I1-02（planとauthorizeの一致、実SQLiteの取得結果、一覧の経路。契約はADR-038）、I1-03（cursorとfilter。ADR-039） |
| [008](ADR-008-async-detector-port.md) | 外部Detectorは非同期port・明示budget | proposed。DOC-01で受入条件を追記 | D2で検証 |
| [009](ADR-009-headless-facade-onyx.md) | Headless Facade、Onyx公開コーパス隔離 | proposed | I2で検証 |
| [010](ADR-010-host-outbox-retraced.md) | Host outbox→Retraced | proposed | I1-05（outboxへの原子的な書込み、ADR-041）。I1-07（配送、監査port、Retraced adapterのmock契約、保守状況の確認。ADR-043）。実結合はI1-09 |
| [011](ADR-011-pinned-versions-tarball-consumer.md) | バージョン固定・実tarball consumer | accepted（DOC-01、2026-12-05。根拠は各ADR） | A1-06（実tarball consumer、`package:check`） |
| [012](ADR-012-host-catalog-contract.md) | ホストcatalogを独立した契約・fixtureに | accepted（D2） | G0-03（catalogでfixture全件一致） |
| [013](ADR-013-evaluation-precedence-and-unknown-inputs.md) | 判定優先順位と未登録入力の扱い | accepted（D2） | G0-03（F25〜F32）、A1-03（全組合せ試験） |
| [014](ADR-014-principal-kinds-and-id-namespace.md) | `principalKinds`とID名前空間 | accepted（D2） | G0-03（F15/F19/F20、性質試験） |
| [015](ADR-015-compile-evaluate-split.md) | compilePolicyとauthorizeの分離 | accepted（D2） | G0-03, G0-04（compile 256 rules 約1.5ms） |
| [016](ADR-016-composite-access-epoch.md) | epochの二層化 | accepted（D2。I1-04で最終確定）。DOC-01で受入条件を追記 | I1-04（SQLiteは書込みtransactionの直列化。I03・I10の実測、ADR-040）。I1-06（有効化でtenant policy epochを進める、ADR-042）。PostgreSQLはI3-01 |
| [017](ADR-017-casl-responsibility-and-reference-oracle.md) | CASL責務評価と参照matcher | accepted（D1） | G0-03 §4、A1-04（差分試験）、A1-06（property差分、CI） |
| [018](ADR-018-operational-metrics.md) | 運用指標port | accepted（D3） | E1-03（ADR-030で実装。単体・性質試験、参照ホスト） |
| [019](ADR-019-supply-chain-install-policy.md) | 依存導入の供給網ポリシー（14日待機、scriptなし） | accepted（D4） | G0-02 |
| [020](ADR-020-test-runner-node-test.md) | テストランナーに`node:test` | accepted（D5） | G0-03 |
| [021](ADR-021-validators-inside-core.md) | 生成validatorをcoreに内包し、Ajv helperを自前実装に置換 | accepted（A1-02） | A1-02（差分試験、core 8.2 KiB gzip） |
| [022](ADR-022-minimal-error-evidence.md) | 検証できない入力のerrorに最小のerror evidenceを返す（契約の型の差分） | accepted（A1-03） | A1-03（順位1・2の試験、型試験） |
| [023](ADR-023-host-response-for-non-allow.md) | allow以外（deny・error・行なし）は同じ404、理由はログと指標へ | accepted（DOC-01、2026-12-05。根拠は各ADR） | I0-01（参照ホスト） |
| [024](ADR-024-policy-document-digest.md) | digestは保存bytesに対して計算、重複キー・不正UTF-8はcompile前に拒否 | accepted（DOC-01、2026-12-05。根拠は各ADR） | I0-01（参照ホストのpolicy有効化）、I1-06（公開時とload時の照合、ADR-042） |
| [025](ADR-025-flat-dto-projection.md) | 平坦DTOの投影を判定と同じcompiled policy・同じ行に束縛、field型はcoreの`describeAction`から（契約の型の差分） | accepted（DOC-01、2026-12-05。根拠は各ADR） | D1-01（単体・性質試験、実tarball consumer、参照ホスト） |
| [026](ADR-026-fixed-mask-and-sealed-response.md) | JSON保護profile（固定文字列mask・remove・block）、UTF-8 bytesに確定し防御コピーだけを渡す、`writableFields`（ADR-025への追加）、redact不採用 | accepted（DOC-01、2026-12-05。根拠は各ADR） | D1-02（単体・性質試験、§3型試験、実tarball consumer、参照ホスト） |
| [027](ADR-027-write-dto-validation.md) | write DTOはwriteの判定と同じcompiled policy・resource version・actionに束縛し、許可fieldだけを受け付ける（未知・禁止fieldは全体拒否、`writeSchemaOf`） | accepted（DOC-01、2026-12-05。根拠は各ADR） | D1-03（単体・性質試験、Ajvとの照合、実tarball consumer、欠陥注入） |
| [028](ADR-028-enforcement-composition.md) | Enforcementはホストのcallbackを04 §4の順に合成し、配送できるのは確定bytesだけ（`enforceRead`・`enforceWrite`、判定と封印は同じ同期の処理、STALE_CONTEXTは1回、commitは検証済みの変更だけ） | accepted（DOC-01、2026-12-05。根拠は各ADR） | E1-01（単体・性質試験、実tarball consumer、参照ホスト、欠陥注入） |
| [029](ADR-029-cancellation-and-run-ownership.md) | リクエストのAbortSignal（期限は`AbortSignal.timeout`）でcallbackの待ちを止め、遅れた結果は採用しない。最終チェックに判定のepoch・version・policyを渡し、`'stale'`なら確定bytesを捨てて1回だけ読み直す。最新の実行だけが結果を適用する（`createOwner`） | accepted（DOC-01、2026-12-05。根拠は各ADR） | E1-02（単体試験、schedulerによる非同期のモデル試験、実tarball consumer、参照ホスト、欠陥注入） |
| [030](ADR-030-run-evidence-and-metrics.md) | Enforcementのすべての結果に、ID・原文・値・ホストの例外のないevidence（判定の記録、保護、再試行、認可確定点）を付ける。運用指標は結果が決まった後にまとめて送り、portの失敗は結果を変えない（contracts/11 §3の`MetricsPort`に名前2つ・ラベル2つを追加） | accepted（DOC-01、2026-12-05。根拠は各ADR） | E1-03（単体・性質試験、実tarball consumer、参照ホスト、欠陥注入） |
| [031](ADR-031-d1-e1-gate-checks.md) | D1/E1 Gateの判定: 統合の負の試験（実HTTP・全主体×全行×3 profile×障害）は、libraryの期待値（確定bytesの一致）と、手で書いたpolicyのモデル（field・値）の両方と照合する。性能（独立3 run・warm 1000回のp95予算）とmemory（連続2,000回、並列64件×2回の後の保持）を`pnpm run bench`で判定し、CIでPRごとに動かす | accepted（DOC-01、2026-12-05。根拠は各ADR） | E1-04（統合の負の試験、bench 3 run、欠陥注入） |
| [032](ADR-032-host-directory-and-snapshot-rules.md) | 参照ホストの主体snapshotは、ホストのDB（tenants・principals・memberships・role_assignments）からtenantごとに1文で作り、sessionはloginのときに1つのtenantに束縛する。epochはDBのtriggerが主体の変更と同じ文で進め、戻らない（主体・membershipは削除しない）。保存値からsnapshotへの変換規則（boolean 0/1、整数は安全な範囲だけnumber、NULLは欠落、versionは文字列） | proposed（I1-01） | I1-01（tenant分離の試験、DBの規則の試験、directoryの性質試験、欠陥注入） |
| [033](ADR-033-authorization-scope-and-non-goals.md) | 認可を共通化する範囲と非目標。外部PDPは`RuleMatchProvider`に入れずAND合成、本番Providerは1つ、分析基盤の出力DLPでData Plane認可を代替しない | accepted（DOC-01、2026-12-05） | DOC-01（Fit & Gap分析） |
| [034](ADR-034-cedar-comparison.md) | Cedar比較（照合Providerと意味論の委譲を区別、参照matcherも比較）と認可エンジンの再評価条件 | proposed（G0-06の結果で採否） | G0-06で検証 |
| [035](ADR-035-decision-independent-projection.md) | 判定に束縛しない投影（ホストが示すfield集合） | deferred（D13。需要が確認されるまで） | — |
| [036](ADR-036-actor-and-delegation.md) | 操作主体と委譲のモデル（requester・actor・委譲範囲） | deferred（AI・委譲の連携の前に起案） | — |
| [037](ADR-037-postgresql-kysely-plan-adapter.md) | 一覧planのPostgreSQL・Kysely adapterとRLS併用の規則 | draft（I3-01で検証） | I3-01で検証 |
| [038](ADR-038-query-plan-contract.md) | 一覧の`QueryPlan`の契約（contracts/11 §2の差分: `eqPrincipalId`をcoreで束縛、`attributes`・`requiredAttributes`を追加、拒否は`ReasonCode`）。planの集合は`authorize`のallowと同値。adapterは欠落の意味論（必須属性の`IS NOT NULL`）と保存値の妥当性を明示し、一覧の各行は単体の経路で読み、不一致はページ全体を拒否 | proposed（I1-02）。NOT NULLでない列は03 §5に従い欠落の意味論を明示して適用（2026-12-05 PO決定） | I1-02（coreの性質試験、型の緩いSQLiteでの性質試験、一覧の試験、欠陥注入） |
| [039](ADR-039-list-cursor-and-filter.md) | 一覧のcursorはserver-side handle（32 byteの乱数）とキーセット（ID順、1行先読み）。記録はtenant・主体・type/action・policy ref・epoch・filter・sort・位置・期限（5分）に束縛し、違えば同じ本文の400。filterは`QueryPlan.disclosedFields`（全候補grantが開示するfield、ADR-038への追加）にあるfieldだけ | proposed（I1-03） | I1-03（cursorの試験、キーセットとfilterの性質試験、欠陥注入） |
| [040](ADR-040-reference-host-update-transaction.md) | 参照ホストの更新（`PATCH /v1/tickets/:id`、本文は`expectedVersion`と`patch`だけ、GETの`ETag`がversion）。確定は`BEGIN IMMEDIATE`の1つのtransactionで、書込みロックの下で合成epoch・version・認可・業務規則を再確認し、書込み可能な列とversionだけを更新して変更後を確かめる（SQLiteの書込み直列化で失効との順序を確定）。ticketは再挿入・削除・鍵の変更・versionを進めない変更をtriggerで拒否 | proposed（I1-04） | I1-04（実DBの更新対失効の競合、I05、I10の率、欠陥注入） |
| [041](ADR-041-operation-receipt-and-audit-outbox.md) | operation receiptと監査outbox。PATCHは`operationId`必須、名前空間は(tenant, 主体)、fingerprintは内容（purpose・ticket・expectedVersion・patch）。確定する更新は同じtransactionでreceiptとevent（判定とoperation、値なし、scope不変）を書き、書けなければrollback。同じoperationは判定の前とtransactionの最初で確かめ、同じ内容はreceiptから答え、違えば409。`GET /v1/operations/:id`は主体自身のreceipt | proposed（I1-05） | I1-05（I06・I07の試験、欠陥注入） |
| [042](ADR-042-reference-host-pap-publication-and-activation.md) | 参照ホストのPAP。公開は文書（JSONの文字列）のUTF-8 bytesをADR-024の検査とホストのcatalogでの全体のcompileの後に不変revisionとして保存（revisionは増えるだけ、判定は変わらない）。有効化は`expected`・`target`（policy ID・revision・digest）のCASで、参照の切替とtenant policy epochの前進を1つのUPDATEで行う（triggerが強制）。権限（publish・activate）はホストの表で、tenantのpolicyでは与えない。receiptとeventはADR-041と同じ。ホストは有効なrevisionを使うたびにDBから読み、load時もdigestを照合 | proposed（I1-06） | I1-06（I08の試験、欠陥注入） |
| [043](ADR-043-audit-port-and-retraced-adapter.md) | 監査portとRetraced adapter。製品パッケージ`@accesskit/audit`（依存なし、fetchはホストが渡す）。eventは閉じた形で検査し、sinkは1件を送って分類した結果（delivered／retry／rejected）だけを返す。Retracedへの対応付けはtenant→group、resource→target、主体の不透明ID→actor、他は文字列のfields（eventIdを含む）。ホストのoutbox配送は取得でattemptsとlease、送信前にscopeとeventIdを照合、backoff・jitter・`Retry-After`、rejectedと回数切れはdead letter。配送済み・dead letterの行はtriggerで不変 | proposed（I1-07） | I1-07（mock契約、配送の試験、欠陥注入）。実結合はI1-09 |
| [044](ADR-044-workspace-project-fixture-and-membership-revocation.md) | 第二fixture（Workspace/Project）。workspace = tenant、project roleはstrict/1で表す（`leadId`の`eqPrincipalId`とworkspaceのrole、visibility・archivedは固定値との比較）。projectごとのmember一覧はpolicyに入れず、ホストの認可とAND合成（I1-08c）。`lead_id`はNOT NULL（欠落は候補のエラー）。表・store・更新のtransactionは型の定義から作り、読取りprofileはtenantの型ごとに1つ。membershipの剥奪は管理専用のホストコマンド（ホストの権限`membership.revoke`、同じ文でepochを前進、eventとreceiptを同じcommit） | proposed（I1-08b）。project roleの表現は2026-12-05 PO決定 | I1-08b（W01〜W22、I01〜I08・I10、剥奪の試験、欠陥注入） |
| [045](ADR-045-shadow-comparison-and-composition.md) | 既存ホストの認可とのAND合成（shadow比較）。型のdescriptorの任意の`hostAuthorization`（1行の`check`と、同じ規則の一覧の条件`listClause`）。単体の読取りは最終確認（epoch・version確認の後）、一覧はplanとANDでLIMITの前のSQL、更新はtransactionの再確認で合成し、errorは拒否、ORしない。既存ホストのデータの変更はepochを進める。判定の差異は`shadow_diff`をログに出し（IDと結果だけ）、比較の報告（`compareAccess`）が全行の差異と各側の一覧の形の一致を示す | proposed（I1-08c） | I1-08c（合成と差異の記録、比較の報告、条件と判定の一致、欠陥注入） |
| [046](ADR-046-host-metrics-and-delivery-loop.md) | 参照ホストの運用指標とoutbox配送のloop。contracts/11 §3とは別の任意のport`hostMetrics`（counterとgauge）。ホストのログの結果を1か所で指標にし（`host_request`・`shadow_diff`・`policy_refused`・`audit_delivery`・`audit_delivery_loop`）、ラベルは固定のコードだけ（IDと値なし、それ以外は`other`）。portの失敗は応答を変えない。loopは1回ずつ、batchが満ちれば続けて、`stop()`は実行中のrunを中断（`released`）して待つ。backlogのgaugeは部分indexだけで読む。dead letterの再投入はI1-09の後に決め、deny・readは参照ホストの監査eventにしない（ログと指標で見る） | proposed（I1-08d） | I1-08d（ログと指標の一致、ラベル、portの失敗、loop、query plan、欠陥注入） |

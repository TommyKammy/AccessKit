# 03 | 認可・ポリシー設計

## 1. 認可入力と信頼境界

PDPは主体を認証しない。ホストが認証したprincipal、テナントmembership、ロール、対象リソースのDB snapshot、権限版、resource versionを組み立てる。UIやLLMが申告するrole、owner、tenantId、actor、classificationを正本にしない。リクエストのtenantIdは検索範囲の候補に過ぎず、ホストのmembershipと照合する。

主体の識別はIdPのissuerとsubjectの組（またはホストの不変user ID）。メールアドレスを恒久的な識別子にしない。人間とservice主体を区別し、serviceに人間のロールを暗黙継承させない（ADR-014）。principal IDはホスト内で種別横断に一意とし（例: `svc:`等の名前空間）、同じ値をhumanとserviceで使わない。各ruleは`principalKinds`で適用する主体種別を明示し、serviceにはservice向けgrantだけが候補になる。これにより`eqPrincipalId`でservice主体が人間の所有物の「所有者」と一致することも防ぐ。AI代理操作の実行権限は将来の委譲契約が完成するまで許さない。初期のL1 responderは問い合わせを行うだけの専用service identity、ITSMの投稿はホストのコマンドとして実行。

## 2. ポリシーの最小意味論 strict/1

契約例はcontracts/11とpolicy.schema.jsonを参照。Policyはテナントに属し、不変revisionで公開される。`subjectType`はホスト登録のresource type、`action`は固定catalog（例 read/update）、roleも登録済みのみ。登録表はホストのcatalog（contracts/catalog.schema.json、ADR-012）としてpolicyと別にrevision/digestで固定し、compile時に照合する。`manage`、`all`、wildcard、任意JS、任意Mongo query、ネスト属性path、regexを入力ポリシーで許さない。条件はallの集合（AND）、複数ルールはOR。v1は `eq`（string/boolean/safe integerの同型比較）、`in`（同型の非空集合、有限）と `eqPrincipalId`（型string）のみ。条件なしは無条件の明示許可。未定義属性・null・型違反は当該操作全体のerror（短絡で隠さない）。ルールごとに評価対象となるprincipal kind/role/action/typeを先に限定し、その候補の全参照属性を検査する。異なるrole/actionの無関係な属性は要求しない。ただしresource attributesに存在する値はcatalogの型と常に照合し、未登録キーはerror。主体が持つ未登録roleは無視して件数だけ証跡に残す（権限は増えない）。判定の優先順位はcontracts/11 §1.2を正とする（ADR-013）。

- Mandatory constraints: policy tenant、principal tenant、resource tenantが一致、membership active、subject enabled、policy version supported、権限snapshot有効、action/resource登録済み。違反はdeny（データ欠落や無効な入力はerror）。複数の違反が同時にある場合のreasonCodeはcontracts/11 §1.2の順位で一意に決める。
- `mandatoryDenies`の候補ルールのいずれかが一致したらdeny。通常のallowでは上書き不可。roleは`roles`に含まれるいずれか。強制denyに全roleを適用したい場合、`roles: []`は`principalKinds`に含まれる全主体を意味する（allowでは空配列不可）。明示的なplatform cross-tenant adminは初期非対象。
- `grants`はallow-only。対象とactorに一致する条件を満たすgrantが1件以上あればallow。fieldの有無は単体認可に使わない。CASLには当該操作で適用するallow ruleを投影し、制限された条件を評価させる。mandatory denyの小さな条件照合は同じCASL providerの別allow-only ability（deny matchを問う）でも実現可能。どちらにせよ通常allowとdenyを同じ順序付きabilityへ混在させない。必須条件と全候補の事前属性検証はAccessKit側で担当する。provider未設定・例外・予期せぬ戻り値はerror。
- `fields`はgrantに付属する出力/入力許可フィールドの集合。単体allowの後、条件を満たしたgrantのfieldsの和集合を取得。field別mandatory restrictionを追加するときは全体とは別契約でdeny優先を定義する。v1の禁止フィールドはhostのregistered field catalogにある hard prohibition と protection policyの強制除外。未登録またはhard prohibited fieldは常に拒否。読み書きは別action。データ開示と更新の許可フィールドを混同しない。fieldsが空ならpayloadの項目は開示・変更不可、空bodyの認可をリソース存在の外部開示に使わない。
- `allow`の根拠はホスト側の現在の入力snapshotだけに有効。decisionはBearer capability/tokenではない。`deny`と`error`の外部向け説明は最小化する。

例: ownerは自分のTicketのtitle/statusをread、agentは同じtenantのTicketをread、restricted=trueの対象は全ロールでdeny。管理者の許可で強制禁止を上書きしない。fixtureはこの意味論を独立した期待値にする。

## 3. CASLアダプターの契約

- CASLが担うのは、候補抽出・属性検証・deny分離・field和集合をAccessKitが済ませた後の、flat scalarへの`eq`/`in`/`eqPrincipalId`照合である。この責務の薄さに依存コストが見合うかをG0で評価する（ADR-017）。テスト側には仕様から書いた参照matcherを置き、CASL providerとの差分試験のオラクルにする（製品コードには含めない）。
- CASLのnative rulesをそのまま外部APIへ公開しない。固定のPolicyをvalidate→compileして、上流公開APIの条件・subject・field modelへ変換する。`subject()`等の上流の実体subject識別を採用バージョンで確認する。`can(action, 'Ticket')`のような型だけの判定を個別データの最終認可に使わない。
- CASLの順序付きinverted rulesにmandatory制約を委譲しない（公式Define Rules参照）。候補ごとの条件一致・fieldの和集合の意味論をfixtureで比較。条件の欠落を上流の暗黙挙動に任せない。
- 未対応演算子、未知のfield、曖昧な型、条件変換失敗は拒否。無条件allowへの変換を禁止。Provider交換時は対応するschema/semantics versionの契約テストを通す。
- APIは`compilePolicy`（schema・semantic・catalog照合・provider変換）と`authorize(compiled, request)`に分離する（ADR-015）。compiled policyはactor属性に依存せず不変で、policy digest・catalog digest・provider versionをキーに上限付きでキャッシュ可能。hot pathの性能目標（08）はcompile済みの評価に対して測り、compileは別に測る。許可結果キャッシュはI1で禁止。以降の導入は失効期限とキー（tenant, subject, membership/authz version, resource version, action, policy digest, context, detector version）を含むADRが必要。

## 4. 公開と失効

ホストがdraftを管理し、schema validationとsemantic validation、権限のあるpublish、固定revisionの保存、canonical contentのdigest計算（標準cryptoを使用）、有効revisionのCAS切替、監査を行う。revisionとdigestの一意な組を保証し、同じID/revisionの上書き禁止。更新と権限失効のversion bumpは同一commit。authz epochは二層にする（ADR-016）。tenant policy epochはpolicy/catalogの公開・テナント全体設定の変更で進め、principal epochは当該主体のmembership/role/disable変更で進める。ホストは両者を合成したopaque値を`accessEpoch`として渡す。テナント単位だけにすると、無関係な利用者の読取・cursorまで頻繁に失効し再試行が失敗し続けるため。グループ変更など複数主体に及ぶ変更は影響主体のprincipal epochをまとめて進めるか、tenant policy epochを進める（同一transaction）。リソース属性変更はresource versionで検知。ID再発行、削除再作成でも旧versionを再使用しない。キャッシュ／cursor／非同期応答は新epochで破棄。

### 読取

ホストは一貫性あるsnapshotを取得し、認可、投影、必要なDLPを実行。返却直前にepoch・対象version・session有効性を照合し、変化した場合はバッファ破棄、原則1回まで新snapshotで再試行、なお不明なら拒否。取得と返却の間で権限が変わり得るため、この最終チェックは外部ネットワークの非同期処理の後にも必要。ネットワーク配送後の情報回収は不可能。最終チェック時点を読取の認可確定点として記録し、その後の不可避な配送窓を脅威モデルで明示。即時失効を文字通り保証しない。

### 更新

更新可能なfieldをallow-listで確認し、不明キーは無視せず要求全体を拒否。変更前snapshotで認可し、変更後の業務制約と必要な追加認可をホストが検証。tenant、id、owner、role、classification、versionの変更は一般updateから禁止し、別の管理コマンド。transaction内で現在のepochとresource version、権限を再検証して業務更新、operation result、監査outboxを同時確定。認可状態も同じDBの行ロック/CAS等で保護し、更新と失効の順序を一意にする。関連レコードを参照する条件は同じ整合性境界で保護。外部IdP失効がホストに同期されるまでの遅れは別保証。外部OSS writeはI2対象外。

## 5. 一覧・検索・ページング（I1必須）

単一resourceの判定で未許可行を返さないことと、一覧の総件数・cursor・集計から漏えいしないことは別問題。I1で参照ホスト（SQLite、後続PostgreSQL）向けの狭いquery planを作る。任意SQL変換はしない。tenant条件AND、登録済みカラムの等価/有限IN、複数grantのOR、mandatory denyの否定。role/principal参照は事前に定数へ解決。全条件fieldはDB上のNOT NULLか型/欠落意味論を明示し、NULLでNOTがunknownになる場合は適用不能として拒否する。識別子は登録表、値はparameter bind、任意SQL文字列の入力なし。unsupported planは一覧を拒否、無条件検索にはしない。

| API | 契約 |
|---|---|
| authorize | 1件の実体resourceに対する判定。操作を実行しない |
| authorizeMany | 任意・後続。上限付き入力、全件検証、denyを返却データへ混ぜない |
| planAccess | I1の制限された型付き計画。対応不可はunsupported/error、DB adapterが安全に適用 |

認可条件はWHERE・JOINでLIMIT、OFFSET、COUNT、sort、search、aggregateより前に適用。DB query結果も単体判定と照合し、不一致はwhole pageを拒否して内部検知。認可済み集合のキーセットpaging（固定sort、安定ID tie-break）を採用。cursorはopaqueなserver-side handle（初期）とし、tenant、principal、action、policy ref、epoch、filter/sort、position、有効期限をサーバーで束縛。別利用者・filter・失効・期限切れで拒否。total countは初期返さない。未許可行の件数やplaceholderを出さない。更新・削除による一覧の動的変化は固定snapshotを保証しないと明記し、必要ならhost transaction/snapshotで別対応。AccessKitの認可結果キャッシュでは解決しない。

## 6. 性質と境界

同じ固定入力・policy・semantics・provider versionなら同じ判定。純粋coreはDate.nowや乱数・ネットワークを呼ばない。時刻を必要とする期限確認はホストで確定し、入力の明示値として渡す。将来のReBAC、role継承、ABACの任意式は別version。業務ワークフロー基盤のルールは業務判定であり、認可の必要条件にはなっても単独では最終認可を代替しない。

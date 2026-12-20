# DOC-17 | v0.1の独立レビューの指摘と、直しの計画（2026-12-19 PO決定）

- 実施日: 2026-12-19 JST
- ブランチ: `doc/17-review-findings`（main `e7ed7bc`の上）
- 位置付け: [DOC-16](DOC-16-independent-review-plan.md) §3.6の3（記録）。独立レビューの指摘14件を、コードと実行で確かめ、直しのdeltaの計画とPOに決めてほしいことをまとめる
- 成果: 指摘ごとの確認の結果（§3）、直しの計画（§4）、POに決めてほしいこと（§5）。2026-12-19、POは§5の1〜3を提案どおりに決めた（§5.1）。レビューの本文（[`docs/review/v0.1-independent-review-report.md`](../review/v0.1-independent-review-report.md)）
- しなかったこと: 製品のコード・契約・ADRは変えていない。G1-03dの記録の誤り（R-14の4）だけを直した（§3.3）

## 1. レビューの条件

| 項目 | 内容 |
|---|---|
| レビュアー | Antigravity CLI 1.6.0、モデル`gemini-4-neon-xhigh`（effort xhigh）、新しいproject。実装の会話は渡していない（DOC-16 §4.1の1） |
| 対象 | main `e7ed7bc`のclone（scratchpadに置いた。remoteを外した）。依存は`pnpm install --frozen-lockfile --ignore-scripts`で入れた |
| 指示 | [`docs/review/v0.1-independent-review.md`](../review/v0.1-independent-review.md)を読んで従うこと。報告は答えとして返す（ファイルに書かない） |
| 許したコマンド | 読取り（`git log`・`show`・`diff`・`status`・`ls-files`・`grep`、`ls`・`cat`・`grep`・`find`など）、`pnpm test`と検査の各script、`node`・`node --test` |
| 拒んだコマンド | `git push`・`commit`・`remote`・`config`、`gh`、`curl`・`wget`、`docker`、`ssh`、publish、`test:postgres`とPostgreSQLの計測、欠陥注入、`sudo`、`rm -rf` |
| 時間 | 約30分（レビュアーの報告） |
| 終わった後 | cloneは`e7ed7bc`のまま、変更も追跡外のファイルもremoteもない（`git status --porcelain`で確かめた） |

- レビュアーは`typecheck`・`check:generated`・`check:boundaries`をpassさせ、試験735/735、MANIFEST 29/29を確かめた。最初の`pnpm test`は、そのCLIのsandboxがloopbackの接続を止めたため、検査と`node --test`を分けて実行したとのことである。
- **本文:** 手元の絶対パスを含まないので、受け取ったまま`docs/review/v0.1-independent-review-report.md`にコミットした（DOC-16 §3.6の3）。

## 2. 要約

| 重要度（レビュアー） | 件数 | 確かめた結果 |
|---|---:|---|
| P0 | 0 | — |
| P1 | 5（R-01〜R-05） | 5件とも確かめた（R-01〜R-03は実行、R-04・R-05はコードと契約）。重要度はR-04だけ見立てが違う（§3.1） |
| P2 | 8（R-06〜R-13） | 確かめた。ただしR-12の3は欠陥ではない（§3.2） |
| P3 | 1（R-14） | 確かめた。4はこのdeltaで直した |

**総評（レビュアー）:** core・provider-casl・protector-json・enforcementの設計の規律は高く、tenantの越境・mandatory denyの迂回・未封印の配送は見つからなかった。指摘は、部品の継ぎ目（書込みの順序、upstreamの写像、DLPの前処理、旧入口）に集まっている。

## 3. 指摘と、確かめたこと

「実行」はscratchpadのscript（main `e7ed7bc`のコード）で再現したもの、「コード」はコードと契約を読んで確かめたもの。

### 3.1 P1

| ID | 指摘 | 確かめたこと | 確かめ方 | 重要度の見立て |
|---|---|---|---|---|
| R-01 | PATCHの`validate`の拒否が、決定がまだ立つかを確かめずに400を返す。AccessKitが許しホストの認可が拒む行で、存在が分かる | 参照ホストのProject（`openProjectMembershipAuthorization`）。`u-lead`が非公開の`p-04`（AccessKitは許し、ホストは拒む。GETは404）にpatchの外れた項目を送ると**400**、ない行`p-none`は**404**。facadeの`writeRoute`も`r.stage === 'validate'`で無条件に400（`packages/facade/src/write.ts`の拒否の表）、旧入口も同じ（`examples/reference-host/src/host.mjs`）。DLPの段（`dlp_input`）だけが、決定がまだ立つかを確かめている | 実行・コード | P1（同意。06 S05、INV-14、AND合成） |
| R-02 | 書込みの取引が、epochと権限の再確認より先に`expectedVersion`を比べ、見えない行のversionを列挙できる | 同じ`p-04`（version 5）に、正しいpatchで`expectedVersion` 1・4・6は**409**、5だけ**404**。ない行は404。`examples/reference-host/src/write.mjs`と`packages/plan-kysely/test/pg-host.mjs`の順は「receipt → `expectedVersion`の比較 → epoch → 行のversion → 権限」。facadeは`version_conflict`を、`operation_conflict`と違い`visible()`を聞かずに409にする | 実行・コード | P1（同意） |
| R-03 | `dlp-secretlint`の写し（非ASCIIの文字を空白にする）が、非ASCIIの文字を含むDBの接続文字列の検出を壊す | `postgres://admin:秘密pass123@…`・`postgres://管理者:…`・`postgres://admin:sécret…`は、生の`@secretlint/core` 14.1.0（同じルール）では各1件、`secretlintDetector()`では**0件**。ASCIIだけのものと、日本語の後に続くものは1件 | 実行 | P1（同意。D2-02d §9の「見つける量が増える方向の変化だけ」は誤り） |
| R-04 | 参照ホストの`upstreamTicketOf`が、型の違う属性・fieldを黙って落とし、`INVALID_INPUT`（INV-05）・`INVALID_SOURCE`（INV-09、D02）の全体拒否を迂回する | `examples/reference-host/src/upstream.mjs`は、型の合う属性・fieldだけを写す（文書にもそう書いた）。契約11 §1.1は「登録済み属性の型違反（存在する値）は、適用候補か否かにかかわらず`error / INVALID_INPUT`」、欠落は「参照する場合のみ」。写像が前者を後者に変えるので、条件が参照しない属性の型違反は許可になり、型の違うfieldは欠けたまま配送される | コード・契約 | **P2を提案**。参照ホストの写像（公開しない）で、許されないfieldの漏えいはない。ただし、ホストが手本にする箇所なので、facadeの文書にも書く |
| R-05 | facadeの`upstreamLoad`が、呼ぶ前の計画で`STALE_CONTEXT`を素通しするため、失効・別tenant・grantなしの主体でもupstreamを呼ぶ | `packages/facade/src/read.ts`は`plan.status === 'deny' && plan.reasonCode === 'STALE_CONTEXT'`を呼出しに進める。契約11 §1.2は`STALE_CONTEXT`（順位4）をtenant（5）・active（6）・grant（9）より先に置くので、それらの拒否が隠れる。既存の試験`a stale epoch is not refused before the call`も、主体を更新する前にupstreamを1回呼ぶ。ADR-060 §5の「呼ぶ前の拒否」と06 §3（「upstreamに進まない」）に、staleの例外はない | コード・契約・既存の試験 | P1（同意。必須の検査の迂回。データの漏えいはない） |

### 3.2 P2

| ID | 指摘 | 確かめたこと（コード） | 見立て |
|---|---|---|---|
| R-06 | 旧入口（一覧・receipt・PAP、ProjectのGET・PATCH）が、Gatewayと同じHTTP・本文・DLPの保護を持たない | `host.mjs`に`content-encoding`の検査がない。`decodeURIComponent`でpathの段を解く。本文のchunkの数・同時数の上限がない。一覧は行ごとに`enforceRead`を呼び、DLPの予算（64 KiB）が行ごとに戻る（DOC-11 §6・I3-04d §8の宿題） | 確かめた。参照ホスト（公開しない）の旧入口 |
| R-07 | `plan-kysely/list`が、NULLのversionを`"null"`として通す。`checkListResource`がNULLを許す列・fieldの型・1 MiBのページを確かめない | `list.ts`は`String(row[versionColumn])`、`checkListResource`は`column_name`と`data_type`だけを読む（`is_nullable`を見ない） | 確かめた。製品のパッケージ |
| R-08 | `audit/retraced`が、既定で平文の`http://`を許し、`validateAuditEvent`を通さずに送る | `BASE_URL`は`https?://`、`retraced.ts`に`validateAuditEvent`の呼出しがない（outboxの経路は確かめる: `audit-kysely`の`enqueueAuditEvent`と送る前、参照ホストの`audit.mjs`の送る前。sinkを直接呼べば通る） | 確かめた。製品のパッケージ |
| R-09 | `audit-kysely`の`deliverOnce`が、abort済みのsignalでもclaim（`attempts + 1`）とsinkの呼出しをする | `deliverOnce`は`signal.aborted`を見ずに`claimNext`を呼ぶ | 確かめた。製品のパッケージ |
| R-10 | `identity-jose`の`createKeySet`が、先頭を0で埋めた弱いRSAの鍵を2048 bit以上として受ける | `keys.ts`はbase64urlのbytes数×8で数え、先頭の0を除かない。署名の検証はjoseが拒む（レビュアーの実行）ので偽造には至らないが、弱い鍵だけのJWKSが既存の鍵を置き換え得る | 確かめた。製品のパッケージ |
| R-11 | Gatewayが、本文を読む前の401・404・405・503・400（query）に`Connection: close`を付けない | `index.ts`の`CLOSE`は、本文とヘッダーの検査（415・413・400・503）だけ | 確かめた。製品のパッケージ |
| R-12 | 公開APIの安全の引数が省略でき、契約どうしに小さな違いがある | 1: `enforcement`の`finalCheck`は省略できる（省略すれば決定のまま配送）。2: facadeの`confirm`は省略できる（DLPの503・400が404になる）。4: `compilePolicy`はcatalogのbytesの上限を持たない。5: `plan-kysely/cursor`は`policyRevision >= 0`を許す（契約は1以上）。**3（`ANSWER_STATUSES`に412・422・428が残る）は欠陥ではない:** それはGatewayがhandlerに許す閉じた一覧（ADR-059「G1-02bで具体化したこと」）で、DOC-15は`writeRoute`の答えだけを決め、一覧は変えていない | 確かめた（3を除く）。1・2は設計の選択の見直し、4・5は小さな直し |
| R-13 | 検査の仕組みの盲点 | `check-boundaries`の時計の検査は`new Date(`と`Date.now`だけ（`Date()`は通る）。`clearedTimerIn`はファイルに`clearTimeout(`の文字があるかだけを見る。欠陥注入はD2-02d・I3-02a以降だけで、CIでは流さない。CIは`eval:dlp`とSBOMとlockfileの一致を確かめない。`package:check`はlicenseを許す集合で落とさない。`jwks.ts`の`bodyOf`はchunkの数の上限がなく、`reader.read()`を締切と競争させない（Nodeのfetchは締切で本文を止めるが、注入したfetchが止めなければ取得が終わらない） | 確かめた。DOC-09 M-3の残りを含む |

### 3.3 P3

| ID | 指摘 | 確かめたこと |
|---|---|---|
| R-14 | 文書と配布の記述のずれ | 1: `docs/adr/README.md`のADR-052の行は`1+secretlint.14.1.0`のまま（実装は`2+…`）。2: ADR-048はproposedのまま、`retracedTargetIdOf`は実装済み（DOC-09 M-5）。3: ルートの`README.md`は4パッケージだけ（DOC-09 M-5）。**4: G1-03dの記録§5.1の結果の欄が、34件とも`検出（undefined）`だった。** 結果のJSONの項目名（`stage`）を取り違えたもので、このdeltaでG1-03eの再実行（同じコード）の`stage`で書き直し、追記を付けた（facade.testとhost.test）。5: ルートに`NOTICE`がない（DOC-12 §4の3）。6: SBOMで、参照ホストだけが使う`@hono/node-server`がruntime（`scope`なし）に入り、`plan-kysely`・`audit-kysely`に`excluded`が付く（G1-03e §4に注記した）。 |

### 3.4 記録との食い違い（レビュアーの§5）

- D2-02d §9: R-03のとおり誤り。直しのdeltaで記録に追記する。
- G1-03d §5.1: R-14の4。このdeltaで直した。
- I3-04d §8（一覧のページの1 MiBは「G1-03で層かGatewayが数える」）: 一覧はGatewayに移していないので、まだ誰も数えていない（R-07の関連）。
- G1-03c §3.6（「JSONの型が合うものだけを使う」）: R-04。
- `docs/adr/README.md`のADR-052: R-14の1。
- 一致したもの（レビュアー）: G1-03eの試験の件数（735、G1の部分152）、欠陥注入の一覧（25、439と同値8）、SBOM（56 components）、MANIFEST（29）。

## 4. 直しの計画

### 4.1 P1（v0.1の前に直す。DOC-16 §3.6の4・5）

各deltaで、試験と欠陥注入の一覧を足す。直しの後、同じレビュアーに差分だけを見てもらい、POが解消を確かめる。

| delta（案） | 指摘 | 直すこと |
|---|---|---|
| RV-01 | R-01・R-02 | facadeの`writeRoute`: `validate`の拒否と`version_conflict`も、DLPの段と同じく、決定がまだ立つ（`confirm`）か見せてよい（`visible`）ときだけ400・409、それ以外は404。参照ホスト（旧入口の`host.mjs`、`write.mjs`）と`pg-host.mjs`の取引の順を「receipt → epoch → 行（なければ`denied`）→ 権限 → `expectedVersion`と行のversion → 業務の規則」に改める |
| RV-02 | R-05 | facadeの`upstreamLoad`: 呼ぶ前の計画が`STALE_CONTEXT`なら、upstreamを呼ぶ前に`refreshPrincipal`で主体を更新して計画し直し、`ok`のときだけ呼ぶ（更新できなければ404）。ADR-060 §5の「G1-0Xで実装したこと」に書く |
| RV-03 | R-03 | `dlp-secretlint`: 原文と写しの両方をlintし、範囲の和をとる。`SECRETLINT_DETECTOR_VERSION`を`3+secretlint.14.1.0`に上げる。D2-02dの記録と、ADR-052に追記する |
| RV-04 | R-04（POがP1とすれば。P2でも直すことを提案） | 参照ホストの`upstreamTicketOf`: 型の違う属性・fieldを落とさずにそのまま渡す（authorizeとprojectionが拒む）。facadeの`upstreamLoad`の文書に、`toLoaded`は型の違う値を落とさないことを書く |

順は、RV-01、RV-02、RV-03、RV-04を提案する（重さと、facadeを続けて触ること）。

### 4.2 P2・P3（1件ずつPOが決める。DOC-16 §4.1の5）

| ID | 提案 | 理由 |
|---|---|---|
| R-06 | release noteの制限として書く（旧入口に残る項目を具体的に） | 参照ホストは公開しない。一覧・receipt・PAPのGatewayへの移行はv0.1の後（G1-03e §7の5） |
| R-07 | 直す（RV-05: `checkListResource`がversionの列の`NOT NULL`を求め、行のNULLのversionを拒む。R-12の5も一緒に） | 製品のパッケージで、小さい。1 MiBのページはrelease noteに書く |
| R-08 | 直す（RV-06: 既定は`https:`、`http:`は明示の選択。`deliver`の入口で`validateAuditEvent`） | 製品のパッケージで、小さい |
| R-09 | 直す（RV-06に含める: abort済みならclaimもsinkも呼ばない） | 同上 |
| R-10 | 直す（RV-07: RSAの`n`の先頭の0を拒むか、実効のbit長で数える。R-13の`jwks.ts`の`bodyOf`も一緒に） | 製品のパッケージで、小さい |
| R-11 | 直す（RV-08: 本文のある要求を本文を読む前に断るすべての答えに`Connection: close`） | 製品のパッケージで、小さい |
| R-12 | 5は直す（RV-05）。3は対応しない（欠陥ではない）。1・2・4はrelease noteの「誤りやすい使い方」に書き、型で強制するかはv0.1の後に決める | 1・2は公開APIの形を変える |
| R-13 | `jwks.ts`は直す（RV-07）。他（`Date()`、timerの検査、欠陥注入とSBOMのCI、licenseの集合）はCI-03に回す | 検査の仕組みの改善で、v0.1の振る舞いは変えない |
| R-14 | 1・3はREADMEの更新（リリースの準備のDOCのdelta）、2はADR-048のPO決定、4は直した、5はNOTICEのdelta、6はSBOMの作り方の見直し（製品のパッケージに絞る）をNOTICEと一緒に | リリースの準備（DOC-12 §4の3）に入っている |

## 5. POに決めてほしいこと

1. **R-04の重要度:** P1（レビュアー）か、P2（確かめた側の提案）か。どちらでも直すことを提案する（RV-04）。
2. **P1の直しの計画:** §4.1のRV-01〜RV-04と、その順。
3. **P2・P3の扱い:** §4.2の各行（直す／release note／後へ回す）。直すものをRV-05〜RV-08のdeltaにまとめること。

### 5.1 決定（2026-12-19、PO）

POは、1〜3をすべて提案どおりに決めた。

| # | 事項 | 決定 |
|---|---|---|
| 1 | R-04の重要度 | P2。直す（RV-04） |
| 2 | P1の直し | RV-01（R-01・R-02）、RV-02（R-05）、RV-03（R-03）、RV-04（R-04）を、この順に行う。RV-01〜RV-03（P1）の後は、同じレビュアーに差分を見てもらい、POが解消を確かめる |
| 3 | P2・P3の扱い | §4.2のとおり。直すもの: RV-05（R-07、R-12の5）、RV-06（R-08・R-09）、RV-07（R-10、R-13の`jwks.ts`）、RV-08（R-11）。release noteに書くもの: R-06、R-07の1 MiBのページ、R-12の1・2・4。CI-03に回すもの: R-13の残り。対応しないもの: R-12の3。R-14は§4.2のとおりリリースの準備で扱う（4は直した） |

v0.1の前に行う直しは、RV-01〜RV-08の8つのdeltaである。再確認をレビュアーに頼むのは、P1の直し（RV-01〜RV-03）だけである（DOC-16 §4.1の4）。RV-04はP2になったので、他のP2と同じく再確認を頼まない。

### 5.2 P1の解消の確認（PO）

| 指摘 | delta | レビュアーの再確認 | POの確認 |
|---|---|---|---|
| R-01・R-02 | RV-01（[記録](RV-01-write-oracles.md)） | 2回。1回目で「解消」、その直しの指摘N-01〜N-03（P2・P2・P3）をRV-01で直し、2回目でN-01〜N-03「解消」、R-01・R-02「解消のまま」（M-01、P3は直した） | 2026-12-20、解消で確定 |
| R-05 | RV-02（[記録](RV-02-upstream-stale.md)） | 1回。R-05「解消」、新しい指摘M-01〜M-03（P3）はRV-02で直した（P3なので再確認は頼まない） | 2026-12-20、解消で確定 |
| R-03 | RV-03（[記録](RV-03-secretlint-non-ascii.md)） | 1回。R-03「解消」、新しい指摘M-01〜M-03（P3）はRV-03で直した（P3なので再確認は頼まない） | 2026-12-20、解消で確定 |

## 6. 確かめたこと（このdelta）

- R-01・R-02: 参照ホスト（SQLite、Project、`openProjectMembershipAuthorization`）を立て、実loopback HTTPで再現した（§3.1の値）。
- R-03: `secretlintDetector()`（build済みの`packages/dlp-secretlint`）と、生の`@secretlint/core` 14.1.0の`database-connection-string`のルールを、同じ5つの文字列で比べた。
- R-04・R-05、P2・P3: 該当のコード・契約11 §1.1・§1.2・ADR-060 §5・06 §3を読んだ。R-05は既存の試験の期待（upstreamを1回呼ぶ）も見た。
- 再現のscriptは、リポジトリの外（scratchpad）に置いた。リポジトリのファイルは変えていない（G1-03dの記録の直しを除く）。
- `git diff --check`は問題なし、MANIFESTは29件OK、`pnpm test`は735/735 pass（製品のコードは変えていない）。

## 7. 次

- RV-01から順に、直しのdelta（§5.1）。RV-01〜RV-03の後は、同じレビュアーに差分を見てもらう（DOC-16 §4.1の4）。
- RV-05〜RV-08。その後、release note・NOTICE・READMEなどのリリースの準備（DOC-12 §4の3）。

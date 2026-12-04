# E1-01 | Enforcement composition

- 実施日: 2026-12-04 JST
- ブランチ: `e1/01-enforcement-composition`（main `82a2d6c`の上）
- 受入: E01（検査と配送の同一性: 保護済みbytes以外を返さない）
- 範囲（backlog）: 順序・protected bytes
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0、TypeScript 6.0.3、fast-check 4.10.3、Ajv 8.20.0（試験のみ）、esbuild 0.28.2

## 1. 変更範囲

| 対象 | 内容 |
|---|---|
| `packages/enforcement/`（新規、`@accesskit/enforcement`、private） | `enforceRead`・`enforceWrite`と、`ENFORCEMENT_REASON_CODES`。peerはcoreとprotector-json。runtimeの依存は0 |
| `src/common.ts` | 判定（`authorizeAs`）、STALE_CONTEXTの1回の再試行（`withStaleRetry`）、判定と`protectRead`の同期の合成（`decideAndSeal`）、最終チェック、loadの結果の読取り（1回だけ読む） |
| `src/read.ts`・`src/write.ts` | 04 §4の順序（ADR-028） |
| 参照ホスト | GETを`enforceRead`に置き換えた。ログのfieldを`result`・`stage`・`reasonCode`・`staleRetry`・`protection`にした（`outcome`を削除） |
| `scripts/check-boundaries.mjs`・`package-check.mjs`、`test/consumer/` | enforcementの境界（coreとprotector-jsonだけ）、tarball、bundle、consumerの実行・型 |
| 試験 | `packages/enforcement/test/read.test.mjs`（8件）・`write.test.mjs`（6件）、`test/property/enforcement.property.test.mjs`（2件）。参照ホストの試験を、ログのfieldに合わせた |
| ADR | ADR-028（proposed）を追加した。一覧とREADMEを更新した |

## 2. 仕様（ADR-028）

| 関数 | 順序 | 結果 |
|---|---|---|
| `enforceRead` | load → authorize（STALE_CONTEXTは1回だけ再試行） → protect（`protectRead`） → final_check → deliver | `deliver`（`ProtectedResponse`だけ）か、`refused`（段階・理由） |
| `enforceWrite` | load → authorize → validate（`validateWrite`） → commit（検証済みの`changes`と`target`だけ） → response（任意。commitした後のresourceを再認可して封印、最終チェック） | `refused`（commitは呼んでいない）、`rejected`、`commit_unknown`、`committed`（`response`か`responseRefused`） |

- 判定と`protectRead`・`validateWrite`は、awaitを挟まない1つの同期の処理で行う。
- 拒否した段階より後のcallbackは呼ばない。
- 例外は投げない。callbackの例外は、その段階の`HOST_ERROR`になる。commitの例外だけは`commit_unknown`になる。
- commitしたかは、結果の`status`だけで決める。`status`が`committed`なら、その後の失敗（`after`・`respond`・`protection`のgetterの例外を含む）は、`committed`の`responseRefused`になる（PRレビューの指摘で修正）。

## 3. 検証

`pnpm test`: **211 tests / pass 211 / fail 0**（D1-03の195件に16件を加えた）。

| 受入 | 主な試験 |
|---|---|
| E01（read） | 単体: `deliver`のbytesは、同じ行と同じ判定で`protectRead`が作るbytesと同じ。結果のキーは`status`・`response`・`staleRetry`だけ。最終チェックの中で行の値を書き換えても、bytesは変わらない。maskのprofileでは、bytesにmaskが入り、値は入らない |
| E01（拒否） | 単体: 行なし・例外・別の行・形の違い（`NOT_FOUND`・`HOST_ERROR`・`RESOURCE_MISMATCH`）、必須拒否・grantなし・別tenant、block・別のpolicyのprofile・型違反・catalog外の列、最終チェックの`false`・`1`・例外。どれも、後の段階のcallbackを呼ばず、結果に値（`NOTE-SECRET`など）を含まない |
| STALE_CONTEXT | 単体: 更新したprincipalで1回だけ判定し直す。なおstaleなら拒否し、2回目の更新はしない。更新したprincipalが権限を失っていれば拒否する。更新なし・callbackなし・例外も確かめた。staleでなければ、更新を呼ばない |
| E01・D04（write） | 単体: commitは1回だけで、受け取るのは`target`（type・id・tenantId・version・action）とfreezeした`changes`だけ（入力とは別のobject、`-0`は`0`）。load・判定・検証の失敗（未知・必須禁止・grantなし・型違反・空、readの許可、別のwrite action）では、commitを呼ばない |
| commitの結果 | 単体: 拒否は`rejected`。例外・reject・未知のstatus・`undefined`・getterの例外は`commit_unknown`。どれも封印しない |
| 応答の再認可 | 単体: readのgrantがないemployeeは、commitはするが応答は`responseRefused`（`authorize`）。commitした後のresourceが別tenantなら`TENANT_MISMATCH`。commitした後のresourceがない・別のid・型違反・最終チェックの失敗も、commitを取り消さずに応答だけを出さない。`after`・`respond`・`protection`のgetterが例外を投げても、`committed`のまま応答だけを出さない（`load`・`HOST_ERROR`）。応答のplanがなければ、`after`は読まない |
| E01（モデル） | property（read）: policy・request・profile・行の値に、ホストの振舞いをランダムに組み合わせた。振舞いは、loadの4通り、staleかどうか、更新の5通り、最終チェックの5通り（行の書換えを含む）。結果を、合成の順序の独立のモデルと比べた。`deliver`のbytesはモデルの`protectRead`と同じで、拒否の段階と理由も一致する。結果（`response`以外）には、生成した値の印（`VALUE-`）が現れない。loadは最初に1回、更新は1回まで。最終チェックは、封印した後にだけ呼ぶ |
| E01・D04（モデル） | property（write）: 主体・action・loadの4通り・stale・更新・commitの5通り（`after`のgetterの例外を含む）・応答・最終チェックと、入力をランダムに作った。commitは、モデルが検証に通した場合だけ1回呼ばれ、受け取る`target`・`changes`はモデルと同じ。結果と、応答のbytesも一致する |
| 参照ホスト | 既存の11件（200の本文は確定bytes、mask・block、STALE_CONTEXTの再試行、投影の失敗の404、ログ）が、`enforceRead`の上でも通る |

property試験（既定2,000件）の生成の分布は、readでは5つの結果（deliverと4つの段階）が各2%以上、writeでは7つの結果が各1%以上であることを、試験の中で確かめた。`AK_RUNS=20000`（約8秒）、`AK_SEED=7`（2,000件・20,000件）でも全件成功した。

## 4. 実tarball consumer（Q03）

`pnpm run package:check`: **ok**。

- **tarball:** enforcementは10ファイル、5,636 bytes。dependencyは0、peerはcoreとprotector-json（runtimeでimportする）。
- **consumer:**
  - F01〜F32のreadのallow 7件を、installした`enforceRead`で通した。7件とも`deliver`で、bytesは`protectRead`のbytesと同じだった（3つのpackageが、coreとprotector-jsonの1つのinstanceを共有していることの確認）。
  - updateのallow 1件を`enforceWrite`で通し、commitが検証済みの`changes`だけを受け取ることを確かめた。
- **型:** `deliver`以外に`response`がないこと、`committed`以外に`response`がないこと、ReadPlanに`protection`が必須であることを、公開した`.d.ts`で確かめた。
- **bundle（esbuild、neutral、minify、gzip -9）:**

| bundle | 内容 | bytes | gzip | 予算 |
|---|---|---:|---:|---|
| enforcement | enforcement + protector-json + core | 17,869 | 5,691 | — |
| json-protection-profile | core + provider-casl + protector-json + enforcement | 98,693 | 21,121 | 100 KiB（暫定。08 §2の「AuthZ+projection+redact+enforcement累積」） |

## 5. 試験が欠陥を検出すること

common・read・writeに、29通りの欠陥を1つずつ入れた。enforcementの試験（property試験は300件）と参照ホストの試験を実行すると、**29通りすべてで失敗した**。

PRレビューの指摘（`after`のgetterの例外が`commit_unknown`になる、`respond`のgetterの例外が外に出る）の修正では、修正前の`write.ts`に戻すと、追加した単体試験とproperty試験（300件）が失敗することも確かめた。

| 区分 | 欠陥 |
|---|---|
| load（4通り） | 行なしを別の行として扱う、typeを見ない、idを見ない、値の形を見ない |
| STALE_CONTEXT（5通り） | どのdenyでも再試行する、更新したprincipalを使わない、更新したepochを使わない、更新がないときに再試行を記録しない、`staleRetry`を報告しない |
| 最終チェック（4通り） | 呼ばない、truthyで通す、awaitしない、例外で配送する |
| readの結果（4通り） | protectの拒否をauthorizeとして返す、host errorを常にloadとして返す、`deliver`・`refused`をfreezeしない |
| write（12通り） | 検証に失敗してもcommitする、commitに生の入力を渡す、targetのactionを常にupdateにする、loadの行を照合しない、commitの例外をcommittedにする、拒否を未知にする、未知のstatusをcommittedにする、応答を古いprincipalで判定する、commitした後のresourceのidを照合しない、応答の最終チェックを呼ばない、応答の計画がないのに`responseRefused`を付ける、commandをfreezeしない |

最初の実行では、2通りを直した。

- **targetのaction:** 「readのactionのときだけupdateにする」変異は、bindingがreadの判定を先に拒否するため、等価だった。「常にupdateにする」に直し、escalateの場合で検出した。
- **loadの照合:** 最初の変異はbuildできなかった。型の合う形に直した。

## 6. 性能

使い捨てのscriptで計測した。

- **入力:** typedのcatalogで、agentのread（priorityをremoveするprofile、多バイト文字の値）。確定bytesは12,475 bytes。writeは、2 fieldの入力（多バイト文字のtitle）で、commitは即座に`committed`を返す。
- **方法:** callbackはasync。2,000回のwarmupの後、20,000回を測った。2回実行した。

| 実行 | 関数 | p50 | p95 | p99 | max |
|---|---|---:|---:|---:|---:|
| 1 | `enforceRead`（+ `copyBytes()`） | 0.0537 ms | 0.0606 ms | 0.0986 ms | 0.3930 ms |
| 2 | `enforceRead`（+ `copyBytes()`） | 0.0537 ms | 0.0642 ms | 0.0999 ms | 0.1692 ms |
| 1 | `enforceWrite` | 0.0113 ms | 0.0127 ms | 0.0166 ms | 0.5156 ms |
| 2 | `enforceWrite` | 0.0114 ms | 0.0128 ms | 0.0161 ms | 0.5467 ms |

- `protectRead`だけの場合（D1-02、約10 KiBでp95 0.056 ms）と比べると、合成とawaitの分は小さい。
- 08 §2の投影の予算（10 KiB、p95 2 ms）の中にある。
- ホストのDB・ネットワークの時間は含まない。開発機の値なので、本番環境へ一般化しない。

## 7. 後続Issueへの引継ぎ

| # | 事項 | 反映先 |
|---|---|---|
| 1 | 世代・AbortSignal・deadlineを、planに加える。load・更新・commit・最終チェックの前後で検査し、遅れて届いた結果を採用しない。再入でも、確定した結果を上書きしない | E1-02（E02、E04） |
| 2 | 各段階の結果（段階、reasonCode、`staleRetry`、保護の結果）から、監査evidenceとMetricsPortの指標を出す。原文・ID・属性値は出さない。送出の失敗は結果に影響させない | E1-03（E03、E05、ADR-018） |
| 3 | 参照ホストのログは、`outcome`（deny・error）を失った。`stage`が`authorize`のとき、denyとerrorを区別するには、decisionのoutcomeが要る | E1-03で、evidenceにoutcomeを含めるかを決める |
| 4 | writeのrouteと、その応答の規則（`refused`・`rejected`・`commit_unknown`のHTTP status、ADR-023との整合） | I1（参照ホストのwrite）。D1-03の引継ぎ#5もここで閉じる |
| 5 | 入力・出力のDLP（04 §4のD・G）は、`decideAndSeal`の前後に入る | D2-01 |

GitHubのIssueは作成していない（外部サービスへの書込みは、POの指示があるときだけ行う）。

## 8. 依存差分

- 外部依存の追加はない。
- lockfileの差分は、workspaceのpackage（`packages/enforcement`）のimporterと、rootと参照ホストからのworkspace linkだけである。
- `pnpm install --offline`は、ADR-019の設定（esbuildのlifecycle scriptを実行しない）で`ERR_PNPM_IGNORED_BUILDS`を表示するが、workspace linkは作られる。これは既存の設定のとおりである。

## 9. 安全上の残余リスク・未検証

- **ホストのcallbackは信頼する:** `load`が判定用のsnapshotと違う行の値を返すことは、SDKでは分からない（ADR-025の前提）。typeとidは照合し、tenantとversionは`protectRead`がdecisionと照合する。
- **同じ同期の処理の前提:** 判定と`protectRead`の間にawaitはない。しかし、ホストが別のthreadやSharedArrayBufferで値を書き換えることは防がない（同一プロセスのcodeは信頼する前提）。
- **最終チェックの中身:** epoch・version・sessionの何を照合するかは、ホストが決める。SDKは位置だけを決める。
- **commit_unknown:** ホストがoperation resultを照会する仕組みは、I1で作る。
- **ADR-028はproposed:** 採否はPOが決める。

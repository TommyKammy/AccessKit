# RV-02 | upstreamを読込みにする読取りは、古いepochでも拒まれる主体のためにupstreamを呼ばない（DOC-17 R-05）

- 実施日: 2026-12-20 JST（§8の再確認と、その指摘の直しを含む）
- ブランチ: `fix/rv-02-upstream-stale`（main `eca9c7a`の上）
- 位置付け: [DOC-17](DOC-17-review-findings.md) §5.1の決定の、P1の直しの2つめ（R-05）。直しの後、独立レビューのレビュアーに差分を見てもらう（DOC-16 §4.1の4）
- 関係: ADR-060 §5と「RV-02で改めたこと」、06 S24、G04、INV-07（失効・古いepoch・activeでない主体の拒否）、INV-09・INV-10、INV-11（最終の検査）
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0、TypeScript 6.0.3、Docker Engine 28.4.0、PostgreSQL 17（digest固定）

## 1. 問題

独立レビュー（[報告](../review/v0.1-independent-review-report.md)）のR-05。DOC-17 §3.1で再現した。

- facadeの`readRoute`は、upstreamを読込みにするとき（`upstreamLoad`）、呼ぶ前に`planAccess`で計画し、`ok`でなければ呼ばずに404にする（ADR-060 §5、S24）。ただし`deny`の`STALE_CONTEXT`だけは素通しにして、`enforceRead`の更新ともう1度の決定に任せていた。
- `planAccess`は`STALE_CONTEXT`を、tenant・active・grantの検査より先に返す（contracts/11 §1.2の順）。手元のepochが古いと、失効した主体、別tenantの主体、grantのない主体でも`STALE_CONTEXT`になり、upstreamを呼んだ。拒否は、呼んだ後の`authorize`で更新した主体に対して起きた。
- 答えは404のままだが、拒まれるべき主体の要求がupstreamに届いた（S24）。upstreamが失敗すれば、答えは404でなく503になった。

## 2. 変更範囲

| ファイル | 中身 |
|---|---|
| `packages/facade/src/read.ts` | upstreamの読取りは、`enforceRead`の前に1回計画し、`STALE_CONTEXT`ならsetupの`refreshPrincipal`で主体を更新する。その主体で`enforceRead`を始め、読込みの中の計画は`ok`のときだけupstreamを呼ぶ（`STALE_CONTEXT`も拒否）。更新の答えを確かめ、要求のsignalの下で待つ`subjectOf`（§8のM-01・M-02）。冒頭の説明 |
| `packages/facade/test/read.test.mjs` | 試験1件を書き換え、4件を追加（§4。3件は§8のM-01・M-03） |
| `examples/reference-host/test/upstream.test.mjs` | 試験1件を追加（§4）。directoryの`snapshotOf`の後に1回だけ処理を挟む口（試験のためのProxy） |
| `scripts/faults/RV-02.mjs`（新規）、`scripts/faults/G1-03c.mjs`、`test/scripts/fault-injection.test.mjs` | 欠陥注入の一覧（§5）。G1-03cの1件は、置換の元の文を新しいコードに合わせた |
| `docs/adr/ADR-060-composed-routes-and-upstream.md`、`docs/adr/README.md` | ADR-060の「RV-02で改めたこと」とG1-03cの節の注記、060の行の証跡 |
| `docs/review/RV-02-recheck-report.md`（新規） | レビュアーの再確認の報告（§8）。受け取ったまま |

契約（contracts/11）、statusの集合、公開の型（`ReadSetup`・`ReadOutcome`・`UpstreamUse`）は変えていない。ホスト自身の読込み（`load`が関数）は変えていない。

## 3. 実装

| 呼ぶ前の計画 | 前 | 後 |
|---|---|---|
| `ok` | 呼ぶ | 呼ぶ |
| `deny`の`STALE_CONTEXT` | 呼ぶ（拒否は呼んだ後） | `refreshPrincipal`で主体を更新して計画し直す。`ok`なら呼ぶ。他は呼ばずに404 |
| 他の`deny`・`error` | 呼ばずに404 | 変えていない |

- **更新の場所:** `readRoute`は、upstreamの読取りで`refreshPrincipal`があるときだけ、`enforceRead`の前に1回`planAccess`を呼ぶ。`STALE_CONTEXT`なら`refreshPrincipal({ signal })`を呼び、返った主体とepochを、その実行の主体にする。`enforceRead`にはその主体を渡すので、`enforceRead`自身が古い主体で決めて更新し直すことはない（`evidence.retry`はない）。
- **更新の答え:** `subjectOf`は、`principal`がobject（nullでない）で`expectedAccessEpoch`がstringのときだけ受け取る。`undefined`、`null`、他の形、例外（投げるgetterを含む。読み出しも`try`の中）は「更新できなかった」とし、主体は元のまま。読込みの中の計画がもう1度`STALE_CONTEXT`になり、呼ばずに404（例外の文は答えに出ない。`settled`の結果にも、例外の文を入れる場所はない）。
- **呼ぶ前の拒否:** 読込みの中の計画は、`ok`以外をすべて拒否する（`refused_before_call`、`planReasonCode`は計画の理由）。更新した主体が失効・別tenant・grantなしなら、その理由（`INACTIVE`・`TENANT_MISMATCH`・`NO_GRANT`）で拒否する。
- **G04の読み直し:** 呼んでいる間にepochが動けば、最終の検査の`'stale'`で`enforceRead`が1回読み直す（`refreshPrincipal`で更新した主体で、もう1度計画して呼ぶ）。これは変えていない。呼ぶ前の更新は、それとは別に多くて1回で、1つの要求での`refreshPrincipal`は多くて2回である。
- **要求のsignal（§8のM-01）:** 呼ぶ前の更新は、`enforceRead`の中の更新と同じく要求のsignalの下で動く。signalがもう終わっていれば（締切、クライアントが去った）`refreshPrincipal`を呼ばない。待っている間に終われば、その答えを待たない（後で来た答えや例外は捨てる）。どちらも更新できなかったのと同じで、`enforceRead`が読込みの前にsignalで実行を終える（締切は`DEADLINE_EXCEEDED`で503、クライアントが去れば404）。`refreshPrincipal`がハングしても、`settled`と指標は締切で出る。

## 4. 試験

| 試験 | 確かめること |
|---|---|
| facade「RV-02 (DOC-17 R-05): a stale epoch is planned again on the refreshed principal before the call…」（G1-03cの「a stale epoch is not refused before the call…」を書き換えた） | 手元のepochが古く、更新した主体は許される: 呼ぶ前に1回だけ更新し（要求のsignalを渡す）、upstreamを1回呼んで200。`enforceRead`は更新した主体で決める（`evidence.retry`はなく、決定のepochは新しいもの） |
| facade「RV-02 (DOC-17 R-05): a stale context hides no refusal…」 | 手元のepochが古いとき、更新した主体が失効（`INACTIVE`）・別tenant（`TENANT_MISMATCH`）・grantなし（`NO_GRANT`）・まだ古い（`STALE_CONTEXT`）、`refreshPrincipal`がない・`undefined`・`null`・例外（同期・非同期・投げるgetter）・形が違う・principalが`null`（`STALE_CONTEXT`）のどれも、upstreamを呼ばずに404（`refused_before_call`）。upstreamは失敗する（500）ように置いたが、答えは503にならない。例外の文は答えに出ない |
| facade「RV-02 (re-check M-01): the refresh before the call runs under the request's signal…」 | `prepare`の間に締切が過ぎれば、`refreshPrincipal`を呼ばず、`settled`は503（`load`・`DEADLINE_EXCEEDED`、upstreamなし）。`refreshPrincipal`が終わらなくても、締切で503、`settled`も1回出る。upstreamは呼ばない |
| facade「RV-02 (re-check M-03): a stale epoch and then G04 in one request…」 | 初めにepochが古く、呼んでいる間に最終の検査が`'stale'`: `refreshPrincipal`は2回。2回目の主体が許されれば2回呼んで200。失効・まだ古いなら2回目は呼ばずに404（`refused_before_call`、`retry`は`final_check`） |
| facade「RV-02: a read from the host's own load is not refreshed before enforceRead…」 | upstreamでない読込みは、呼ぶ前の更新をしない。古いepochは今までどおり`enforceRead`が更新して決め直す（`retry`は`authorize`、`refreshPrincipal`は1回） |
| 参照ホスト「RV-02 (DOC-17 R-05): a principal revoked after the Gateway authenticated it…」 | Gatewayの認証が主体のsnapshotを読んだ直後に、directoryで`u-agent`を無効化・membershipを無効化・roleを外す（epochが進む）。どれもupstreamを呼ばずに404、ログは`refused_before_call`と`INACTIVE`・`NO_GRANT`。epochが進んでも許されるままなら、upstreamを1回呼んで200（決定のepochは今のもの、`retry`なし） |

- 参照ホストの試験は、直す前の読込み（`STALE_CONTEXT`の素通しと、呼ぶ前の更新なし）では落ちる（upstreamを呼び、ログの`upstream`が`ok`）。手で直す前の形に戻して確かめ、元に戻した。
- `pnpm test`は747件（RV-01の742件に、facade 4件・参照ホスト1件を足した。facadeの別の1件は書き換え）。

## 5. 欠陥注入

`node scripts/fault-injection.mjs <ID> --allow-dirty --json <file>`。各一覧のbaselineはpassした。

| 一覧 | 結果 |
|---|---|
| RV-02（新規、10件。段: build・facade.test・host.test） | 同値でない9件すべてを検出、同値1件（§8の直しの後。直す前の5件も5/5を検出） |
| G1-03c（「STALE_CONTEXTも呼ぶ前に拒否する」の置換の元の文を改めた。直したコードでは、更新せずに拒否することが同じ欠陥） | 36/36を検出 |

RV-02の各欠陥と、検出した段（ランナーは最初に落ちた段で止まる）。

| # | 欠陥 | 結果 |
|---|---|---|
| 1 | 呼ぶ前の計画でSTALE_CONTEXTを素通しする | 検出（facade.test） |
| 2 | 呼ぶ前に主体を更新しない | 検出（facade.test 2件） |
| 3 | 更新した主体をenforceReadに渡さない | 検出（facade.test） |
| 4 | 更新の答えのepochを確かめない | 検出（facade.test） |
| 5 | 更新の答えのprincipalがnullでも受け取る | 検出（facade.test） |
| 6 | 更新の答えがnullでも受け取る | 同値（nullの分割代入が投げ、`subjectOf`のcatchが「更新できなかった」にする。M-02の直しで読み出しも`try`の中） |
| 7 | 更新の例外（getterを含む）を捕まえない | 検出（facade.test） |
| 8 | 締切の後にも更新を呼ぶ | 検出（facade.test） |
| 9 | 更新をsignalと競わせない | 検出（facade.test） |
| 10 | upstreamでない読込みも呼ぶ前に更新する | 検出（facade.test） |

- 5〜10は§8の再確認の後に足した。4は「更新の答えの形を確かめない」を、直したコードに合わせて改めた。前の5「更新が投げたら500にする」は、7に替えた（catchを外す欠陥。getterの例外も500になる）。

- 2とG1-03cの改めた1件の置換は、最初`if (false)`にして、型検査（TS2722）で落ちた（死んだ枝で絞り込みが外れる）。型を保つ、いつも偽の条件に改めて流し直した。

## 6. 確かめたこと

| コマンド | 結果 |
|---|---|
| `pnpm test` | 747/747 pass（§8の直しの後。直す前は744/744） |
| `pnpm run package:check` | pass（§8の直しの後にも） |
| `pnpm run test:postgres` | 91/91 pass（§8の直しの前に流した。このdeltaはPostgreSQLの経路を変えていない） |
| 欠陥注入 RV-02・G1-03c | §5 |
| `cd docs/plan/v0.1 && shasum -a 256 -c MANIFEST.sha256` | 29件OK |
| `git diff --check` | 問題なし |

## 7. 安全上の残余リスク

- `refreshPrincipal`はホストの関数である。ホストが古い主体を返せば（いつも同じsnapshotなど）、計画は`STALE_CONTEXT`のままで、呼ばずに404になる（fail closed）。ただし、古い主体に、それと合う古いepochを添えて返せば、計画は`ok`になり、upstreamを呼ぶ（拒否は呼んだ後の最終の検査）。今の主体とepochを返すのはホストの責任である。
- `refreshPrincipal`のないsetupでは、手元のepochが古いupstreamの読取りはいつも404になる。前は呼んでから`enforceRead`が拒否した（upstreamが答えれば404、失敗すれば503、`toLoaded`が投げれば500）。release noteに書く。
- 呼ぶ前の計画は、行に依らない拒否（grantの候補・active・tenant・epoch）だけを見る。行に依る拒否（他人のチケットなど）は、今までどおり呼んだ後に決める（G1-03c、ADR-060 §5）。
- 呼ぶ前の更新と`enforceRead`の読み直しで、1つの要求で`refreshPrincipal`は多くて2回呼ばれる。呼ぶ前の更新は`enforceRead`の外なので、`stale_retry`の指標と`evidence.retry`には数えない。
- signalを無視して終わらない`refreshPrincipal`は、答えと`settled`を止めないが、ホストの処理（Promise）は残る（`enforceRead`の中の更新と同じ。04 §4）。

## 8. レビュアーの再確認（2026-12-20）

DOC-16 §4.1の4により、独立レビューと同じレビュアー（Antigravity CLI 1.6.0、`gemini-4-neon-xhigh`、effort xhigh、同じ許可・禁止の一覧）に、commit `a3d167f`のcloneで`git diff eca9c7a a3d167f`を見てもらった。報告は[`docs/review/RV-02-recheck-report.md`](../review/RV-02-recheck-report.md)（受け取ったまま）。終わった後、cloneは変わっていなかった（`git status --porcelain`は空、HEADは`a3d167f`、remoteなし）。

- **判定:** R-05は「解消」。レビュアーは、報告と同じ構成（`createGateway` + `readRoute` + `upstreamLoad`、失敗するupstream）で、手元のepochが古い8条件（失効、membershipの無効化、別tenant、grantなし、無条件の`mandatory_deny`、更新してもまだ古い、など）を自分のscriptで試し、どれもupstreamは0回、答えは404（503にならない）、`planReasonCode`は正しい理由であることを確かめた。`refreshPrincipal`の異常17条件、G04との組み合わせ（多くて2回）、upstreamでない読込み、404・503・500も確かめた。試験は744/744、MANIFESTは29/29。
- **新しい指摘と、このdeltaでの直し（2026-12-20、POの指示「RV-02で直す」）:** P0〜P2はなし。

| ID | 重要度 | 指摘 | 直し |
|---|---|---|---|
| M-01 | P3 | 呼ぶ前の`refreshPrincipal`が、signalの終わった後にも呼ばれ、signalと競わない。終わらない`refreshPrincipal`で`handle`が戻らず、`settled`と指標が出ず、`maxConcurrent`の枠も占めたまま | `subjectOf`を要求のsignalの下で動かす。終わっていれば呼ばず、待っている間に終われば待たない（§3）。試験2つ（§4） |
| M-02 | P3 | `subjectOf`の読み出しが`try`の外で、投げるgetterの答えが404でなく500（`settled`なし） | 読み出しと形の検査を`try`の中に入れた |
| M-03 | P3 | 試験と欠陥一覧の抜け（`null`・principalが`null`の答え、初めに古いepochとG04の重なり、abort・ハング、upstreamでない読込みを呼ぶ前に更新する欠陥）。§7の「答えは同じ404」が不正確、古いepochを合わせて返すホストの場合、`stale_retry`に数えないこと。ヘッダの関係にINV-07・INV-11がない | 試験（§4）と欠陥5件（§5の5〜10。うち1件は同値）を足した。§7とヘッダを直した |

- 3件ともP3なので、DOC-16 §4.1の4により再確認は頼まない。

## 9. POの確認（2026-12-20）

POは、再確認の報告（§8）とM-01〜M-03の直しをもとに、R-05を**解消で確定した**（DOC-16 §4.1の4、09 §1）。DOC-17 §5.2に記録した。

## 10. 次

- RV-03（R-03）。

# RV-02 | upstreamを読込みにする読取りは、古いepochでも拒まれる主体のためにupstreamを呼ばない（DOC-17 R-05）

- 実施日: 2026-12-20 JST
- ブランチ: `fix/rv-02-upstream-stale`（main `eca9c7a`の上）
- 位置付け: [DOC-17](DOC-17-review-findings.md) §5.1の決定の、P1の直しの2つめ（R-05）。直しの後、独立レビューのレビュアーに差分を見てもらう（DOC-16 §4.1の4）
- 関係: ADR-060 §5と「RV-02で改めたこと」、06 S24、G04、INV-09・INV-10
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0、TypeScript 6.0.3、Docker Engine 28.4.0、PostgreSQL 17（digest固定）

## 1. 問題

独立レビュー（[報告](../review/v0.1-independent-review-report.md)）のR-05。DOC-17 §3.1で再現した。

- facadeの`readRoute`は、upstreamを読込みにするとき（`upstreamLoad`）、呼ぶ前に`planAccess`で計画し、`ok`でなければ呼ばずに404にする（ADR-060 §5、S24）。ただし`deny`の`STALE_CONTEXT`だけは素通しにして、`enforceRead`の更新ともう1度の決定に任せていた。
- `planAccess`は`STALE_CONTEXT`を、tenant・active・grantの検査より先に返す（contracts/11 §1.2の順）。手元のepochが古いと、失効した主体、別tenantの主体、grantのない主体でも`STALE_CONTEXT`になり、upstreamを呼んだ。拒否は、呼んだ後の`authorize`で更新した主体に対して起きた。
- 答えは404のままだが、拒まれるべき主体の要求がupstreamに届いた（S24）。upstreamが失敗すれば、答えは404でなく503になった。

## 2. 変更範囲

| ファイル | 中身 |
|---|---|
| `packages/facade/src/read.ts` | upstreamの読取りは、`enforceRead`の前に1回計画し、`STALE_CONTEXT`ならsetupの`refreshPrincipal`で主体を更新する。その主体で`enforceRead`を始め、読込みの中の計画は`ok`のときだけupstreamを呼ぶ（`STALE_CONTEXT`も拒否）。更新の答えを確かめる`subjectOf`。冒頭の説明 |
| `packages/facade/test/read.test.mjs` | 試験1件を書き換え、1件を追加（§4） |
| `examples/reference-host/test/upstream.test.mjs` | 試験1件を追加（§4）。directoryの`snapshotOf`の後に1回だけ処理を挟む口（試験のためのProxy） |
| `scripts/faults/RV-02.mjs`（新規）、`scripts/faults/G1-03c.mjs`、`test/scripts/fault-injection.test.mjs` | 欠陥注入の一覧（§5）。G1-03cの1件は、置換の元の文を新しいコードに合わせた |
| `docs/adr/ADR-060-composed-routes-and-upstream.md`、`docs/adr/README.md` | ADR-060の「RV-02で改めたこと」とG1-03cの節の注記、060の行の証跡 |

契約（contracts/11）、statusの集合、公開の型（`ReadSetup`・`ReadOutcome`・`UpstreamUse`）は変えていない。ホスト自身の読込み（`load`が関数）は変えていない。

## 3. 実装

| 呼ぶ前の計画 | 前 | 後 |
|---|---|---|
| `ok` | 呼ぶ | 呼ぶ |
| `deny`の`STALE_CONTEXT` | 呼ぶ（拒否は呼んだ後） | `refreshPrincipal`で主体を更新して計画し直す。`ok`なら呼ぶ。他は呼ばずに404 |
| 他の`deny`・`error` | 呼ばずに404 | 変えていない |

- **更新の場所:** `readRoute`は、upstreamの読取りで`refreshPrincipal`があるときだけ、`enforceRead`の前に1回`planAccess`を呼ぶ。`STALE_CONTEXT`なら`refreshPrincipal({ signal })`を呼び、返った主体とepochを、その実行の主体にする。`enforceRead`にはその主体を渡すので、`enforceRead`自身が古い主体で決めて更新し直すことはない（`evidence.retry`はない）。
- **更新の答え:** `subjectOf`は、`principal`がobjectで`expectedAccessEpoch`がstringのときだけ受け取る。`undefined`、他の形、例外は「更新できなかった」とし、主体は元のまま。読込みの中の計画がもう1度`STALE_CONTEXT`になり、呼ばずに404（例外の文は答えに出ない。`settled`の結果にも、例外の文を入れる場所はない）。
- **呼ぶ前の拒否:** 読込みの中の計画は、`ok`以外をすべて拒否する（`refused_before_call`、`planReasonCode`は計画の理由）。更新した主体が失効・別tenant・grantなしなら、その理由（`INACTIVE`・`TENANT_MISMATCH`・`NO_GRANT`）で拒否する。
- **G04の読み直し:** 呼んでいる間にepochが動けば、最終の検査の`'stale'`で`enforceRead`が1回読み直す（`refreshPrincipal`で更新した主体で、もう1度計画して呼ぶ）。これは変えていない。呼ぶ前の更新は、それとは別に多くて1回で、1つの要求での`refreshPrincipal`は多くて2回である。
- `refreshPrincipal`がハングしても、Gatewayの締切（`deadlineMs`）が要求を503で終える（`prepare`と同じ）。

## 4. 試験

| 試験 | 確かめること |
|---|---|
| facade「RV-02 (DOC-17 R-05): a stale epoch is planned again on the refreshed principal before the call…」（G1-03cの「a stale epoch is not refused before the call…」を書き換えた） | 手元のepochが古く、更新した主体は許される: 呼ぶ前に1回だけ更新し（要求のsignalを渡す）、upstreamを1回呼んで200。`enforceRead`は更新した主体で決める（`evidence.retry`はなく、決定のepochは新しいもの） |
| facade「RV-02 (DOC-17 R-05): a stale context hides no refusal…」 | 手元のepochが古いとき、更新した主体が失効（`INACTIVE`）・別tenant（`TENANT_MISMATCH`）・grantなし（`NO_GRANT`）・まだ古い（`STALE_CONTEXT`）、`refreshPrincipal`がない・`undefined`・例外・形が違う（`STALE_CONTEXT`）のどれも、upstreamを呼ばずに404（`refused_before_call`）。upstreamは失敗する（500）ように置いたが、答えは503にならない。例外の文は答えに出ない |
| 参照ホスト「RV-02 (DOC-17 R-05): a principal revoked after the Gateway authenticated it…」 | Gatewayの認証が主体のsnapshotを読んだ直後に、directoryで`u-agent`を無効化・membershipを無効化・roleを外す（epochが進む）。どれもupstreamを呼ばずに404、ログは`refused_before_call`と`INACTIVE`・`NO_GRANT`。epochが進んでも許されるままなら、upstreamを1回呼んで200（決定のepochは今のもの、`retry`なし） |

- 参照ホストの試験は、直す前の読込み（`STALE_CONTEXT`の素通しと、呼ぶ前の更新なし）では落ちる（upstreamを呼び、ログの`upstream`が`ok`）。手で直す前の形に戻して確かめ、元に戻した。
- `pnpm test`は744件（RV-01の742件に、facade 1件・参照ホスト1件を足した。facadeの1件は書き換え）。

## 5. 欠陥注入

`node scripts/fault-injection.mjs <ID> --allow-dirty --json <file>`。各一覧のbaselineはpassした。

| 一覧 | 結果 |
|---|---|
| RV-02（新規、5件。段: build・facade.test・host.test） | 5/5を検出 |
| G1-03c（「STALE_CONTEXTも呼ぶ前に拒否する」の置換の元の文を改めた。直したコードでは、更新せずに拒否することが同じ欠陥） | 36/36を検出 |

RV-02の各欠陥と、検出した段（ランナーは最初に落ちた段で止まる）。

| # | 欠陥 | 結果 |
|---|---|---|
| 1 | 呼ぶ前の計画でSTALE_CONTEXTを素通しする | 検出（facade.test） |
| 2 | 呼ぶ前に主体を更新しない | 検出（facade.test 2件） |
| 3 | 更新した主体をenforceReadに渡さない | 検出（facade.test） |
| 4 | 更新の答えの形を確かめない | 検出（facade.test） |
| 5 | 更新が投げたら500にする | 検出（facade.test） |

- 2とG1-03cの改めた1件の置換は、最初`if (false)`にして、型検査（TS2722）で落ちた（死んだ枝で絞り込みが外れる）。型を保つ、いつも偽の条件に改めて流し直した。

## 6. 確かめたこと

| コマンド | 結果 |
|---|---|
| `pnpm test` | 744/744 pass |
| `pnpm run package:check` | pass |
| `pnpm run test:postgres` | 91/91 pass（このdeltaはPostgreSQLの経路を変えていない） |
| 欠陥注入 RV-02・G1-03c | §5 |
| `cd docs/plan/v0.1 && shasum -a 256 -c MANIFEST.sha256` | 29件OK |
| `git diff --check` | 問題なし |

## 7. 安全上の残余リスク

- `refreshPrincipal`はホストの関数である。ホストが古い主体を返せば（いつも同じsnapshotなど）、計画は`STALE_CONTEXT`のままで、呼ばずに404になる（fail closed）。正しい主体を返すのはホストの責任である。
- `refreshPrincipal`のないsetupでは、手元のepochが古いupstreamの読取りはいつも404になる（前は呼んでから`enforceRead`が拒否した。答えは同じ404）。release noteに書く。
- 呼ぶ前の計画は、行に依らない拒否（grantの候補・active・tenant・epoch）だけを見る。行に依る拒否（他人のチケットなど）は、今までどおり呼んだ後に決める（G1-03c、ADR-060 §5）。
- 呼ぶ前の更新と`enforceRead`の読み直しで、1つの要求で`refreshPrincipal`は多くて2回呼ばれる。

## 8. 次

- 独立レビューのレビュアーに、このdeltaの差分を見てもらう（DOC-16 §4.1の4）。POが解消を確かめる。
- RV-03（R-03）。

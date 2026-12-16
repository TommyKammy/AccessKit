# ADR-016 | access epochをtenant policy epochとprincipal epochの二層にする

- Status: accepted（G0-05 D2、2026-12-03 PO決定。I1-04の実測で確定し、決定の改訂はなかった（DOC-02、2026-12-16 PO決定））
- Date: 2026-12-03
- Owner: PO（G0-05 D9。体制ができたら見直す）

## Context

v0.1の03 §4は、membership/role/disable/policyのどの変更でもテナント単位のauthz epochを進めるとしていた。大きなテナントではある利用者のrole変更で無関係な利用者の読取・cursorまで失効し、「原則1回の再試行」でも失敗が続く可能性がある。

## Decision

- tenant policy epoch: policy/catalogの公開、テナント全体設定の変更で進める。
- principal epoch: 当該主体のmembership/role/disable変更で進める。複数主体に及ぶ変更（グループ等）は影響主体のepochを同一transactionでまとめて進めるか、tenant policy epochを進める。
- ホストは両者を合成したopaque値を`PrincipalSnapshot.accessEpoch`として渡す。AccessKitは等価比較だけを行う（契約の型は変えない）。
- cursor・非同期応答・更新transactionは合成値に束縛し、再検証は両方をDBで確認する。

## Alternatives

- テナント単位のみ（v0.1）: 単純だが失効の巻き添えが大きい。却下。
- resource単位の権限版まで細分化: 一覧のcursor検証が複雑になる。I1では採らない。

## Security invariants

INV-11（最新性）。粒度を細かくしても、対象主体の変更が見逃されないこと（変更とepoch bumpの同一commit）を優先する。

## Compatibility

契約の型は不変。ホストのepoch管理とI1参照ホストの実装が変わる。

## Verification evidence

I03（更新対失効の競合）、I04（cursor scope）、I10（無関係主体の失効率0・対象主体は失効）。08の「epoch粒度」計測。

- I1-03（[記録](../measurements/I1-03-list-cursor.md)）: I04、I10のうちcursorの部分。
- I1-06（[記録](../measurements/I1-06-pap-publication.md)、ADR-042）: tenant policy epochは、policyの有効化で進める（公開では進めない。判定が変わらないため）。有効なrevisionの参照の変更は、epochを進める同じUPDATEでなければDBのtriggerが拒否する。有効化の後、前の判定の更新はtransactionの中で`stale`になって新しいpolicyで判定し直され、前のcursorは拒否される。
- I1-04（[記録](../measurements/I1-04-write-transaction.md)、ADR-040）: **SQLiteは書込みtransactionの直列化（`BEGIN IMMEDIATE`）を使う。** 更新は、書込みロックの下で合成epoch・resource version・認可を再確認してから確定する。
  - I03: 失効を書込みロックの下で保持した別の接続（worker thread）の間に更新を送ると、更新はロックを待つ。失効のcommitの後に新しいepochを読み、確定しない。判定し直して404になり、行は変わらない。判定の後、transactionの前にcommitされた失効でも同じ。
  - I10: 無関係な主体のrole変更を、更新20回の判定とtransactionの間に毎回入れても、`stale`は0回。読取り20回の読込みと最終確認の間に入れても、再試行は0回。主体自身の変更とtenantのpolicy epochでは、判定し直す。
  - PostgreSQL（行ロックまたはCAS）はI3-01で記録する。
- I3-01b（[記録](../measurements/I3-01b-toctou-rls.md)、ADR-037）: **PostgreSQLは行ロックを使う。** 更新transaction（READ COMMITTED）は、主体とtenantの行を`FOR SHARE`でロックしてから、別の文でsnapshotを読み、合成epochを比べる。失効は同じtransactionでその行を書くので、DBが順序を一意にする。
  - I03: 判定の後にcommitされた失効（role、membership、主体、tenantのpolicy epoch）では`stale`。途中の失効では、更新はロックで待ち、そのCOMMITの後に`stale`。途中の更新では、失効が更新のCOMMITを待つ。
  - I10: 更新を止めている間に、他の主体のrole変更と、同じtenantの他のticketの更新が完了し、止めた更新も`stale`にならない。
  - versionのCASだけの方式は採らない（再確認とCOMMITの間にcommitされた失効を順序付けられない）。
- I3-03a（[記録](../measurements/I3-03a-interleaving.md)）: **文の区切りごとの割込み。** 更新・一覧（batched、per_row、cursorの後）の各文の後に、行の変更・roleの削除・tenantのpolicy epochを1つずつcommitした（268件）。
- I3-03c（[記録](../measurements/I3-03c-recheck.md)）: **判定の後の確認を1か所に。** 一覧とdualの読取りは、行のversion（とfilter）と主体のepochを`pg-recheck.mjs`で確かめる。policy epochの判定も同じ関数を使う。既存の欠陥の一覧はまとめた後も同じ数を検出し、まとめた処理への欠陥8件も検出した。
  - 更新: commitされた変更はすべて拒否（`stale`・`conflict`）。ロックの後の変更はすべて更新のCOMMITを待った。
  - 一覧: 変更されたデータを経路が読んだ後は、新しい状態の答えか拒否。確認が変更を捉える場合が、経路と変更の組ごとにある。
  - 確認・ロックを外す欠陥注入13件のうち12件を検出（1件は答えの変わらない等価のもの）。

## 追加の受入条件（DOC-01、2026-12-05 PO決定）

I1-04・I3-01で、権限失効の有効時点と、認可判定から業務更新確定までのTOCTOUを扱う。

- **失効の有効時点**: 失効は、失効を記録した文（epoch bumpと同じ文・同じtransaction）のcommit時点で有効とする。readはその後の最終チェック（認可確定点、ADR-030）で、writeは更新transaction内の再確認で、それ以前の判定を使わない。commit前に始まり最終チェックを通過した配送は、脅威モデルの配送窓として明示する（03 §4）。
- **更新のTOCTOU**: 更新は、同じtransactionの中で、合成epoch・resource version・必要な認可を再確認してから業務更新・operation receipt・outboxを確定する。SQLiteは書込みtransactionの直列化、PostgreSQLは行ロックまたは認可版のCAS（不一致は`STALE_CONTEXT`）で、失効と更新の順序を一意にする。どちらの方式を使うかはI1-04・I3-01の記録に残す。
- **重要操作**: 外部呼出しを挟む操作は、外部呼出しの後にtransaction内で再確認する。再確認できない操作は対象外として拒否する。
- 試験: 更新と失効の競合（I03）を、失効がcommitされた後の更新が必ず拒否されることとして、実DBで確かめる。

## Rollback

ホストが合成値の代わりにtenant epochだけを渡せばv0.1の挙動に戻る（安全側）。

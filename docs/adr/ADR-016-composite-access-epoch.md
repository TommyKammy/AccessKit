# ADR-016 | access epochをtenant policy epochとprincipal epochの二層にする

- Status: accepted（G0-05 D2、2026-12-03 PO決定。I1-04の実測で最終確定し、結果によって改訂する）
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

## Rollback

ホストが合成値の代わりにtenant epochだけを渡せばv0.1の挙動に戻る（安全側）。

# ADR-037 | 一覧planのPostgreSQL・Kysely adapterとRLS併用の規則

- Status: draft（DOC-01、2026-12-05。I3-01で検証し、採否をPOが決める）
- Date: 2026-12-05
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 関係: ADR-007（限定query plan）、ADR-016（二層のepoch）、ADR-002（pure core）、03 §5、ADR-033

## Context

企業向けの本番アプリはPostgreSQLを第一標準とし、データ永続化へのアクセスにはKyselyを使う。I1の参照ホストは`node:sqlite`である。CASLの上流クエリ生成（`@casl/prisma`等）はKyselyに対応していないため、一覧のplanはAccessKit自身のplan（ADR-007）をDBへ適用する必要がある。PostgreSQLではRLSを併用する場合がある。

## Decision（案）

- coreの`planAccess`はDBに依存しない型付きのplanを返す。KyselyやSQLを知らない（ADR-002）。
- PostgreSQL・Kyselyへの適用は、coreの外のadapterに置く。識別子は登録表から、値はparameter bindで渡し、任意SQL文字列を受けない。対応できないplanは一覧を拒否する。
- adapterの置き場所（参照ホスト内か、別パッケージか）は、既存業務ホストへの適用（I3-02）で必要な範囲を見て決める。別パッケージにする場合はKyselyをそのパッケージだけの依存にする。
- RLSを併用しても、アプリ側の認可（`authorize`とplan）を省略しない。

### I3-01の受入条件

- 単体認可と一覧の意味論の一致を、実PostgreSQLの取得結果で確かめる（ADR-007の追加条件: NULL、属性欠落、mandatory deny、COUNT、ページング、cursor、未対応条件）。
- 失効の有効時点と更新のTOCTOU（ADR-016の追加条件）を、PostgreSQLの行ロックまたは認可版のCASで確かめる。
- RLSを使う場合: 接続ロールがBYPASSRLSを持たないこと、テーブル所有者がRLSを回避しないこと（必要ならFORCE ROW LEVEL SECURITY）、認可コンテキストをtransaction内に限って設定し接続の再利用で漏れないこと、を試験する。
- 依存の追加（Kysely、PostgreSQLのdriver）はADR-019に従う。

## Alternatives

- Kyselyをcoreに入れる: pure coreの境界（ADR-002）を破る。却下。
- 一覧を後フィルタにする: 件数・cursorから漏れる（ADR-007）。却下。
- RLSだけに頼る: 接続ロール・所有者・contextの設定誤りで全件が見える。却下。

## Security invariants

INV-11、INV-12、INV-15

## Compatibility

coreの契約は変えない（planの型はADR-007・I1-02で定める）。

## Verification evidence

I3-01の記録（未実施）。

## Rollback

adapterを外し、参照ホストのSQLite経路に戻す。

# ADR-004 | 固定Schemaをbuild時にAjvで事前生成する

- Status: accepted（DOC-02、2026-12-16 PO決定。G0-04の条件付きの裏付けの条件（生成物の置き場所と`require()`の扱い）は、ADR-021で解消した）
- Date: 2026-12-03
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 出典: docs/plan/v0.1/docs/02_OSS_Selection_and_ADR.md §3

## Context

未信頼Schemaの動的compileは禁止。runtimeでのcodegenを避けたい。

## Decision

Ajv 8.20.0（`ajv/dist/2020`、strict、`$data`無効）でstandalone ESMを生成し、consumerは生成物だけをimportする。生成物に残る`require()`はbuild scriptで許可した2種のhelperだけ静的importへ書き換え、残ればbuild失敗とする。byte上限などSchemaで表せない検査はsemantic validationで行う。

## Note（A1-02）

生成物の置き場所と`require()`の扱いはADR-021で決めた。生成物は`@accesskit/core`の中に置き、2つのhelperは静的importではなくcoreの自前実装へ置き換える。

## Alternatives

runtime compile（codegenとeval相当）、Valibot（Schemaとruntimeの二重正本）。

## Security invariants

INV-07, INV-18

## Verification evidence

G0-04: 生成物にeval/new Functionなし、helperは2種のみ、fixture検証OK、maxLengthはcode point数。

## Rollback

Valibot等への切替は別ADR。

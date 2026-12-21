# Ticket HTTP API　読取から更新結果の確認まで

[APIガイド](README.md) ・ [参照ホスト](../../examples/reference-host/README.md) ・ [Quickstart](../quickstart.md) ・ [保護の限界と障害対応](../security-guide.md)

ここでは、ホストが Ticket 用に登録した5経路を呼びます。担当者が自分のチケット `one` を読み、状態を `open` から `resolved` に変える例です。合成データを使い、時刻は説明用に固定しています。

全経路に本人の `Authorization: Bearer <token>` が必要です。接続先と資格情報は利用先のホストが提供します。テナント、役割、担当者、権限の版はサーバーが確認します。成功時もエラー時も応答は `Cache-Control: no-store` です。

## 1. 更新前の版を取得する

`GET /v1/tickets/one` が成功すると、HTTP 200 とヘッダー `ETag: "1"` が返ります。

```json
{"id":"one","title":"Repair","status":"open"}
```

この例で読める項目はこの3つです。後で更新する場合は引用符を外した文字列 `1` を保存します。版を数値に変換したり、次の値を計算したりしません。担当外、別テナント、制限行、不存在はいずれも404です。拒否時にETagは返りません。

## 2. 一覧を絞り込む

`GET /v1/tickets` の応答例です。ここでは担当チケットが1件だけあります。

```json
{"items":[{"id":"one","title":"Repair","status":"open"}]}
```

| クエリ | 使用方法 |
|---|---|
| `limit` | 既定20。1〜50の整数。先頭のゼロは付けません。 |
| `status` | `open`、`resolved`、`closed` のいずれか。候補全体で状態を開示できる場合に使えます。 |
| `cursor` | 続きがある場合だけ応答に含まれる `nextCursor` を、同じ条件で次の要求に渡します。クエリ値は一度だけURLエンコードします。 |

例えば `GET /v1/tickets?status=open&limit=10` で開始します。ID昇順で、終端では `nextCursor` を省略します。総件数は返りません。対象がなければ200で `{"items":[]}`、一覧や絞込みの権限がなければ403です。未知のキー、重複、不正な値は400です。

cursor は最長5分の不透明な値です。変更、解析、他の利用者との共有はしません。`invalid_cursor` なら最初のページから取得し直します。更新に必要な版は詳細のETagから取得してください。

## 3. 状態を更新する

`PATCH /v1/tickets/one` に `Content-Type: application/json` を付け、次の本文を送ります。

```json
{"operationId":"change","expectedVersion":"1","patch":{"status":"resolved"}}
```

| キー | 制約 |
|---|---|
| `operationId` | 新しい業務操作ごとに発行し、送信前に本文と一緒に保持します。例の `change` はこの1操作専用です。 |
| `expectedVersion` | 詳細で確認した版を文字列で渡します。版の照合には本文を使います。 |
| `patch` | 空でないオブジェクト。`title` と `status` のうち、更新を許可された項目だけを指定します。 |

外側の3キーは必須です。`operationId` と `expectedVersion` は空白を含まない可視ASCIIの1〜256文字。外側・内側とも未知のキーは拒否されます。`status` の候補は一覧と同じです。`title` は1〜200コードポイントで、U+0000〜001FとU+007Fは使えません。タイトルは自由文検査の対象です。例の利用者には状態だけを変更する権限があります。

### 成功時の読み方

HTTP 200、`ETag: "2"` の例です。

```json
{
  "receipt": {
    "operationId": "change",
    "purpose": "ticket.update",
    "status": "committed",
    "resourceType": "Ticket",
    "resourceId": "one",
    "resourceVersion": "2",
    "committedAt": "2026-12-22T00:00:00.000Z"
  },
  "item": {"id":"one","title":"Repair","status":"resolved"}
}
```

`receipt` は確定した操作を示します。`item` は応答時点で開示できる内容です。確定後に行の読取権限が失われると、受領証を開示できる場合でも `item` とETagが省略されます。再送時の `item` は現在の行なので、受領証の `resourceVersion` とETagが異なることがあります。**本文がなくても受領証があれば、その操作は確定済みです。**

## 4. 通信断や503の後に結果を確かめる

1. 同じ本人・テナントで `GET /v1/operations/change` または `GET /v1/operations?operationId=change` を呼びます。パスの1要素として扱えないIDには、固定パスのクエリ形式で `encodeURIComponent(operationId)` を使います。
2. 200なら上の `receipt` だけを含むオブジェクトが返ります。操作ID、目的、対象、確定状態を照合します。照会では `item` とETagを返しません。
3. 404のときは、未確定か現在の本人に開示できないかを判別できません。再送する必要がある場合は**同じ対象・操作ID・期待版・変更内容**でPATCHします。確定済みなら元の受領証を使い、更新を重ねません。結果が不明なまま別IDで同じ更新を始めないでください。

## エラーを受けたら

エラー本文は `code` と `correlationId` の2項目です。問い合わせには相関IDを使い、資格情報や原文を添付しません。

| HTTP | code | 次の操作 |
|---|---|---|
| 400 | `bad_request`、`invalid_cursor` | キー・形式・許可された値を確認します。無効なcursorは破棄します。 |
| 401 | `unauthenticated` | 有効な本人資格を取得し直します。 |
| 403 | `forbidden` | 一覧・絞込みの権限を確認します。 |
| 404 | `not_found` | 対象を表示できません。更新結果の確認中は手順4に従います。 |
| 405・413・414・415 | `method_not_allowed`、`payload_too_large`、`uri_too_long`、`unsupported_media_type` | 順にメソッド、本文サイズ、URI長、Content-Typeを確認します。 |
| 409 | `operation_conflict` | 同じ操作IDで別内容が指定されています。保存した要求と受領証を照合します。 |
| 409 | `version_conflict` | 最新の詳細を取得し、差分を確認します。更新し直すと決めたら新たな操作IDと最新の版を使います。 |
| 500 | `internal_error` | 相関IDで運用担当に確認します。更新結果が不明なら手順4も実施します。 |
| 503 | `unavailable` | 必須検査・監査・依存先の障害や期限超過が考えられます。更新が取り消されたとは断定できません。手順4で確認します。 |

[実HTTPでの配布試験](../../test/consumer/ticket.mjs)は専用の一時PostgreSQLと合成の本人資格を使います。自由文検査の接続先はこの試験内の固定応答です。実Presidioを使う試験は[開発・検証ガイド](../README.md)で分けて実施します。

# FIX-01 | 参照ホストの書込み試験：1 MiB超の本文で413を読む手順の競合を除く

- 実施日: 2026-12-07 JST
- ブランチ: main `33ed8bc`の上
- 位置付け: 試験だけの修正。参照ホストの挙動（`examples/reference-host/src/host.mjs`）は変えていない
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0

## 1. 事象

`examples/reference-host/test/write.test.mjs`の試験「the body: JSON only, 1 MiB, …」で、1 MiBを超える本文を送り413を期待するケースが、macOSのCI（PR TommyKammy/AccessKit#37、`verify (macos-15)`）で1回だけ失敗した。エラーは`TypeError: fetch failed`（cause: `write EPIPE`）。それより前の約40回では通っていた。

## 2. 原因

ホストは設計どおりに、宣言されたContent-Lengthが`MAX_BODY_BYTES`を超えると（または読んだバイト数が超えると）413を返す。その後、本文の残りを読まずに接続を閉じる（`connection: close`。I1-04、PR #22 review）。試験は`fetch()`で本文全体（約1 MiB）を送っていた。クライアントが本文を書き終える前にソケットが閉じると、undiciは応答ではなく書込みのエラー（EPIPE）を返す。タイミングに依存する競合である。

## 3. 変更

| 対象 | 内容 |
|---|---|
| `examples/reference-host/test/write.test.mjs` | 413のケースを表`bad`から外し、ヘルパー`oversized()`（`node:http`の`request`）で送る |

`oversized()`は次のように送る。

- Content-Lengthには本文全体の長さを宣言する。
- 実際に書くのは先頭1 KiBだけ。あとは応答を待つ。
- 応答を受け取った後の`EPIPE`・`ECONNRESET`は無視する。応答より前のエラーは試験の失敗にする。

クライアントは応答の前に未読のバイトを大量に送らないので、ホストが閉じる時点で書込みが続いていることはない。

確かめる内容（`w-body`と、存在しない`w-none`の両方）:

- 状態は413。
- 応答に`connection: close`がある。
- コードは`payload_too_large`。
- その後も`stored('w-body').version`は1のまま（チケットは変わらない）。

従来の試験と同じく、宣言されたContent-Lengthによる413の経路を通る。Content-Lengthなし（chunked）で読んだバイト数が上限を超える経路は、従来も試験していない（本deltaの範囲外）。

## 4. 検証

| コマンド | 結果 |
|---|---|
| `node --test examples/reference-host/test/write.test.mjs`を200回連続（ほかの処理と並行させない） | 200回 pass、0 fail |
| `pnpm test` | 493件 pass、0 fail |

最初の200回のループは`pnpm test`と並行して走らせたため、4回が`ERR_MODULE_NOT_FOUND`で失敗した。`pnpm test`の`tsc -b`が`dist/`を書き直している間に読み込んだためで、この試験の失敗ではない。上の表の結果は、単独で走らせた2回目のループのもの。

## 5. 依存差分・残余リスク

- 依存差分: なし（`node:http`は組込み）。
- 残余リスク: macOSのCIでは、修正前でも約40回に1回しか再現していない。ローカルの200回で通ったことは、この競合が消えたことの裏付けであって、CIでの証明ではない。

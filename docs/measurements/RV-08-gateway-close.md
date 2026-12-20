# RV-08 | Gatewayは、本文を読む前に断るすべての答えで接続を閉じる（DOC-17 R-11）

- 実施日: 2026-12-20 JST
- ブランチ: `fix/rv-08-gateway-close`（main `ae470f3`の上）
- 位置付け: [DOC-17](DOC-17-review-findings.md) §5.1の決定の、P2の直しの最後（R-11）。P2なので、レビュアーの再確認は頼まない（DOC-16 §4.1の4）
- 関係: ADR-059（Gateway）、G1-03dの`CLOSE`（参照ホストの規則、PR #22のレビュー）
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0、TypeScript 6.0.3

## 1. 問題

独立レビュー（[報告](../review/v0.1-independent-review-report.md)）のR-11。DOC-17 §3.1で確かめた。

- `@accesskit/gateway`は、本文とヘッダーの検査で断る答え（415・413・400・503）にだけ`Connection: close`を付けていた。
- 本文を読む前に断る他の答え（要求先の400・414、404、405、同時数の上限の503、認証の401・503・500、queryの400）には付けていなかった。本文のある要求をそれらで断ると、読まれなかった本文がkeep-aliveの接続に残る。

## 2. 変更範囲

| ファイル | 中身 |
|---|---|
| `packages/gateway/src/index.ts` | `bodyLeft(request)`: 読まれていない本文が残りうるか（streamが触られていない、かつ、本文のstreamがある、`Transfer-Encoding`がある、または`Content-Length`が0でない）。Gatewayの`fetch`は、答えを返す前にこれを見て、残りうれば`connection: close`を付ける |
| `packages/gateway/test/gateway.test.mjs` | 試験（§4） |
| `scripts/faults/RV-08.mjs`（新規）、`test/scripts/fault-injection.test.mjs` | 欠陥注入（§5） |
| `docs/adr/ADR-059-hono-gateway.md`、`docs/adr/README.md` | ADR-059の「RV-08で改めたこと」、059の行の証跡 |

契約、公開の型、export、答えのstatusと本文は変えていない。

## 3. 実装

- 早く断る答えを1つずつ直す代わりに、Gatewayの`fetch`の出口の1か所で決める。どの答えも、その時に本文が残りうれば接続を閉じる。新しい早い答えを足しても、付け忘れが起きない。
- 既存の`CLOSE`（本文の検査の答え）はそのまま残す。本文を途中まで読んで断る答え（413、本文の締切の503、壊れた本文の400）では、streamは触られているので`bodyLeft`はfalseになり、これまでどおり各答えの`CLOSE`が閉じる。
- 本文を最後まで読んだ要求の答え（成功、厳密なJSONでない400など）と、本文のない要求の答えは、接続を閉じない（変わらない）。
- Node等の変換器がPOSTに空のstreamを付けるときは、本文がなくても`bodyLeft`がtrueになり、早く断る答えで接続を閉じる。誤りの答えだけで、安全側に倒れる。

## 4. 試験

| 試験 | 確かめること |
|---|---|
| 「RV-08 (DOC-17 R-11): every answer made before a request's body is read closes the connection; a read body does not」 | 本文のある要求への401、認証の503・500、queryの400、404、405、414、要求先の400（fragment）、同時数の上限の503は、すべて`connection: close`。本文を読んだPATCHの200と、最後まで読んだ壊れたJSONの400は付かない。本文のないGETの401・404とDELETEの405も付かない。HTTP/1.1のkeep-aliveの接続で、本文（宣言は1000 byte）のある401は`Connection: close`で答え、serverが自分で接続を終える（clientはsocketを先に壊さず、serverのFINを2秒まで待つ）。宣言した本文を全部送った場合と、一部だけ送った場合の両方を見る。handlerが走ったのは、止まるGETと本文を読んだPATCHだけ |

- `pnpm test`は759件（RV-07の758件に1件を足した）。
- PR #103のCodexのレビューで、HTTPの確かめを強めた。前の形は`raw()`（答えの最後のbyteでclientがsocketを壊す）を使い、serverが接続を閉じたかを見ていなかった。直す前のGatewayで確かめると、本文を全部送った要求には`keep-alive`で答え、3秒たっても接続を閉じなかった。一部だけ送った要求は、ヘッダーがなくても約0.5秒で変換器が接続を終えた。直した後は、どちらも`close`で答え、数ms以内にserverが接続を終えた。

## 5. 欠陥注入

`node scripts/fault-injection.mjs <ID> --allow-dirty --json <file>`。各一覧のbaselineはpassした。

| 一覧 | 結果 |
|---|---|
| RV-08（新規、4件。段: build、gateway.test） | 4/4を検出 |
| G1-02b・G1-02c・G1-02d・G1-02e・G1-03c・G1-03d（変えていない。Gatewayを触る） | 35/35、22/22、15/15（同値1件）、21/21、36/36、34/34（同値3件）を検出 |

| # | 欠陥 | 結果 |
|---|---|---|
| 1 | 早い答えに付けない（直す前） | 検出 |
| 2 | 読んだ本文でも閉じる | 検出 |
| 3 | 本文のstreamを見ない | 検出 |
| 4 | 本文のない要求でも閉じる | 検出 |

- G1-03dの「本文の期限切れで接続を閉じない」（本文の途中の503から`CLOSE`を外す）は、streamが触られているので出口の規則では補われず、今も検出される。

## 6. 確かめたこと

| コマンド | 結果 |
|---|---|
| `pnpm test` | 759/759 pass |
| `pnpm run package:check` | pass |
| 欠陥注入 RV-08・G1-02b〜e・G1-03c・G1-03d | §5 |
| `cd docs/plan/v0.1 && shasum -a 256 -c MANIFEST.sha256` | 29件OK |
| `git diff --check` | 問題なし |

- `pnpm run test:postgres`は流していない（このdeltaはPostgreSQLの経路に触れない）。

## 7. 安全上の残余リスク

- 接続を閉じるかは`Connection: close`の答えをNodeのHTTP serverが扱うことに頼る。他の変換器（ホストのHTTP層）がこのヘッダーを落とせば、残った本文の扱いはその層による。
- 変換器がPOSTに空のstreamを付ける場合、本文のない要求も、早く断る答えでは接続が閉じる（再接続の費用だけで、漏れはない）。

## 8. 次

- DOC-17の決定のP2の直し（RV-05〜RV-08）は、これで全部終わる。残りはrelease noteの項目（R-06、1 MiBのページ、R-12の1・2・4）、CI-03（R-13の残り）、release準備（R-14）。

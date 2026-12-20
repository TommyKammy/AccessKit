# RV-04 | 参照ホストのupstreamの写像は、型の違う値を落とさずに渡す（DOC-17 R-04）

- 実施日: 2026-12-20 JST
- ブランチ: `fix/rv-04-upstream-mapper`（main `83838fc`の上）
- 位置付け: [DOC-17](DOC-17-review-findings.md) §5.1の決定の、P2の直しの1つめ（R-04。POの決定でP2、直す）。P2なので、レビュアーの再確認は頼まない（DOC-16 §4.1の4）
- 関係: ADR-060 §5と「RV-04で改めたこと」、contracts/11 §1.1、INV-05（型違反は全体拒否）、INV-09・D02（projectionの`INVALID_SOURCE`）
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0、TypeScript 6.0.3

## 1. 問題

独立レビュー（[報告](../review/v0.1-independent-review-report.md)）のR-04。DOC-17 §3.1でコードと契約から確かめた。

- 参照ホストの`upstreamTicketOf`（upstreamの答えを`LoadedResource`にするfacadeの`toLoaded`）は、型の合う属性・fieldだけを写し、型の違うものを黙って落としていた（文書にもそう書いていた）。
- contracts/11 §1.1は、登録済みの属性の型違反（値がある）を、適用候補か否かにかかわらず`error / INVALID_INPUT`とする。欠落は、条件が参照するときだけ問題になる。写像が型違反を欠落に変えるので、条件が参照しない属性の型違反は許可になった。
- fieldも同じで、projectionは型の違う値を`INVALID_SOURCE`で拒否する（INV-09、D02）が、欠けたfieldは配送しないだけである。型の違うfieldは、欠けたまま残りのfieldが配送された。
- 許されないfieldが漏れるわけではない（P2）。ただし、ホストが手本にする箇所なので直す。

## 2. 変更範囲

| ファイル | 中身 |
|---|---|
| `examples/reference-host/src/upstream.mjs` | `upstreamTicketOf`は、答えにある属性・fieldを、JSONの型によらず（nullも）そのまま渡す。答えにないものだけを写さない。説明 |
| `packages/facade/src/read.ts` | `upstreamLoad`と冒頭の説明に、`toLoaded`は型の違う値を落とさずに渡すことを書いた（コードは変えていない） |
| `examples/reference-host/test/upstream.test.mjs` | 試験1件を追加（§4）。mockのupstreamに、型の違う値を返すIDを足した |
| `scripts/faults/RV-04.mjs`（新規）、`test/scripts/fault-injection.test.mjs` | 欠陥注入の一覧（§5） |
| `docs/adr/ADR-060-composed-routes-and-upstream.md`、`docs/adr/README.md` | ADR-060の「RV-04で改めたこと」、060の行の証跡 |

契約（contracts/11）、facadeのコードと公開の型は変えていない。`upstreamTicketOf`は参照ホストの中の関数で、公開しない。

## 3. 実装

| upstreamの答えの値 | 前 | 後 |
|---|---|---|
| 型の合う属性・field | 写す | 写す |
| 型の違う属性・field（null、別の型の値） | 落とす | そのまま写す |
| 答えにない属性・field | 写さない | 写さない（`undefined`も入れない） |

- 写した後は、facadeの`readRoute`を通る`enforceRead`が決める。型の違う属性は`authorize`の`INVALID_INPUT`、型の違うfieldはprojection（`protect`の段）の`INVALID_SOURCE`で、どちらも読取り全体の拒否（404）になる。写像が判断を先取りしない。
- IDとtenantとversionの検査（違えば「その資源はない」で404）は変えていない。

## 4. 試験

| 試験 | 確かめること |
|---|---|
| 参照ホスト「RV-04 (DOC-17 R-04): an upstream value of the wrong type is passed on, and the read is refused as a whole…」 | mockのupstreamが、1つの値の型を違えたチケットを返す: `priority`が文字列（`u-agent`のgrantの条件が参照しない属性）、`restricted`が文字列、`ownerId`が数、`status`がnull、`title`が数、`internalNote`がobject。どれも404（ない資源と同じ答え）で、ログは`upstream: ok`と、属性は`authorize`の`INVALID_INPUT`、fieldは`protect`の`INVALID_SOURCE`。答えに値は出ない。写像は、答えにある値を型によらずそのまま写し、答えにない属性（`ownerId`のないチケット）は写さない |

- 直す前の写像（型の違う値を落とす）に手で戻すと、`priority`が文字列のチケットは200で答えた（`priority`を参照するのは`auditor`のgrantだけで、`u-agent`の読取りは許され、属性は欠けたまま）。確かめた後、元に戻した。欠陥注入の1・2（§5）が、この試験で検出される。
- `pnpm test`は752件（RV-03の751件に1件を足した）。

## 5. 欠陥注入

`node scripts/fault-injection.mjs <ID> --allow-dirty --json <file>`。各一覧のbaselineはpassした。

| 一覧 | 結果 |
|---|---|
| RV-04（新規、4件。段: host.test） | 4/4を検出 |
| G1-03c（変えていない。`upstream.mjs`を触る項目がある） | 36/36を検出 |

| # | 欠陥 | 結果 |
|---|---|---|
| 1 | 型の違う属性を落とす（直す前） | 検出（host.test） |
| 2 | 型の違うfieldを落とす（直す前） | 検出（host.test） |
| 3 | nullの属性を落とす | 検出（host.test） |
| 4 | ない属性もundefinedで写す | 検出（host.test 2件） |

## 6. 確かめたこと

| コマンド | 結果 |
|---|---|
| `pnpm test` | 752/752 pass |
| `pnpm run package:check` | pass |
| 欠陥注入 RV-04・G1-03c | §5 |
| `cd docs/plan/v0.1 && shasum -a 256 -c MANIFEST.sha256` | 29件OK |
| `git diff --check` | 問題なし |

- `pnpm run test:postgres`は流していない（このdeltaはPostgreSQLの経路に触れない）。

## 7. 安全上の残余リスク

- `toLoaded`はホストの関数である。他のホストの写像が型の違う値を落とせば、同じ迂回が起きる。facadeの`upstreamLoad`の文書に書いた。release noteの「誤りやすい使い方」にも書く（DOC-17 §4.2のR-12の2と同じ項）。
- 型の違う値が1つあれば、そのチケットの読取りはいつも404になる（全体拒否）。upstreamの答えの型の誤りは、ホストのログ（`INVALID_INPUT`・`INVALID_SOURCE`）で見つける。

## 8. 次

- RV-05（R-07、R-12の5）。

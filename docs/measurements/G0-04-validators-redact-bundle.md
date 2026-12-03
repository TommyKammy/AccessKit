# G0-04 | Ajv生成validator・redact・配布物と性能の初期計測

- 実施日: 2026-12-03 JST
- 受入: Q02
- コード: `poc/g0/scripts/build-validators.mjs`、`poc/g0/scripts/measure.mjs`、`poc/g0/test/redact-validators.test.mjs`
- 生データ: `poc/g0/out/measure.json`（`pnpm measure`で再生成。gitignore対象）
- 環境: Node v26.13.0、darwin-arm64（Apple Silicon）、esbuild 0.28.2。他プロセス稼働中の通常状態（負荷・温度は未制御）

## 1. Ajv standalone（ADR-004）

| 項目 | 結果 |
|---|---|
| クラス | `ajv/dist/2020.js`（policy/catalog schemaがdraft 2020-12のため） |
| 設定 | `strict: true`、`$data: false`、`validateFormats: false`、`code.esm: true` |
| 生成物 | policy・catalogの2関数、約96 KiB（未minify、schema本文の埋込みを含む） |
| runtime helper | `ajv/dist/runtime/equal`（`uniqueItems`、fast-deep-equal）、`ajv/dist/runtime/ucs2length`（`maxLength`） |
| **不具合** | `code.esm: true`でも helper を `require()` で読み込むコードが出力され、ES moduleとして実行すると失敗する |
| 対応 | build scriptで、許可したhelper 2種の`require()`だけを静的`import`へ書き換え、未書換えが残ればbuildを失敗させる |
| 動的コード | 生成物に`new Function`/`eval`なし（テストで確認） |
| `maxLength` | code point数で数える。CJK 2,048文字（6,144 bytes）がschemaを通過するため、byte上限はsemantic validationで必須（テストで確認、P16で拒否） |

## 2. @pinojs/redact 0.4.0（ADR-005）

| 項目 | 結果 |
|---|---|
| 形式 | CJSのみ（ESMはNodeのCJS相互運用で読込み可） |
| 既定（`serialize`=JSON.stringify） | 入力を変更せず、指定pathを置換した文字列を返す |
| `remove: true` | キーを出力から除去 |
| `serialize: false` | 返り値に`restore()`があり**元の値を復元できる**。変更していない部分木は**入力と参照を共有** |
| 判断 | 境界外へはserialize済みbytesだけを出す必要がある。I1のDTOは平坦なscalarなので、固定文字列の置換で足りる。**D1-02ではredactを導入延期とし、許可リスト投影＋固定マスクを推奨**（02 §2.4の条件どおり） |

## 3. 配布サイズ（esbuild bundle、minify、ESM、platform neutral、gzip level 9）

| profile | min bytes | gzip | 目標（08 §2） | 判定 |
|---|---:|---:|---|---|
| core only（evaluator） | 6,408 | **2.3 KiB** | ≤20 KiB、外部依存0 | 目標内（依存0） |
| validators only | 63,835 | 7.4 KiB | — | |
| CASL provider only | 18,640 | 6.6 KiB | — | |
| AuthZ（core + validators + CASL） | 89,078 | **16.1 KiB** | ≤60 KiB | 目標内 |
| AuthZ + redact | 94,204 | **17.7 KiB** | ≤100 KiB（投影・enforcement込み） | 参考値（投影・enforcement未実装） |

## 4. 性能（3回の独立プロセス、各warm-up 1,000回＋計測10,000回）

hot authorize（compile済み、32 rules、各4条件、主体のroleは3つ）。単位µs、3回の範囲。

| provider / ルール構成 | p50 | p95 | p99 | 目標 |
|---|---:|---:|---:|---|
| CASL / eqPrincipalIdなし | 10.7〜11.8 | **14.1〜15.0** | 41.3〜45.7 | p95 ≤1,000µs |
| CASL / 半数がeqPrincipalId | 23.2〜23.5 | **29.7〜31.9** | 65.5〜66.9 | p95 ≤1,000µs |
| 参照matcher / 半数がeqPrincipalId | 7.3〜7.4 | 8.9〜9.9 | 11.5〜13.6 | （比較用） |

compile（256 rules、schema + semantic + catalog照合 + provider変換）。単位ms。

| provider | 初回 | warm p50 | warm p95 |
|---|---:|---:|---:|
| CASL | 3.48〜3.55 | 1.79〜1.83 | 2.03〜2.13 |
| 参照matcher | 1.64〜1.69 | 1.40〜1.42 | 1.68〜1.69 |

所見: 目標に対して2桁近い余裕がある。CASLでeqPrincipalIdを含むと、リクエストごとのability生成で約2倍になる。p99の外れはGC等と推定（未分析）。

## 5. 未実施・限界

- 実consumer（空ディレクトリへのtarball install）での計測は、パッケージが無いためA1-06へ持ち越し。今回はesbuildのbundleで近似した。
- memory（連続実行後のheap/RSS）、cold start（プロセス起動からの初回判定）は未測定。
- 負荷・温度を制御した計測ではない。数値は採否判断用の初期値であり、本番環境の性能を示さない。

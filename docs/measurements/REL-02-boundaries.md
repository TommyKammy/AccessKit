# REL-02　非公開tarballの公開境界の照合（2026-12-22 JST）

[REL-01](REL-01-distribution.md) の `6d72c31` を起点に、`cfdd4e0` で配布検査を追加した。その後POが[ADR-071](../adr/ADR-071-preview-export-boundaries.md)を採択。初回の[配布仕様](../plan/rel-01/distribution.md)に合わせ、旧2入口をコード、宣言、manifestから除外した。全13製品は `0.1.0`、`private: true` のまま。

## 採択後の配布物

| 検査対象 | 採択前 | 採択後 |
|---|---:|---:|
| コードの入口 | 22 | 20 |
| 実行時の名前と宣言上の値 | 136 | 128 |
| 宣言上の型 | 237 | 229 |
| 梱包ファイル | 178 | 176 |
| 利用側のbundle | 25 | 24 |

- [公開API表](../plan/v2-11/public-api.md)の推奨名と[検査用の固定一覧](../../test/consumer/public-surface.json)を照合した。残る20入口の名前は採択前と一致。各パッケージの `./package.json` は別に検査する。廃止した2入口とSecretlintの内部モジュールについて、利用側のNode importとTypeScript NodeNextがともに解決できないことを確認。
- [Retraced](../../test/support/retraced.ts)は監査ポートの利用側として試験用に隔離した。実DBのoutboxとmockによる配送試験を継続し、別の展開先で `node scripts/fault-injection.mjs RV-06` の7件を全件検出。実Retracedへの接続は行っていない。[ADR-048](../adr/ADR-048-retraced-real-integration.md)は保留。
- Secretlintは[内部検査](../../packages/dlp-secretlint/src/range.ts)へ切り替えた。[等価性試験](../../test/dlp/utf16-range.test.mjs)で電話検査器と同じ入力を与え、コードポイントから求めた境界とそれぞれ比較した。空区間、非整数、範囲外、サロゲート分断、対にならないサロゲートも対象。コードポイント変換は[Presidio試験用](../../test/support/offsets.ts)に限定。
- Secretlintのbundleとtarballは固定検査器を参照しない。補足で、`dlp` と `dlp-secretlint` の実tarballだけを別途展開し、導入済みの固定版 `@secretlint/core` を参照させた。電話検査器が解決できない環境でも、絵文字の後の合成文字列を正しい区間で置換した。
- 再梱包した13件のSHA-256が標準構成と一致。75組のJS・宣言と各単位のLICENSE・package.jsonの計176ファイルを確認した。凍結fixture・参照ホストのfixtureとDDL計10ファイルの原文、代表的な合成ID・表定義・試験用封印名、Retracedと旧位置変換の名前はなかった。文字列照合は変形された任意の断片を網羅しない。

## 依存と検証環境

macOS arm64、Node 26.13.0、pnpm 12.23.0、使い捨てPostgreSQL 17.12 UTF8。Git履歴や導入済み依存を含まない各展開先で `pnpm install --offline --frozen-lockfile --ignore-scripts` を使用した。

- ルートのlockからSecretlintの固定検査器へのリンクだけを削除。SHA-256は `8f204a84995fd16e7f9aaca9df145a8256bea5908ac01673bc1ed953ad6ff896`。
- `pnpm run package:check -- --offline --prepare-lock` で生成した[利用側3構成](../../test/consumer/locks/)を導入前に比較。標準・PG付きは同じ製品間参照の削除各1行のみ。Gateway単体のテンプレートは同一。ルートのlockを審査入力に含むため全3構成の審査値を更新。外部依存の版・integrityは不変。
- `pnpm run sbom:workspace` の[今回の記録](REL-02-workspace.cdx.json)を別の展開先でも再生成し、59コンポーネントと依存グラフが一致。REL-01との差は識別子・生成日時、2製品の説明、製品間の依存1件の削除。
- `pnpm run package:check` の標準・PG付きで上記の配布検査、Gateway単体、Web 9単位、24 bundleが合格。PG付きでTicketとProjectの実HTTP・分類変更・配送も確認。
- `pnpm run test:presidio` と `pnpm run test:ticket` が合格。実Presidio起動・再起動の5条件で初回一覧と詳細がすべて200。ProjectとTicketの検出・停止時取消、Ticketの再送・配送も確認。
- 初回の通常seedは926件中1件失敗。新規試験が参照した `./support/runs.mjs` を既存のseed検査が認識できなかった。試験を既存の `test/dlp/` に移し相対参照と保証表を修正、検査条件を維持して両seedで再実行した。PG・実サービス・配布検査の対象となる実装、生成物、依存と各実行手順に差分はない。
- 旧資料、保証照合表、凍結29件の照合が合格。外部レジストリ照会、性能計測、実ホスト観測、GitHub Actions、公開は行っていない。

| AK_SEED / AK_RUNS | test | test:postgres | 同コマンドのGate | 生成HTTP | 更新確定 |
|---|---:|---:|---:|---:|---:|
| 20261203 / 2,000 | 926 | 179 | 4 | 2,000 | 52 |
| 20261220 / 500 | 926 | 179 | 4 | 2,000 | 67 |

最終実行の失敗・省略は0件。生成HTTPはGateの内数。[照合処理](../../scripts/check-distribution.mjs)で確認した利用側lockと13梱包のSHA-256を以下に示す。両構成の全tarballが一致した。

```
01501ab07ce252c2497f0abbb9dff1af28f4959f8ceac98dbfa41ae7441b7894  standard
4f22060269327b5691754531b0cfde3711358bbfaa915498754ffd7b900a1f12  postgres
983262371a17867ee8eb4a498c4a04dc7efab22f85bba0a44d15d02d7623231b  gateway-only
00c7477b450fdcf3cbdd3d019cac2780932a8d49580259869ede356757d30af0  @accesskit/audit
fe29290764f29e5c535126d0419e0bc1f918e42c12d82f972db2d066b7040b60  @accesskit/audit-kysely
a02e3c052c263e79a2f46f40cf7c02f11be020426bd3fff6fea7e563a30b937d  @accesskit/contract
3dda237b813c10c6d1b27541afc1afd52f34004568f9988bccc6a2a6f11b03ba  @accesskit/core
4ccaabe5375ae2a761f85954d91b78155016f7d50ba397f2e103231d60235f21  @accesskit/dlp
c8250cb1197d235f700309aa7eacec5d78e8b84cf82b9d1d8244d4d96c306e42  @accesskit/dlp-detectors
a6f66f2a90816bde4d49b55a217174bab350e5d0bef8faeab92e407e2647ae8a  @accesskit/dlp-secretlint
5c37c6489f5ffb2d1e4d05dd4e79d657c2b58de4e82308748ad5d3b8abb249b6  @accesskit/enforcement
a53c23fd165e9adf9b59d746cbbf1e1ece350e19939055c39c2633d8108fd744  @accesskit/gateway
97501ce8321a9f4e6fc615e46f1443b67903c16a1f606a904692bdc02dbe0f1e  @accesskit/identity-jose
d24830f6693af03cec5f41726d9e3afed2d24a140bc76c36c887f278d06f846c  @accesskit/plan-kysely
260b25fd50a280ad671ff50f57eeafda327d56b769a28073a4693fa46f30033b  @accesskit/protector-json
470ee6e651afe32fb87ff8d5ba6bbad582c59afd254e6fa78a0be6aebc8c99e2  @accesskit/provider-casl
```

## 採択前の記録

`cfdd4e0` で旧22入口の検査を追加し、両seedで通常924件、PG 179件とGate 4件、実サービス、標準とPG付きの配布試験が合格。13梱包と利用側3構成のlockはREL-01と一致していた。別の展開先でcontractのビルド出力に `testing.js`、追加の型、追加の実行時exportを個別に加えて再梱包し、ファイル・宣言・実行の各検査がそれぞれ拒否した。当時の保留2入口はRetracedの値5件・型8件とoffsetsの値3件。今回、この2入口だけを除外した。

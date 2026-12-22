# V2-24　製品workspaceと配布試験の依存管理

[初回リリース計画](../first-release.md)の製品ビルドと配布試験を対象とする。[依存の審査結果と検証記録](../../measurements/V2-24-workspace.md)を参照。

## 1. ビルドと依存境界

- [ルートのworkspace](../../../pnpm-workspace.yaml)は開発用ルート、[製品13単位](../../../scripts/product-packages.mjs)、非公開の [reference-host](../../../examples/reference-host/package.json) で構成する。開発と参照ホストはNode `>=26.13.0 <27`。[REL-01](../rel-01/distribution.md)で製品の版を `0.1.0` に、Node範囲を開発環境に揃えた。全単位の `private: true` を維持する。
- インストールには[製品lock](../../../pnpm-lock.yaml)を使う。pnpm 12.23.0とTypeScript 6.0.3を固定し、`pnpm run build` は [ルートのproject references](../../../tsconfig.json) から13単位をビルドする。参照ホストの生成結果は `pnpm run check:generated` で照合する。
- `pnpm run check:boundaries` は [pnpmの実効設定と構成](../../../scripts/check-workspace.mjs)、各manifest、TypeScriptの参照、[ソースのimportと循環](../../../scripts/check-boundaries.mjs)を検査する。製品の直接依存・peerと配布検査は同じ一覧を使う。開発専用依存は実行時の許可に加えない。Gateway本体とFacadeの分離、非公開登録、型のみの依存、生成物とbundleの制約を維持する。
- `poc/g0/` は凍結した別環境。`v2/` は移植元の比較と再現のため旧lockと独立CIを維持していた。旧版のCASL、jose、MCP SDK、テスト用workerdを製品に追加しない。[V2-25](../v2-25/ci.md)でworkerdをルートの開発専用依存に加え、製品lockと利用側3構成の審査値を更新した。[V2-26](../../measurements/V2-26-cleanup.md)で旧workspaceと独立CIを固定履歴に移した。

## 2. 実tarballの検証

ルートから実行する。キャッシュ済みなら配布試験にも `--offline` を渡せる。通常の配布試験とPGを含む試験はどちらもdistを消して再ビルドするため、同一作業ディレクトリでは順に実行する。

```bash
pnpm install --frozen-lockfile --ignore-scripts
pnpm run test
pnpm run package:check
pnpm run package:check -- --ticket-postgres
```

[利用側lock](../../../test/consumer/locks/)は製品から独立した空のアプリの試験用。通常は `standard`、専用PGありでは `postgres` を使い、どちらも別途 `gateway-only` を検査する。後者はGatewayとidentity-joseのみを導入し、任意のFacade用peerが入らないことを確認する。

[配布試験](../../../scripts/package-check.mjs)で全tarballの内容、依存と公開入口を先に検査する。[lock検査](../../../scripts/consumer-lock.mjs)は製品lock、利用側manifest・設定、パック後のmanifestとテンプレートをまとめたSHA-256を [review.json](../../../test/consumer/locks/review.json) と照合する。`LOCAL_ARCHIVE` は該当するローカルtarballごとに1箇所だけ実物のSHA-512に置き換える。外部依存のintegrityは変更しない。`--frozen-lockfile --ignore-scripts` で導入し、書換えがなく直接依存の実体が利用側にあることを確認する。`--json` の `consumer.lock` と `consumer.gatewayLock` に審査値と実行時lockのSHA-256を残す。

## 3. 依存を更新するとき

1. [ADR-019](../../adr/ADR-019-supply-chain-install-policy.md)に従い、製品とツールの候補版、公式npm、公開から14日、配布物の整合性、ライセンス、保守者、公開勧告を確認する。変更した依存・peerと製品境界の理由を記録する。
2. 審査済みの製品環境で `pnpm run package:check -- --offline --prepare-lock` を実行する。キャッシュが不足したときは外部接続の許可範囲で `--offline` を外す。3つの `*.yaml.proposed` と審査用ハッシュを生成する。既存候補は上書きしない。候補のインストールと実行は行わず、配布試験の合格に数えない。
3. 製品lockと候補のpnpm部分、外部の版・integrity・依存先・peer解決、ローカルアーカイブの集合を照合する。差があれば採用前に再審査する。審査後に対応するテンプレートと `review.json` を一緒に更新する。ハッシュは変更の検出に使う。審査自体は差分と記録で確認する。
4. [公開候補用の審査値](../rel-07/publication.md)は通常版とは別に確認する。テンプレートが一致しなければ中止する。上記2通りの配布試験を通常版と候補版の双方で実行し、[実行環境別の検証表](../v2-12/runtime-matrix.md)に従って回帰、SBOM、結果と省略理由を更新する。撤回時は製品設定・依存・利用側lockと審査値を同じ候補に戻し、空の環境で再実行する。

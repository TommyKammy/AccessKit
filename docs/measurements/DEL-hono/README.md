# PR #116 の Hono 更新（2026-12-28）

[依存監査](https://github.com/TommyKammy/AccessKit/actions/runs/51581761402/job/159425275924)で [GHSA-fchq-xxfc-3c5m](https://github.com/advisories/GHSA-fchq-xxfc-3c5m) が1件あり、Gateway を 4.13.23 から修正版 4.13.26 に固定した。ADR-019 の14日を満たす。公式 npm の版・ライセンス・保守者数・整合性と GitHub Advisory Database の該当なしを dependencies.csv に記録した。その他の依存は V2-24 の記録を引き継ぐ。

通常版と候補版の3種類の導入用ロックを再生成し、変更が Hono の版・integrity とその参照だけであることを確認した。pnpm audit は0件。workspace.cdx.json は pnpm run sbom:workspace、distribution.cdx.json は候補版の標準構成をオフラインで梱包・再導入した際の検証用出力。公開済み v0.1.0 の配布物や証跡は変更しない。

# REL-07　初回公開に向けたオフライン梱包と照合（2026-12-22 JST）

[REL-06](REL-06-dependencies.md)の `5be8edf` を起点に、[公開手順](../plan/rel-07/publication.md)と[初回の許可リスト](../../release/preview.json)を整備した。今回は梱包方法と中止条件の検証。ADR-064の正式な公開候補の判定や公開承認は行っていない。

## 確認した境界

| 対象 | 結果 |
|---|---|
| ソースと通常梱包 | 製品13件、ルート、参照ホスト、PoCの非公開設定を維持。製品manifest、コード、依存、lockに差分なし。通常梱包13件と利用側lock 3件は[REL-02](REL-02-boundaries.md)、配布用SBOMとNOTICEは[REL-06](REL-06-dependencies.md)と一致。 |
| 公開候補のコピー | 検査した非公開梱包から13件を作成。各manifestの `private` と `publishConfig` のみ変更。レジストリは公式npm、公開範囲はpublic、配布タグ案はpreview。JS、宣言、LICENSEは元と同じバイト列。[許可リストの試験](../../test/scripts/preview.test.mjs)で対象外、重複、版・順序・宛先の変更を拒否した。 |
| 利用側の審査 | `--candidate --offline --prepare-lock` で3構成とも既存のテンプレートと一致。外部依存の解決は不変。新しいmanifestを含む[候補専用の審査値](../../test/consumer/locks/candidate-review.json)を[通常版](../../test/consumer/locks/review.json)から分けた。提案処理は試験の合格に含めない。 |
| 配布検査 | 通常版・候補版について、標準・PG付きの計4回を実行。各回でQuickstart、Gateway単体、型、20入口、実行時128件、型229件、Web 9単位、24 bundleを照合。PG付きではTicketとProjectの実HTTPと配送も確認。候補のSBOMはREL-06と比べ、13製品の梱包ハッシュだけが変わった。 |
| 中止 | 候補用の検査で通常報告の混入、同一出力先の再利用、失敗報告、タグ変更、通常の審査値混入2件、余分な梱包、tarball・NOTICE・SBOMの内容変更、欠落、シンボリックリンクの計12条件を別のコピーで試した。全件で拒否し、復元後は合格。オフライン指定なし、出力先なし、作業用ファイルの保持指定、workspace内の出力先も拒否。 |

## 回帰検証

macOS arm64、Node 26.13.0、pnpm 12.23.0、TypeScript 6.0.3、使い捨てPostgreSQL 17.12 UTF8。Git tree `5600ac8f7efdf26e9b5d4801eab3d0d859df1a76` を系列ごとに別の空の場所に展開し、`pnpm install --offline --frozen-lockfile --ignore-scripts` から実行した。

- `pnpm run test:presidio` と `pnpm run test:ticket` を他の重い試験と分離。新規起動、両サービス再起動2回、Analyzer単独、Anonymizer単独の初回Contactページは172、142、140、136、123 ms。初回のTicket一覧と詳細は全条件で200。ProjectとTicketの検出・停止時の取消、再送・配送も合格。
- `pnpm run build` と `pnpm run test` で型・生成・境界と各試験を確認。`pnpm run sbom:workspace` の59コンポーネントと依存グラフはREL-02と一致。旧資料、保証照合表、凍結29件を照合。
- 手順書を加えたGit tree `e9ffb76426d03fde2335efcb305218f3ed86f06f` から別のクリーンなローカルチェックアウトを作り、[第2節](../plan/rel-07/publication.md)のコマンドをそのまま実行した。開始時・終了時のHEAD、作業ツリーと入力ハッシュを照合。候補の標準・PG付き構成と保存ファイルの照合結果は、先に検証したものと一致した。
- CIのYAMLを読み込み、配布ジョブで使うコマンドをローカルで確認した。GitHub Actions、正式な性能試験、独立レビュー、実ホスト観測は行っていない。

| AK_SEED / AK_RUNS | test | test:postgres | 同コマンドのGate | 生成HTTP | 更新確定 |
|---|---:|---:|---:|---:|---:|
| 20261203 / 2,000 | 936 | 179 | 4 | 2,000 | 52 |
| 20261220 / 500 | 936 | 179 | 4 | 2,000 | 67 |

表の失敗・取消・省略は0件。生成HTTPはGateの内数。

## 公開前に残る確認

非公開の報告窓口は未開設。npmの管理主体と実際の公開権限は未確認。公開前に名前と権限を再確認し、REL-08の復旧手順とADR-064の全証跡を揃える。今回の照合では認証、権限変更、タグ作成、GitHub Release、npm公開を行っていない。

## 検証した候補のSHA-256

以下は手順検証の記録。検証用の一時梱包は削除した。正式な候補では、同じコミットから再生成した実物と照合結果を組にして保存する。

```text
b684aa2044dc71dedf48d82e43ea6eaa5609bfc1db63ec55f2b65bbb26789370  standard
8d214b1b2c18741e8505c9716c0983bd25fb5643f2ab71031a8a63098204434f  postgres
d16561dc5112e635984ca417d5cc5754fe10d03062037f11a220bbb93af18470  gateway-only
cc9be474ef962e6e2e7a8b032c0a8faf553096c5edee2b87d5b54a29756e45ce  sbom
89cb0d341cb3a355d0b1572f4294759c62ce4f0ebb5a80dde0aa8f0e1deae1f6  notice
fa19d220f1b0bbd6b34a51da84191f90e7dcfe98e906d9afac0ceb69a7dc535e  @accesskit/audit
f1c0c01e8dde2c767de19ffe5b52fd2f47d98c344bb5ec66a160173086ba850b  @accesskit/audit-kysely
a83feedf12aed752751831c5e9bd5ae90f2a73929a24fc5de8110163f32e80cf  @accesskit/contract
77b48dc830bb443c171ab5bc9da7e6f1ba1c3e259e58d9549942b23d63abc402  @accesskit/core
fac7f2a1995c04a6601535b04a1310f93fd00f934073462bcffff9ecdc5d09bb  @accesskit/dlp
49e39588a36b0feff9dd8febdb78a36c1c5f11795e8718466efc75cd9d6a3bde  @accesskit/dlp-detectors
fd4c6513b3e5ff67413ef0db697f39d1a5f623cc2ba1dbbb7eee3d5bac738184  @accesskit/dlp-secretlint
3d1f0789f81c18d6083aa21a787456688bace29d76001d66a1927280ccc2e300  @accesskit/enforcement
f74e273b70601fb46a25a0aa3b0bb50b15f36242bb83d41afc50f2cc313c15e8  @accesskit/gateway
f899e8e1c0b4f088853b15995fb8511670d07fc6d0d784d75824097e8438dae7  @accesskit/identity-jose
71567a1de5f0ad9b77310131f36e1d289d3f74534e75356d13b05739c24d8fb6  @accesskit/plan-kysely
0acfc77f3fd699b2ff45bf82d594a5a6e5d7b7422e6fce587f184c72c321e44a  @accesskit/protector-json
bda743c4823c26b8c21f8eed1009e7e97d3c71c2c3b763565f902a3009ad25b3  @accesskit/provider-casl
```

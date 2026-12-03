# 07 | 開発環境（Apple Silicon）・配布・運用

## 1. 前提

Apple Silicon（arm64）のmacOS開発機。macOSの版、実際の空き容量、既存VM設定、Node、pnpm、Git、Dockerの実体は未確認。G0では現在の環境を壊さず確認する。主開発はネイティブarm64 Node.js。コンテナは参照PostgreSQL、Retraced、Onyx、Presidio等の結合試験が必要な時だけ。外部AIモデルは初期に不要。

| 項目 | 推奨初期値（確定はG0） |
|---|---|
| Node | 2026-12時点のリリース状況をG0-01で確認して決める。Node 26がActive LTS、24がMaintenance LTSになっていれば、新規プロジェクトは26を第一候補、24を互換試験対象とする（EOL時期と依存のenginesを照合） |
| Package manager | pnpm、正確な版をpackageManagerで固定 |
| 言語 | TypeScript strict / ESM / NodeNext、pure coreのlibはES2022以上の必要最小範囲 |
| テスト | Vitest、fast-check、必要時Playwright（U1） |
| Build | tsc project references、esbuildで配布consumer計測 |
| Local DB | I1はNode組込SQLite（`node:sqlite`）の対応版または小型参照driver。採用Nodeでのstability level・実験的警告の有無をG0-01で確認。PostgreSQLは後続結合 |
| Colima | 専用profile、8 vCPU / 16 GiB / disk 100 GiBを出発点（余裕を確認） |
| 外部サービスPoC | Onyx/Presidioの必要時に専用profile 8〜16 vCPU、32〜64 GiBを上限候補に実測調整 |

これは割当案であり実測要件ではない。開発機のメモリ全量をVMに割り当てない。Apple Siliconでupstream imageのarm64 manifestを確認。amd64のみなら隔離したemulationの可否と性能を評価し、必要なら別Linux x86_64環境を使う。NVIDIA CUDA前提のモデルはApple SiliconのGPUと同一ではない。初期はmock/CPU小規模モデル、NeMo/NIMは必要性確定後。

## 2. 起動前の調査（読み取り中心）

```sh
uname -m
sw_vers
sysctl -n hw.memsize
df -h .
node --version
pnpm --version
git --version
colima list
docker context ls
```

利用するNodeは現在のsupported LTSとライブラリのenginesを照合し、fnm/mise等の既存バージョン管理に合わせて選択（新規ツールは不要なら導入しない）。既存repoのルートで `git status --short --branch` とHEADを確認。新規なら別directoryを作る。既存開発ディレクトリ・Docker context・portsを上書きしない。

任意の結合試験用VM（空き容量と既存profile名を確認後のみ）:

```sh
colima start --profile accesskit-dev --arch aarch64 --cpu 8 --memory 16 --disk 100
colima status --profile accesskit-dev
docker context ls
```

実際のcontext名を確認し、`docker --context <verified-context> ...`で対象を指定。compose project名を専用にし、portは127.0.0.1へのbind、他サービスと衝突しないものを選ぶ。cleanupは自分のproject/profileのみ。共有volumeや既存VMの削除は禁止。

## 3. 新規リポジトリの骨格（G0後）

本パックの扱い（提案、G0-01で確定）: リポジトリを初期化したら、本パックを `docs/plan/v0.1/` にそのまま取り込み凍結する（MANIFEST.sha256で同一性を確認）。以後の設計変更はリポジトリ内のADR（`docs/adr/`）と契約・fixtureの差分で行い、パックは編集しない。パックの草案ADR（docs/adr/ADR-012〜018）はリポジトリの`docs/adr/`へ移してから採否を決める。

```text
AccessKit/
  AGENTS.md
  package.json
  pnpm-workspace.yaml
  pnpm-lock.yaml
  tsconfig.base.json
  packages/
    core/
    provider-casl/
    validator/
    protector-json/       # D1
    enforcement/          # E1
  examples/reference-host/ # I1
  test/{unit,contracts,property,integration,consumer}/
  docs/{adr,contracts,security,measurements}/
  scripts/{package-check,measure,dependency-check}/
```

必要なPhaseになってからpackage追加。初期package.jsonはprivate、version 0.0.0、publish禁止。採用候補をすべてインストールしない。G0で確定した正確な版とlicense/lockを記録し、初回導入は担当者が内容を確認する。install scriptは原則無効、必要なbuild scriptのみレビューして明示許可。外部取得や依存が組織ポリシーで拒否されたら設定を回避せず停止。CIは固定lockfile。ローカルとCIでバージョン・architectureを記録。

```sh
# lockfileがG0で確定した後の再現手順（本パックにlockfileはない）
pnpm install --frozen-lockfile --ignore-scripts
pnpm verify
pnpm package:check
pnpm test:integration
```

上記のverify等は実装する予定のscript。G0で既存のpnpm/TSツールに合うコマンドを確定し、存在しないscriptを実行済みと書かない。

## 4. CI / 成果物

- PR: lint/typecheck、unit/contract/property、dependency boundary、build、package consumer、SBOM/license/advisory。未検証をpass扱いにしない。G0でCI arm64/macOSとLinux x64の対象を決定。Node LTSのパッチ版を固定しアップグレード時に全回帰。
- integration: SQLiteの専用temp dir、PostgreSQL/Retraced/Onyxは必要Phaseだけ独立job。実credentialなし。コンテナはdigest固定。外部通信が必要な試験と完全offline試験を分離。cleanupは所有markerと専用dir/projectで限定。
- 配布: ESM exportsと.d.ts、tarballを空の外部consumerへinstallしてimport/compile/実行。workspace sourceへの偶発fallbackを禁止。pure coreの実依存グラフと生成validatorのhelperを確認。Node/Workers等は実検証した組合せだけsupportedと記載。Worker/Cloudflareへのデプロイは別承認。
- 計測: 08参照。上流のbench数字を本製品の数字に置換しない。入力・policy・build hash・CPU/architecture・Node・試行数・raw samplesを記録。実環境との差を明示。

## 5. 運用の前提

productionはMac上の開発環境ではない。参照SDKはホストアプリに組込み、Gatewayはprivate network、TLS・秘密管理・egress制御・ログ保管・監視・backupをホスト側で設計。Onyx/Presidio/Retracedは必要なものだけ独立稼働。必須DetectorやPIPの障害は安全側に倒し、通常業務全体の不必要な停止はprofile分離で避ける。アップグレードはpolicy/adapterの意味論回帰とshadow比較、段階rollout、rollback用の固定buildとpolicy snapshotを維持。権限剥奪後に旧policyへ自動rollbackしない。

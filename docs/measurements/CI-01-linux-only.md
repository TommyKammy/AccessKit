# CI-01 | CIをLinuxだけにする

- 実施日: 2026-12-16 JST
- ブランチ: `ci/01-linux-only`（main `ee7fe9b`の上）
- 位置付け: POの決定（2026-12-16）。AccessKitを実際に使うOSはLinuxである。repositoryをprivateにすると、macOSのrunnerはLinuxよりはるかに高くつく。
- 関係: ADR-031（D1/E1 Gateの判定。CIで性能の予算を判定する）、A1-06（CIの導入）、07 §4・08 §1

## 1. 変更範囲

| ファイル | 内容 |
|---|---|
| `.github/workflows/ci.yml` | matrixから`macos-15`を外し、`ubuntu-24.04`だけにした。PostgreSQLの統合試験の`if: runner.os == 'Linux'`は不要になったので外した。冒頭に理由を書いた |
| `docs/adr/ADR-031-d1-e1-gate-checks.md` | CIのOSの記述を、今の形に直した（CI-01まではmacos-15でも実行した、と残した） |

- matrixは1つのOSで残した。jobの名前（`verify (ubuntu-24.04)`）は変わらない。
- 手順（install、`pnpm test`、PostgreSQLの統合試験、`package:check`、`bench`、`pnpm audit`）と夜間の実行は変えていない。

## 2. 確認

- mainのbranch protectionと、repositoryのrulesetを読んだ（`gh api`の読取り）。どちらもなく、必須のcheckに`verify (macos-15)`はない。macOSのjobがなくなっても、PRのmergeは止まらない。
- 試験とscriptの中に、ワークフローのOSを読むものはない（`ci.yml`・`macos-15`の検索）。
- CIの結果は、このPRのCIで確かめる。

## 3. 安全上の残余リスク

- **macOSはCIで確かめなくなる:** macOS（darwin-arm64）での動作は、開発機での実行だけで確かめる。
  - 過去にmacOSのCIだけで見つかった不具合がある。例えば、FIX-01の413の競合は、macOSのCIで約40回に1回だけ再現した。
  - 同じ種類の、OSに依存する不具合は、開発機で再現しない限り見つからない。
- **x64とarm64:** CIはLinux x64だけになる。arm64は、開発機のdarwin-arm64だけで確かめる（Linux arm64は確かめていない）。
- **過去の記録:** 過去の記録（A1-06、E1-04、I3-03bなど）のmacOSのCIの記述は、その時点の事実として残す。

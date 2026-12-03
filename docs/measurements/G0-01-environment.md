# G0-01 | 環境と作業領域の確認

- 実施日: 2026-12-03 JST
- 方法: 読み取りのみのコマンド（07 §2）。既存VM・コンテナ設定・portsは変更していない。
- 受入: Q02（環境部分）
- 公開範囲: このリポジトリはpublicのため、開発機の機種・メモリ・ディスク・既存VM/profile名・listen portは記録しない（AGENTS.md）。確認はローカルで実施済み。

## 1. ホスト

| 項目 | 値 |
|---|---|
| OS / arch | macOS / arm64（Apple Silicon） |
| 空き容量・メモリ | G0の試作・計測と後続のコンテナ結合試験に十分であることを確認（値は非公開） |

## 2. ツールチェーン

| ツール | 版 | 備考 |
|---|---|---|
| Node.js | v26.13.0（`process.release.lts = "Lithium"`） | バージョン管理ツールなし |
| npm | 11.20.0 | registry `https://registry.npmjs.org/` |
| pnpm | 12.23.0 | registry同上。corepackなし |
| git | 2.54.0 | |
| gh | 2.89.0 | github.com 認証済み（https） |
| Node同梱のSQLite / OpenSSL | 3.54.1 / 4.1.0 | `node:sqlite` の `DatabaseSync` がフラグなしでロード可能（stability levelはI0着手時にNode docsで再確認） |
| Colima / Docker CLI | 0.9.1 / 29.2.0 | AccessKit用のprofileは未作成。結合試験では専用profileを作成し、`docker --context` を明示する（07 §2） |

## 3. Nodeの選択（07 §1の判断）

Node 26.13.0 がLTS（Lithium）として導入済み。新規プロジェクトのため **Node 26 LTSを第一候補**とし、`engines` と `packageManager` はG0-05で固定する。Node 24（Maintenance LTS）を配布物の互換試験対象にするかはG0-05でPOが判断する（ローカルには未導入）。

## 4. リポジトリ

| 項目 | 値 |
|---|---|
| remote | `https://github.com/TommyKammy/AccessKit`（**public**、MIT、default branch `main`） |
| 取込み時のHEAD | `6160970 Initial commit`（LICENSEのみ） |
| ローカル | 開発機の作業ディレクトリ（空ディレクトリへcloneで作成） |
| 作業ブランチ | `g0/foundation` |
| パック取込み | `docs/plan/v0.1/` に公開版（v0.1.1-public）として取込み。`shasum -a 256 -c MANIFEST.sha256` 全件OK |

## 5. 注意事項

- 既存サービスがlistenしているportがあるため、結合試験のportは127.0.0.1へのbindで、衝突しないものを選ぶ。
- G0のtime-box（09 §5）は未設定。POの判断事項。

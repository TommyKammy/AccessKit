# V2-13　MCP・代理実行の保存表と復元手順

[ADR-068](../../adr/ADR-068-deferred-mcp-delegation.md)の付属資料。2026-12-21 JST、POが提案どおり採択した。[今回の照合結果](../../measurements/V2-13-scope.md)を別に記録した。

## 1. 保存先と識別子

**読み直す設計と期待値はこの表、実行可能な原本はマージ済みの[固定コミット](https://github.com/TommyKammy/AccessKit/commit/e35bfe8eca8f51d578731d7ff16960611267d0d8)の `v2/` と `.github/workflows/accesskit-v2.yml` に置く。** 後者は候補識別にも必要。作業ブランチ名、移動するmain、ローカルの未追跡ファイルを復元元にしない。初回製品のビルド、通常の試験と利用者のインストールは、この復元を必要としない。

| 照合項目 | 固定値 |
|---|---|
| Git commit | `e35bfe8eca8f51d578731d7ff16960611267d0d8` |
| `v2/` のGit tree | `f3effb2afb53fb8b5b4fbfd26b78392bfaff5a25` |
| 専用workflowのGit blob | `96497de17592897f169b5e02574ac0467ddd5457` |
| `identifyCandidate().source` | `16eb5bf6429bba45c7cdd56e71fc093f181a7f210f2c08a63d4bd3ec6e896662` |
| `identifyCandidate().lock` | `5c8d9b779c58109d21d112cfdeb68fd72d4d9418c4b9cd27cc0fdd2b4d6485ad` |
| `test/consumer/consumer-lock.yaml` のSHA-256 | `903e2aaf0a4733389249cf3dac9211fd3a534ab6db92ee2ea1dfad297d9767a8` |

## 2. 保存表

パスは復元した `v2/` を起点に読む。設計の入口は `AGENTS.md`、`docs/adr/ADR-001-why-accesskit-v2-over-raw-casl.md`、`docs/security/THREAT_MODEL.md` のT-03・04・08・09、`docs/plan/option-d.md`、`docs/plan/d03-host-contract.md`、`docs/plan/d10-scope.md`。性能追求の保留と当時の判定は `docs/adr/ADR-002-pause-performance-tuning.md` に記載している。

固定コミットの `v2/` に測定原票は含まれない。現行リポジトリの[履歴索引](../../history/README.md)と[公開済みの検証記録](../../measurements/)から、[原票の保管方針](../../measurements/V2-01-intake.md)と[復元時の照合結果](../../measurements/V2-13-scope.md)を確認する。

| ID | 設計・合成試験の所在 | 保留する期待値 | 本人HTTPに残すもの |
|---|---|---|---|
| M1 | `packages/contract/src/context.ts`, `packages/contract/src/jwt.ts`, `packages/contract/test/contract.test.ts`, `packages/enforce/test/hono-adapter.test.ts` | 本人とactorの区別、委任の解析、多段委任拒否、MCPへのチャネル固定 | V2-14・18で分類・公開Schemaと本人確認を分離。HTTP非対応資格と代理資格を拒否 |
| M2 | `packages/authz-casl/src/delegation.ts`, `packages/authz-casl/test/delegation.test.ts`, `packages/authz-casl/test/provider.test.ts`, `packages/authz-casl/test/property.test.ts` | 本人と実効権限を独立に評価し両方が許す範囲に制限。空のロールまたはscopeでは許可しない。代理のSQLと実体判定の一致 | [V2-15で本人の必須拒否、テナント境界、項目上限、NULLを含む行集合を独立モデル・実PGと照合](../../measurements/V2-15-authorization.md) |
| M3 | `packages/adapter-mcp/src/adapter.ts`, `packages/adapter-mcp/test/mcp-adapter.test.ts`, `examples/v2-mvp/src/ticket.mcp.ts`, `examples/v2-mvp/src/project.mcp.ts` | 実JSON-RPCの `tools/list` と `tools/call`、委任必須の構成、入力上限、メタ非開示、保護済みの応答、二主体監査 | MCPの登録処理とSDKは持ち込まない。V2-14・18で公開メタ除去、閉じた入力、封印済み応答を維持 |
| M4 | `packages/protect/test/protector.test.ts`, `packages/enforce/test/enforce-read-list.test.ts`, `packages/enforce/test/enforce-write.test.ts`, `packages/enforce/src/audit-pg.ts`, `packages/enforce/src/telemetry.ts` | 代理固有の項目制限、取得上限、必須DLP、actorの監査と非機密の計測 | V2-16〜19でネスト・配列、必須検査、応答と監査の分離、取引・取消を移植 |
| M5 | `test/gate/ticket-model.ts`, `test/scripts/ticket-model.test.ts`, `test/gate/contract-negative.gate.test.ts`, `test/gate/single-source-propagation.gate.test.ts`, `test/gate/stored-column.gate.test.ts` | 代理を含む独立した期待表と分類変更前後の非開示 | V2-20〜23で本人の許可・拒否と実列からの伝播を再現。代理分を除いた後も初回の生成2,000件以上を満たす |
| M6 | `test/gate/d07-host.ts`, `test/gate/d07.live.test.ts`, `test/gate/d09-freshness.live.test.ts`, `test/gate/d10.live.test.ts`, `test/gate/d11.live.test.ts`, `test/gate/d12.live.test.ts` | 代理MCPの一覧・詳細、失効、障害、Project、観測と監査の期待値 | 共通のHTTP部分を操作ごとに移植。旧5経路はHTTP 3＋MCP 2。新5経路の残り2つは受領証照会で、別に試験する |
| M7 | `scripts/package-check.ts`, `test/consumer/smoke.ts`, `test/consumer/consumer-lock.yaml`, `pnpm-lock.yaml`, `docker-compose.yml` | MCP SDK 1.32.2と旧5パッケージの利用側、Nodeとworkerdの代理例 | V2-24・25で製品lockと利用側lockを再審査。Web互換性は本人HTTPの例で確認。旧lockを製品に取り込まない |

表は選別の索引である。復元は共通fixture、DB初期化、試験用の鍵生成、検査器、専用の設定とランナーを含む一式で行う。M1〜M7をそのまま製品依存に追加しない。

## 3. 復元して確かめる

フル履歴のあるリポジトリのルートから、以下を同じBashで実行する。履歴にアクセスできない場合は承認済みの履歴保管先から同じオブジェクトを確保する。代わりに最新ブランチを使わない。Node 22.12.0、pnpm 12.23.0、審査済みの依存キャッシュと固定イメージ、ローカルのDockerとComposeが前提。古い依存を将来実行するときは隔離環境で再審査する。復元場所は製品workspaceの外で、Dockerに読み取り共有できる親ディレクトリを使う。

```bash
set -euo pipefail
rev=e35bfe8eca8f51d578731d7ff16960611267d0d8
workflow=.github/workflows/accesskit-v2.yml
test "$(git rev-parse "$rev:v2")" = f3effb2afb53fb8b5b4fbfd26b78392bfaff5a25
test "$(git rev-parse "$rev:$workflow")" = 96497de17592897f169b5e02574ac0467ddd5457
restore=$(mktemp -d "../ak-v213-replay.XXXXXXXX")
git archive "$rev" -- v2 "$workflow" | tar -xf - -C "$restore"
cd "$restore/v2"
test "$(node -v)" = v22.12.0
test "$(pnpm -v)" = 12.23.0
unset DATABASE_URL RUN_LIVE_PRESIDIO
export AK_SEED=20261220 AK_RUNS=500 AK_GATE_RUNS=2000
pnpm install --offline --frozen-lockfile --ignore-scripts
node --import tsx --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { identifyCandidate } from './scripts/candidate.ts';
assert.deepEqual(identifyCandidate(), {
  source: '16eb5bf6429bba45c7cdd56e71fc093f181a7f210f2c08a63d4bd3ec6e896662',
  lock: '5c8d9b779c58109d21d112cfdeb68fd72d4d9418c4b9cd27cc0fdd2b4d6485ad',
});
assert.equal(createHash('sha256').update(readFileSync('test/consumer/consumer-lock.yaml')).digest('hex'),
  '903e2aaf0a4733389249cf3dac9211fd3a534ab6db92ee2ea1dfad297d9767a8');
JS
pnpm run typecheck
pnpm run test:unit
pnpm run package:check
```

実サービス試験では、先にコンテナから初期化SQLと起動確認スクリプトが通常ファイルとして読めることを確かめる。失敗したらそこで停止する。外部のDBや既存のComposeプロジェクトに接続しない。

```bash
for image in $(awk '/image: /{print $2}' docker-compose.yml); do
  docker image inspect "$image" --format '{{.Os}}/{{.Architecture}}'
done
pg=$(awk '/image: postgres:/{print $2}' docker-compose.yml)
docker run --rm --pull never --network none --user postgres \
  --mount "type=bind,src=$(pwd -P),dst=/check,readonly" --entrypoint sh "$pg" -ec '
  for file in /check/db/001_init.sql /check/db/002_seed.sql /check/scripts/presidio_readiness.py; do
    test -f "$file" && test -r "$file"
  done'
pnpm exec tsx scripts/with-fixtures.ts test:live test:gate
```

試験終了後は一時環境の終了を確認し、復元したディレクトリだけを片付ける。実行結果は[検証記録](../../measurements/V2-13-scope.md)と照合する。欠落や省略があれば対象と理由を記録する。復元できたことは将来の配布や実ホスト接続の承認を意味しない。

## 4. V2-26の前に再確認すること

- リポジトリのルートで、削除直前の候補に対して `git diff "$rev" HEAD -- v2 "$workflow"` を確認する。M1〜M7に関係する変更があれば、その変更も含む到達可能なコミットを追加で固定し、識別子・手順・結果を同時に更新する。元の復元記録は残す。
- 各行に移植先の試験ID、結果、保留部分を対応付ける。本人HTTPの代替試験がない行は削除不可。旧版のMCP成功試験だけをスキップして本人HTTPの合格としない。
- 実行用workspaceを消した後もこの文書、固定履歴、検証記録、[ADR-036](../../adr/ADR-036-actor-and-delegation.md)を参照できることを確認する。復元用の依存を通常のCIや公開物に混ぜない。

[V2-26の確認結果](../../measurements/V2-26-cleanup.md)にGitHubでの置換確認、固定履歴との差、M1〜M7の引継ぎ、撤回と削除後の試験を記録した。

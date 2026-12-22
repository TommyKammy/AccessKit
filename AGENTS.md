# AccessKit — repository agent instructions

初期設計の正本は凍結した開発開始パック [docs/plan/v0.1/](docs/plan/v0.1/README.md) です。作業規約は [docs/plan/v0.1/AGENTS.md](docs/plan/v0.1/AGENTS.md) に従ってください。パック内の相対パス（`docs/01_…`、`contracts/11_…`、`fixtures/…`、`planning/…`）は `docs/plan/v0.1/` を起点に読み替えます。

## 作業を始める前に

1. HEAD、作業ツリー、未コミットの変更、関係する契約と受入項目を確認する。リポジトリのルートで[開発・検証ガイド](docs/README.md)の手順を使う。
2. 凍結時点からの変更は[採択済みの設計判断](docs/adr/README.md)と契約・fixtureの差分を読む。初回の対象は[リリース計画](docs/plan/first-release.md)と[公開 API](docs/plan/v2-11/public-api.md)を確認する。矛盾や不変条件の変更が必要な場合は、差分と代替案を ADR に記録し、実装前に PO 判断を受ける。
3. [旧 Option D の記録](docs/history/README.md)は当時の証拠として参照する。旧 ADR の番号、作業規約、Node 22 用コマンドを現行製品に適用しない。旧原票や復元した依存を持ち込まない。

## このリポジトリでの追加ルール

- `docs/plan/v0.1/` は、社内システム名・社内プロジェクト名と開発機の構成を伏せた公開版（v0.1.1-public）。以後は編集しない（MANIFEST.sha256で同一性を確認できる状態を保つ）。設計変更は `docs/adr/` のADRと、契約・fixtureの差分で行う。
- ADRは `docs/adr/ADR-NNN-<slug>.md`。ADR-001〜011はパック02章の表、ADR-012〜018はパックの草案が起点。採否はPOが決める。
- 計測・調査の記録は `docs/measurements/`（環境、依存、PoC結果）。実行していないコマンドを実行済みと書かない。
- G0の試作は `poc/g0/` に隔離する。製品パッケージ（A1以降の `packages/`）から参照しない。
- [REL-12 R-06の方針C](docs/measurements/REL-13-R06.md)に従い、作業単位またはコミット単位で、対象範囲と実装・レビューに使ったサービス名とモデル名を作業記録またはPRに残す。レビュー未実施、モデル名不明、人による担当を区別し、不明な情報を推定で補わない。
- 1 Issue = 1 delta。PRには `Issue /変更範囲 /関係するINV /契約変更 /検証コマンドと結果 /依存差分 /安全上の残余リスク /次Issue` を書く。
- push、PR作成、publish、外部サービス接続はPOの明示指示があるときだけ行う。このリポジトリは **public** なので、実データ・社内情報・認証情報をコミットしない。社内システム名・社内プロジェクト名、開発機の構成（機種・メモリ・ディスク・VM/profile名・ローカルパス・listen port等）も書かない。計測記録の環境はOS・arch・ツールの版までに留める。

## 統合後の作業規約（ADR-064〜073）

- 製品はルートの13単位と非公開の参照ホストで開発する。Node 26.13.0、pnpm 12.23.0、PG 17.12が検証基準。依存は版固定・14日ルール・凍結lock・`--ignore-scripts` を維持する。旧版の復元物、試験専用ホスト、pocを製品・参照ホストの実行依存にしない。
- [保証照合表](docs/plan/v2-22/guarantees.md)のINV-01〜19、V01〜17を維持する。本人HTTPに限定し、検証済みの資格とホストの現行権限を照合する。委任とMCPは[保留](docs/plan/v2-13/deferred-mcp.md)。旧セッションへの転送は禁止。
- 単一定義から分類と閉じた入出力を生成し、公開Schemaから内部メタを除く。テナント分離、必須拒否、一覧と実体の同値性、項目許可、末端検査、必須DLPと期限を維持する。投影・封印済みの応答を再構築しない。
- 更新・受領証・成功outboxは同一取引で確定する。拒否監査、取消、再送・配送と最新性を検証する。監査原文や識別子を応答エラー・計測に含めない。停止時の[撤回手順](docs/measurements/V2-26-cleanup.md)を守る。
- [統合CI](docs/plan/v2-25/ci.md)に従い、生成・型・境界、通常と追加seed、使い捨てPG、実Presidio、実tarballとWebを確認し、省略・失敗を明記する。[ADR-072](docs/adr/ADR-072-preview-http-performance.md) は採択後に新たに固定する初回版候補の一覧20件に限る。[ADR-073](docs/adr/ADR-073-github-preview.md) に従い、現在の候補への追加レビューは終了し、npm公開を保留する。GitHub Pre-release の公開には別途PO承認が必要。性能追求の保留、旧Week 6の判定、実ホスト観測・切替・公開の個別判断は維持する。

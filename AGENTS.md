# AccessKit — repository agent instructions

設計の正本は凍結した開発開始パック [docs/plan/v0.1/](docs/plan/v0.1/README.md) です。作業規約は [docs/plan/v0.1/AGENTS.md](docs/plan/v0.1/AGENTS.md) に従ってください。パック内の相対パス（`docs/01_…`、`contracts/11_…`、`fixtures/…`、`planning/…`）は `docs/plan/v0.1/` を起点に読み替えます。

## このリポジトリでの追加ルール

- `docs/plan/v0.1/` は、社内システム名・社内プロジェクト名と開発機の構成を伏せた公開版（v0.1.1-public）。以後は編集しない（MANIFEST.sha256で同一性を確認できる状態を保つ）。設計変更は `docs/adr/` のADRと、契約・fixtureの差分で行う。
- ADRは `docs/adr/ADR-NNN-<slug>.md`。ADR-001〜011はパック02章の表、ADR-012〜018はパックの草案が起点。採否はPOが決める。
- 計測・調査の記録は `docs/measurements/`（環境、依存、PoC結果）。実行していないコマンドを実行済みと書かない。
- G0の試作は `poc/g0/` に隔離する。製品パッケージ（A1以降の `packages/`）から参照しない。
- 1 Issue = 1 delta。PRには `Issue /変更範囲 /関係するINV /契約変更 /検証コマンドと結果 /依存差分 /安全上の残余リスク /次Issue` を書く。
- push、PR作成、publish、外部サービス接続はPOの明示指示があるときだけ行う。このリポジトリは **public** なので、実データ・社内情報・認証情報をコミットしない。社内システム名・社内プロジェクト名、開発機の構成（機種・メモリ・ディスク・VM/profile名・ローカルパス・listen port等）も書かない。計測記録の環境はOS・arch・ツールの版までに留める。

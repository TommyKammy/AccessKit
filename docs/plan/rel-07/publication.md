# 初回公開の候補作成と中止手順

> [ADR-073](../../adr/ADR-073-github-preview.md)によりnpm公開は保留。0.1.0 の GitHub Pre-release には[専用の確認票](github-preview.md)を使う。第1〜2節の検証結果を維持し、第3〜5節のnpm操作は再開判断と承認まで行わない。

[ADR-064](../../adr/ADR-064-first-release-policy.md) に従い、候補の作成、公開の判定、POの公開承認、外部への反映を分ける。この手順のコマンドは梱包と照合まで。公開処理や認証情報を扱うジョブは含めない。

## 1. 対象と宛先を照合する

[許可リスト](../../../release/preview.json)は初回の13件を依存先から順に並べている。[配布仕様](../rel-01/distribution.md)の13製品・20入口、版 `0.1.0`、公式npm、公開範囲 `public` を対象とする。Developer Preview の配布タグ案は `preview`。タグを含む宛先の最終決定はPOの公開承認に含める。

- ルート、参照ホスト、PoC、製品のソースmanifestはすべて `private: true` を維持する。通常の配布検査でも非公開を要求する。ワークスペース単位の一括公開やディレクトリからの直接公開は行わない。
- [候補用の処理](../../../scripts/preview.mjs)は、通常の検査を通った梱包のコピーでだけ `private` を `false` とし、`publishConfig` にレジストリ、公開範囲、配布タグを設定する。再梱包した中身を全ファイル照合し、上記以外の差は拒否する。対象外、重複、版違い、依存・peerの順序違反、追加の公開設定やスクリプトも拒否する。
- [通常の審査値](../../../test/consumer/locks/review.json)と[候補の審査値](../../../test/consumer/locks/candidate-review.json)は区別する。外部依存と利用側lockのテンプレートは共通。梱包が変わるので実行時lockと配布用SBOMのハッシュは候補専用となる。

## 2. 同じコミットから候補を二度作る

[開発ガイド](../../README.md)の環境と使い捨てPostgreSQLを用意する。正式な候補はクリーンな専用チェックアウトで、通常の配布検査2構成を済ませてから作る。通常版の凍結lockによる導入だけでは、公開日を照合するメタデータが揃わない場合がある。新規環境では[CIの準備手順](../../../.github/workflows/ci.yml)に従い、通常版の `pnpm run package:check -- --prepare-lock` で利用側3構成のメタデータを準備する。各 `.yaml.proposed` は審査済みテンプレートとの一致を確認して破棄し、導入や審査値の更新には使わない。差分やキャッシュ不足があれば中止し、[依存審査](../v2-24/workspace.md)に戻る。実行前にレビュー対象のコミットと `git rev-parse HEAD` を照合する。

```bash
set -eu
test -z "$(git status --porcelain)"
out=$(mktemp -d)
git rev-parse HEAD > "$out/commit"
shasum -a 256 release/preview.json pnpm-lock.yaml test/consumer/locks/*.json test/consumer/locks/*.yaml > "$out/inputs.sha256"
pnpm run package:check -- --candidate --offline --release-dir "$out/standard" --json "$out/standard.json"
pnpm run package:check -- --candidate --offline --ticket-postgres --release-dir "$out/postgres" --json "$out/postgres.json"
node scripts/check-distribution.mjs --candidate "$out/standard.json" "$out/postgres.json" "$out/standard" "$out/postgres" > "$out/checked.txt"
test "$(git rev-parse HEAD)" = "$(cat "$out/commit")"
test -z "$(git status --porcelain)"
shasum -a 256 -c "$out/inputs.sha256"
cat "$out/checked.txt"
```

両方とも新規の出力先を使う。各構成の `tarballs/` にある13件、`NOTICE`、`distribution.cdx.json` と、親ディレクトリのコミット、入力ハッシュ、2報告、照合結果を一緒に保管する。失敗した場合は途中の出力を使わない。公開時まで変更できない場所に原本を保管し、POの承認記録から対象コミットと照合結果を参照できるようにする。手元のJSONとファイルの一致だけで由来や承認を証明することはできない。

[照合処理](../../../scripts/check-distribution.mjs)は2構成の合格、Gateway単独を含む利用側lock、梱包とSBOM・NOTICEのハッシュを照合し、保存した実ファイル、名前、版、manifestも再確認する。通常検査の報告は流用できない。CIは同じ検査を行い、ハッシュを残す。CIの成功で公開は始まらない。

依存を更新するときは先に通常のlockを審査し、次に `pnpm run package:check -- --candidate --offline --prepare-lock` で候補の入力を確認する。3つのlockテンプレートが通常版と一致した場合だけ審査値案を表示する。提案時の `ok: false` は合格証拠にならない。変更内容を審査してから候補用の審査値を更新し、両構成を再実行する。

## 3. 公開担当者が名前と権限を確認する

1. `node scripts/check-public-names.mjs` で対象を確認する。外部照会の承認範囲で `node scripts/check-public-names.mjs --registry` を実行し、時刻と13件の結果を保管する。既存名、既存版、照会失敗は中止。[REL-06の匿名照会](../../measurements/REL-06-dependencies.md)は当時の記録であり、今回の照合には流用しない。
2. 公開担当者が権限を持つ管理画面で [npmのスコープ](https://docs.npmjs.com/about-scopes/)と管理主体を確認する。個人スコープなら本人、組織なら管理者とともに[組織での役割](https://docs.npmjs.com/organization-roles-and-permissions/)と所属を照合する。非公開を含む既存パッケージの有無、使用する公開経路での新規作成・公開権限、必要な認証条件を確認する。匿名照会の404や空の一覧だけで判断しない。
3. 管理主体の確認、対象名・版、公開権限の確認結果、確認日時と担当者を非公開の記録に残す。公開資料には結果と証跡の参照だけを記載し、資格情報、セッション、未加工の画面やログを含めない。権限不足時に別のスコープや認証方法へ切り替えない。

## 4. 中止条件と公開承認

| 段階 | 確認と中止条件 |
|---|---|
| REL-09〜13 | 同一コミットの回帰・正式性能・障害・配布・独立レビューの証跡を揃える。候補が変わったら再作成・再検証する。 |
| REL-14 | [報告窓口](../../../SECURITY.md)の開設と非公開受付、名前と権限、運用・復旧手順、リリースノートを含めてADR-064第4節で判定する。既知の不合格はNO-GO、必須証拠の不足はINCOMPLETE。どちらも中止する。 |
| 公開直前 | GOに加え、POがコミット、対象13件、版、配布先、公開範囲、配布タグ、ハッシュ、GitタグとGitHub Releaseの対象を明示して承認したことを照合する。保管した原本で第2節の照合を再実行し、名前と権限を再確認する。不一致や未承認なら外部への反映を始めない。 |

開始前の中止では候補と証跡を隔離し、原因と最後に完了した確認を記録する。修正後は古い承認を転用しない。許可リストや審査値だけを変更して再開しない。

## 5. REL-15で承認後に行う操作

公開担当者は、承認された標準構成のtarballだけを許可リスト順に1件ずつ扱う。梱包し直さず、毎回ファイル名・版・ハッシュと実効の宛先、公開範囲、配布タグを照合する。各反映後にレジストリから読み直して版、公開範囲、配布タグ、取得した実物のハッシュを確認し、結果を記録してから次へ進む。

途中で失敗した場合、応答が途切れた場合、反映先で差異が出た場合は、後続操作と自動再送を止める。既反映・未反映・結果不明を分け、誤配布の可能性をPOに報告する。公開済みの版を上書きしたり、独断で削除したりしない。[中断・誤配布の復旧手順](../rel-08/recovery.md)に従って原本と反映先を照合し、POが残件と再開点を明示承認するまで再開しない。

全件の照合後、承認コミットに対応するGitタグとGitHub Releaseを確認する。GitHubで先行公開した場合、既存のタグを移動せず、同じ候補であることとSBOM・NOTICE・リリースノートの対応を確認する。公開物を空の利用環境に版指定で導入し、Quickstartと公開入口を再確認してから完了を記録する。

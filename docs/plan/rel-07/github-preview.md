# 0.1.0 GitHub Pre-release の確認票

[ADR-073](../../adr/ADR-073-github-preview.md)のGitHub単独経路。[公開判定](../../measurements/REL-14-decision.md)を更新し、POの承認を得て2026-12-22 21:24:45 JST に [v0.1.0](https://github.com/TommyKammy/AccessKit/releases/tag/v0.1.0) を公開した。

## 固定した公開対象

| 項目 | 値 |
|---|---|
| リポジトリ | [TommyKammy/AccessKit](https://github.com/TommyKammy/AccessKit) |
| 名称・タグ | AccessKit 0.1.0 Developer Preview ・ `v0.1.0` |
| 製品 | [e323125ea96ce5357bcfbe2495f12d63d663023a](https://github.com/TommyKammy/AccessKit/commit/e323125ea96ce5357bcfbe2495f12d63d663023a) |
| Git tree | `4fdce9d093fa700f021f799f42ef0205770c7e9a` |
| GitHub Release | ID `492690418`、公開済みのPre-release。Latest指定なし |
| 公開範囲 | 上記コミットのソース、[本文](../../release-notes/0.1.0-github.md)、下記2添付のみ。npm操作は含まない |

| 照合する内容 | SHA-256 |
|---|---|
| Release本文（UTF-8） | `38d75402d6a4c978979501bd11a391acbffddab605ed3f53e0932c3e0a74d1d7` |
| [NOTICE](../../../NOTICE) | `89cb0d341cb3a355d0b1572f4294759c62ce4f0ebb5a80dde0aa8f0e1deae1f6` |
| `workspace.cdx.json`（候補固定時のビルド用SBOM） | `5697f633d582173a5f20f08836b79386b535fab4842e0fd2a61b9f15554688c7` |

## 事前確認

- [x] [機械検証と正式HTTP測定](../../measurements/REL-14-e323125-linux.md)は成功。製品全体の追加レビュー未実施、過去の記録の制限、一覧の目標超過1組を本文に明記した。
- [x] 固定SHAの `git archive` を空のディレクトリに展開し、Node 26.13.0、pnpm 12.23.0で `pnpm install --offline --frozen-lockfile --ignore-scripts` と `pnpm run quickstart -- --offline` が成功した。生成した利用側で `node run.mjs` のマスクと拒否も確認した。
- [x] 展開したソースから再生成したSBOMの59コンポーネントと依存グラフは候補保存分と一致。添付は保存分を使った。GitHub APIで下書きの対象、本文、添付2件のハッシュを照合した。
- [x] 非公開報告を有効化した。APIで有効を確認し、未ログインの[公開画面](https://github.com/TommyKammy/AccessKit/security/advisories)にも報告ボタンが表示された。
- [x] [PR #112](https://github.com/TommyKammy/AccessKit/pull/112)で既定ブランチの[報告案内](../../../SECURITY.md)を更新した。2026-12-22 20:40 JST、未ログインで[Security Policy](https://github.com/TommyKammy/AccessKit/security/policy)のフォームへのリンクと初回応答の目標を確認した。固定したソースに残る古い案内はRelease本文で補う。
- [ ] 受付担当が非公開の報告を受領したことを確認する。2026-12-22 JST、POの指定でテスト送信を保留した。再開には別途許可が必要。合成データだけを使い、受領と通知の結果・確認日時だけを記録する。
- [ ] 受付担当が同じ報告の通知を受け取ったことを確認する。[通知設定](https://docs.github.com/en/code-security/how-tos/report-and-fix-vulnerabilities/configure-vulnerability-reporting/configure-for-a-repository#configuring-notifications-for-private-vulnerability-reporting)や報告画面の表示だけでは完了としない。
- [x] 公開直前に下書きのID、対象SHA、Pre-release指定、本文、ダウンロードした添付物2件、タグの未使用を再照合した。
- [x] POは上記の対象と制限のもと、Gitタグ作成とGitHub Pre-release公開を明示承認した。受領・通知の2項目のみ[ADR-073 §3](../../adr/ADR-073-github-preview.md)の限定例外で公開後に繰り延べた。

## 公開後の検証結果

2026-12-22 21:25 JST、OpenAI Codex（GPT-6）が以下を確認した。追加の独立レビューは行っていない。

- リモートタグ `v0.1.0` は上記の製品SHAを指す。Release ID、対象SHA、本文が一致し、`draft=false`、`prerelease=true`。Latestには指定されていない。未ログインでも公開ページと非公開報告フォームへのリンクを確認できた。
- 公開ページの添付2件を認証なしで取得し、上表のSHA-256と照合した。公開ソースのtar.gzを空のディレクトリに展開し、固定SHAの `git archive` 展開物と `diff -qr` で差分がないことを確認した。
- Node 26.13.0、pnpm 12.23.0で `pnpm install --offline --frozen-lockfile --ignore-scripts` と `pnpm run quickstart -- --offline` が成功した。生成した利用側で `node run.mjs` を実行し、同一テナントで `a***@example.test`、別テナントで `DENY` を再確認した。

## 公開に使用した手順

1. 対象を固定SHAに限定し、`v0.1.0` と紐付けた既存の下書きをPre-releaseとして公開する。移動したmain、検証用commit、文書コミットにタグを付けない。
2. 公開されたタグの参照先、Releaseの設定と本文、ダウンロードした添付物のハッシュを確認する。公開ソースを展開してQuickstartを実行し、マスクと拒否を確認する。
3. 不一致や結果不明なら作業を止め、反映状況を記録しPOに報告する。タグ移動、無断削除、自動再送を行わない。npmを再開する場合は[別の公開手順](publication.md)と独立の承認を使う。

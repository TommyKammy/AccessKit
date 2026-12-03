# AccessKit — AI development agent instructions

## 目的と優先順位

README.md、docs/01〜08、contracts/11、planning/09を正本の初期設計として読む。docs/12_Security_Invariants.mdは不変条件の索引、docs/adr/のADR-012〜018は採否前の草案（G0-05でPOが判断するまで実装の前提にしない。ただし草案と矛盾する実装もしない）。READMEのMissionを優先する。文書間の矛盾を発見したら無断で曖昧な実装をせず、差分、根拠、最小代替をADRに記録する。契約とfixtureは提案であり実装に先立つ。リポジトリの既存作業がある場合はHEAD、git status、既存AGENTS、公開契約、テストを確認し、既存変更を上書きしない。

## 作業規則

- 1 issue = 1 delta。最小変更、意味論の回帰テスト、テスト結果、残課題を各Issueに残す。新機能と広範なリファクタリングを混在させない。
- 上流ライブラリの公開APIだけを使う。内部import、patch-package、vendoring、Forkは原則禁止。採用上不可避なら先にADRとPO判断。
- 認可・暗号・任意式評価を自作しない。AccessKitの独自実装は契約、信頼境界、強制制約、許可リスト投影、連携・適用に集中する。
- 認可の拒否、エラー、未対応、不明のいずれもpermitに変換しない。テナント分離、明示allow、mandatory deny、権限最新性を守る。正本はホスト。
- ユーザー入力、Policy JSON、OSSから返るDTO、Detector応答、LLM出力、HTTPヘッダーを信頼しない。信頼するSchema・型登録・issuer・上流URLは管理者設定として固定する。任意のユーザー定義regexやJS評価は禁止。
- 本番の認証情報・人事データ・チケット・文書・監査原文を使わない。実験は合成データ、loopback、専用一時DB。既存サービスを停止しない。明示許可なしでネットワークにサービスを公開しない。
- テストの失敗を期待値変更で隠さない。仕様変更は根拠と合意を残す。property testのseed・縮小ケースは記録するが機密原文は記録しない。
- package installationはlockfile、公式レジストリ、バージョン／整合性／license／advisory確認の後に行う。ホストの供給網ポリシーを回避しない。安易にignoreした警告を合格としない。
- 依存ライブラリを使用するだけで安全と宣言しない。バンドルや性能の実測値と目標値を分ける。範囲外は未検証と明記。
- 実装権限が付与された場合もpush、publish、本番デプロイ、外部アカウント・実データ接続、既存Proodの認可差替えは別指示を必要とする。

## 最初の成果物（G0）

1. ローカル環境のバージョン表、空き容量・architecture、既存リポジトリのHEAD（新規ならその旨）。
2. CASLの公開API、型と条件意味論、deny順序、field check、クエリ連携の小型PoC。固定fixture（authorization-cases、policy-invalid-cases、catalog）との照合。テスト側の参照matcherとの差分とCASL責務評価（ADR-017）。実行できない条件は明示。
3. 依存・ライセンス・保守状態・脆弱性確認の記録（解決済み全依存のSBOM含む）。Ajv生成validatorとredactの採否の根拠。
4. ADR、最小ディレクトリ、Phase別試験・ベンチ計画、初期バックログの差分。最初のA1 Issueの変更予定と完了条件。
5. G0判定をGo/Conditional Go/No-Goで示す。未解決の重大事項があれば次Phaseを止める。エンジン自作への切替は勝手に行わない。

以降のPRは `Issue /変更範囲 /関係するINV /契約変更 /検証コマンドと結果 /依存差分 /安全上の残余リスク /次Issue` を報告する。Gateごとの完了宣言には acceptance ID と実行証跡を紐付ける。

# ADR-071 | 初回配布の入口と検査器・監査の分離

- 状態　**accepted**（REL-02、2026-12-22 JST、POが提案どおり採択）
- 起点　[REL-01](../plan/rel-01/distribution.md) の `6d72c31`。初回13単位、20入口、非公開設定を維持する。
- 関係　[ADR-043](ADR-043-audit-port-and-retraced-adapter.md)・[ADR-051](ADR-051-fixed-dlp-detectors.md)・[ADR-052](ADR-052-secretlint-adapter.md)の入口・依存を限定する。[ADR-066 §3](ADR-066-public-api.md)が求める実装前の判断に従う。

## 背景

REL-01時点の非公開tarballに残る2入口は初回の提供範囲外。Retracedの実結合は[ADR-048](ADR-048-retraced-real-integration.md)で保留中。Secretlintは範囲検査のために `@accesskit/dlp-detectors/offsets` を実行時に読む。exportsからこの名前だけを消すとSecretlintも起動できない。

## 決定

1. `@accesskit/audit/retraced` の実行と型の入口を廃止し、adapterは配布外の試験用に隔離する。イベントの検証と監査ポート、配送・再送の保証、既存の契約・実DB試験を維持する。ADR-048の採否や標準の配送先は決めない。
2. `@accesskit/dlp-detectors/offsets` を廃止する。Secretlintは同じUTF-16範囲検査をパッケージ内で行い、dlp-detectorsへの依存を外す。整数、境界、空区間、サロゲート分断の検査と拒否動作を維持し、同一入力で等価性を試験する。Presidio用のコードポイント変換は試験用に保つ。検査ルールや判定意味論は変更しない。
3. 実tarballの内容、全入口の実行時export・型宣言を明示した一覧と照合する。内部入口、テスト用機能・合成データを配布しない。メタデータの `./package.json` は従来どおり維持する。

## 代替案と撤回

従来のサブパスを内部用と記載するだけでは利用側からimportできる。共有ヘルパーを別パッケージにすると公開単位と依存が増え、補助関数も外部に出る。採択案は短い範囲検査を2か所で持つため、等価性の回帰試験を維持する。

未承認・不一致時は公開を止める。撤回はREL-01の非公開構成にmanifest、依存、lock、SBOM、試験をまとめて戻す。採択には公開・外部サービス接続の承認を含めない。

# ADR-033 | 認可を共通化する範囲と非目標（Composable, not Universal）

- Status: accepted（DOC-01、2026-12-05 PO決定。根拠: [DOC-01](../measurements/DOC-01-fit-gap-review.md)のFit & Gap分析（R-15、R-17、R-18、R-25）とPO決定D11〜D15）
- Date: 2026-12-05
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 関係: 01 §3.9（Smallest useful scope）・§6（機能段階の非対象）、05 §5（第二の利用者と将来の連携）、ADR-001、ADR-017、ADR-034

## Context

外部のアーキテクチャレビューで、AccessKitが認可・DLP・Gatewayを過度に統合する懸念と、CASLでは扱えない認可領域（ReBAC、SQLの行・列、RAGの検索前認可等）が指摘された。凍結パックは非対象を各章に分けて書いているが、「AccessKitが認可を担わない領域」と「その領域を担う仕組み」を一か所で固定していない。範囲が曖昧なままだと、機能追加の要求ごとにstrict/1やProviderの拡張が議論になる。

## Decision

### 1. 領域ごとの役割

| 領域 | AccessKitの役割 | 他の仕組みの役割 |
|---|---|---|
| 通常の業務アプリ | 操作・レコード・フィールド認可（strict/1）、投影・封印 | ホストの業務ポリシー、PEPの実装 |
| PostgreSQL等の業務DB | 判定と一覧planの提供（ADR-007、ADR-037） | DB制約、RLS、transaction |
| ファイル共有・階層 | 基本の認可と共通契約 | 階層・関係の認可はOpenFGA等 |
| RAG | 接続先・データ配送・情報保護（ADR-009） | 検索エンジン内部の検索前認可、コーパスの隔離 |
| 分析基盤（Data Plane） | Control Planeの操作の認可 | Trino・Polaris等によるSQLの行・列、クエリ実行制限、オブジェクトストレージのアクセス制御 |
| AIエージェント | 操作主体・Tool利用の認可（委譲はADR-036まで不許可） | 回答評価・業務処理 |
| 監査 | 判定のevidence | ホストのoutbox、Retraced、長期保全（S3 Object Lock等） |

**禁止:** 分析基盤のSQL実行結果に対するDLPやマスクで、Data Planeの認可を代替しない。出力DLPでRAGの文書認可を代替しない（INV-20）。

### 2. Providerの範囲

- `RuleMatchProvider`は、strict/1の候補ruleを照合するだけの契約である。表現できない条件は`prepare`が`unsupported`を返し、compileは`UNSUPPORTED`になる。未対応の条件を無視してallowにしない。
- OPA・OpenFGA・Cerbos等の外部PDPは、このportに入れない。必要な領域で使う場合は、ホストがAccessKitの判定と**AND合成**する（どちらかがdeny・errorなら拒否）。
- 本番のProviderは1つ（CASL、ADR-001）。将来の交換可能性を理由に、複数Providerを製品として保守しない。

### 3. 初期段階の非目標

独自のOAuth認可サーバー・ユーザーディレクトリ、独自の暗号ライブラリ、汎用のReBACグラフエンジン、全SQL方言の認可クエリコンパイラ、汎用Reverse Proxy、自然言語DLPモデル、監査ログのストレージ・検索エンジン、任意のOSSをEnterprise Edition相当へ変換する機能、複数認可Providerの互換保証、大規模なポリシー管理GUIの先行開発、Enforcementの用途別の分割（認可だけが必要なホストはcoreを直接使う）。

## Alternatives

- 全ドメインの認可をAccessKitに統一する: 単一エンジンに意味論の異なる領域を詰め込み、保守と保証の範囲が際限なく広がる。却下。
- 非目標を記録しない: 要求ごとに範囲の議論が繰り返される。却下。

## Security invariants

INV-01（未対応はallowにならない）、INV-12、INV-20

## Compatibility

契約・コードの変更なし。

## Verification evidence

DOC-01のFit & Gap分析。既存の`RuleMatchProvider`は`unsupported`をerrorにする（A1-04、A1-06の試験）。

## Rollback

範囲を広げる場合は、このADRを改訂し、対象領域・意味論・試験をADRで定める。

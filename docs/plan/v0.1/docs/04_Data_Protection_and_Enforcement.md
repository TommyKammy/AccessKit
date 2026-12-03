# 04 | Data Protection・DLP・Enforcement

## 1. 二つの独立した保証

- **構造化データの許可リスト保護**：登録済みSchemaの許可fieldのみ、新しいJSON treeへ投影。未知項目を自動公開しない。明示された対象範囲で決定的な保証を目指す。
- **DLP検出**：定型PII、秘密情報、文脈による分類。検出率は100%ではなく、自然言語の意味上の機密性は保証しない。権限外文書が検索されないことを別途保証する。

## 2. JSON保護（D1）

信頼されたSchemaごとに出力catalogを定める。I1は平坦なTicket/Projectのscalar fieldを対象とする。JSON nestedはD1後半で明示catalogを追加するまで拒否。子配列の要素数、ID、順序自体が機密の場合はフィールドマスクで代替せず、上流で認可済み集合を取得する。unknown type、未知キーは原則whole responseを拒否（ホストが明示的に選んだDTO projectionの外にあるDB列はそもそも渡さない）。元のオブジェクト、getter、toJSON、Proxyなどを直接信頼しない。境界の入力はbyte上限を適用したJSON parseまたはホストが作ったplain JSON、own data propertiesのみを検証。JSオブジェクトに対しProxy検出を保証しない。信頼されないJSコードは同一プロセスへ入れない。dangerous key、循環、非有限数、不正Unicodeは拒否。型変換・default挿入による暗黙の許可は行わない。

1. resource認可に成功してから、許可fieldと登録済みcatalogの積集合を取得。
2. schemaに従って新規treeを生成。秘密fieldを未許可時にplaceholderで残さない。制御対象はキーも含む。unknown dataは失敗。
3. 保護ポリシーの `remove` / `mask` / `block` を適用。必須禁止が最優先、除外がマスキングより強い。マスクは固定文字列の置換（数値のmaskは明示DTO unionで表現するかremove）。書込・識別用途のIDをマスクして誤操作させない。
4. @pinojs/redactは必要な既知pathの変換として利用。許可リスト選択の代替ではない。ワイルドカードはv1では登録済みの固定パスに限定。restore能力、custom serializer、非変更参照共有を外部へ露出しない。
5. 最終出力Schema検証、byte上限、UTF-8 serialization。rawへの参照を持たないresponse bytesを内部で確定し、ホストへの返却は防御コピー。DLP検査後の元object変更・追加加工による検査回避を避ける。HTTP送信時はこのbytesだけを使い、未検査のメタデータを追加しない。

出力Schemaは削除後のoptional fieldやmask表現を明示し、入力Schemaと同一と仮定しない。write DTOは別Schemaと許可fieldで検査する。

## 3. DLP Detectorの最小契約（D2）

Detectorは分類を提案するだけで、データを開示する権限は持たない。同期の固定Detectorと非同期の外部Detectorを分離する。検出対象はv1 text/plain UTF-8および登録JSONの公開対象文字列。HTML、バイナリ、ZIP、PDF、画像、添付、stream、未知MIMEは保護済みとして通さない。JSONの構造化policyはfield単位で別に強制する。

| 項目 | 初期仕様 |
|---|---|
| DetectorResult | ok（findings）、error、unsupported、timeout。正常な検出ゼロと失敗を区別 |
| Finding | detector id/version、分類、位置（UTF-16 half-open offsets）、必要なら有限のscore。原文・断片・raw診断なし |
| offset | 同じ検査対象snapshotに対する位置。外部Detectorがcode point等で返す場合adapterで厳密変換。surrogate split・範囲外・不一致はerror |
| policy | classificationとdirection、対象scope、必須Detector、effect、version。classification不明は必須検査ではblock |
| action | block / redact / allow。reviewはhostへのエスカレーションであり未検査本文を利用者へ返さない |
| 優先度 | error/timeout/unsupported（必須）→block、block > redact > allow。任意検査停止は明示されたprofileだけで許容し証跡化 |
| transformation | 重なるredact範囲は和集合、後方から置換。元文字列を外に返さない。block検出が1つでもあればwhole body非配送 |

必須の定型Detector候補は秘密情報（Secretlintの選択rules）、国内電話（libphonenumber-js、必要に応じ識別子形式の固定チェック）、メール等。自作する場合は固定・短い・計算量を制限できる演算だけに限定し、任意regexをポリシーで受けない。Unicode正規化は検査方式ごとに仕様化し、offsetを原文へ戻せない場合はredactでなくblock。日本語・全角・改行・分割された秘密情報などは精度試験の対象。元文書の機密ラベルと権限をDLPで推定しない。

### D3以降

Presidioを閉域内の独立コンテナとして利用。Analyzer/Anonymizerを別portとし、初期はAnalyzerの結果をAccessKitで検証して置換する。モデルのscoreはアクセス許可に使用しない。日本語固有表現、国内住所・社員番号等の合成データで評価し、言語設定・モデル・Recognizer版・thresholdを固定。必要な検査に失敗したらblock。外部送信先の認可、保存禁止、telemetry、モデルロード・ログを確認する。NeMo GuardrailsはAI固有の補助検査に限る。LLM judgeが許可したことをデータ認可の根拠にしない。

## 4. Enforcement SDKの処理順序

```mermaid
flowchart TD
 A[Authenticate at host] --> B[Resolve trusted context and policy]
 B --> C[Validate and authorize operation]
 C --> D[Input validation and required DLP]
 D --> E[Execute host read or guarded command]
 E --> F[Project permitted output fields]
 F --> G[Output DLP and transform]
 G --> H[Validate serialize and final access check]
 H --> I[Deliver only sealed response]
 C --> J[Evidence for host audit]
 E --> J
 G --> J
```

入力DLPが変更するのは外部送信用のコピーのみ。申請内容・業務操作の意味が変わる場合は拒否または再承認。操作前検査と操作後検査は別。業務commit後の出力DLP失敗時はcommitを取り消せたと扱わない。保存済みoperation resultで照会可能にし、結果本文は再認可する。UIに一般化したエラーとcorrelation IDのみを返す。

### ライフサイクル

リクエストごとにscope、epoch、policy ref、deadline、AbortSignalを捕捉。外部Detectorの実行前後に世代と残り時間を検査。外部呼出しはAbortを無視し得るため、失効済み結果を採用しない。タイムアウト後のlistener、timer、bufferを解放。非同期callback・監査通知からの再入で確定状態を上書きしない。共有リクエストキャッシュは初期なし。UIや同一プロセスの任意コードからraw dataを読めない隔離をSDK単独で保証しない。

### 運用指標（ADR-018）

fail closedの設計では、設定ミスや上流障害が「全件拒否」として静かに現れる。EnforcementはMetricsPort（contracts/11 §3）へ、判定のoutcome/reasonCode別件数、provider error、STALE_CONTEXTによる再試行、Detectorのok/error/timeout/unsupported、protection blockの件数を出す。原文・ID・属性値・検出断片はラベルにしない。指標の送出失敗は判定に影響させない。閾値・通知はホストの監視基盤で設定する。

## 5. 初期上限案（G0/Phaseで検証）

| 制約 | 既定 | 超過時 |
|---|---:|---|
| policy UTF-8 | 64 KiB | error |
| grants + mandatoryDenies | 256 | error |
| conditions/rule | 16 | error |
| roles/rule・fields/rule・in要素 | 各64 | error |
| ID/field名 | ASCII 1〜128文字 | error |
| scalar文字列 | 2,048 UTF-8 bytes（条件属性。JSON Schemaの`maxLength`はcode point数なのでsemantic validationでbyte数を別途検査） | error（policyは`LIMIT_EXCEEDED`） |
| DTO depth / nodes | 16 / 10,000 | error |
| 入力・出力JSON wire | 各1 MiB | 413/502等一般化エラー、非配送 |
| DLP text合計 | 64 KiB UTF-8/request | block（切り捨てでallowしない） |
| findings | 512/request | block、検出の一部だけ採用しない |
| Detector数・同時実行 | 4 / 2 per request | overload fail closed |
| 外部Detector deadline | 2秒、全体5秒 | 必須ならblock |
| Onyx回答生成 | 30秒（別deadline）、出力1 MiB | 人間へ移管 |
| 一覧 | 最大100件/page、cursor 5分 | 拒否／再取得 |

上限はホストの信頼設定のみで変更可。byte数は実chunkで計測しContent-Lengthを信用しない。正確な最大値・境界値をテスト。スキャン対象の抽出前後で累積量を計測し、除外された機密fieldを不要にDetectorへ送らない。サイズ計測は上限までの早期終了、複製前の境界検証、実測に基づくメモリ予算を設ける。

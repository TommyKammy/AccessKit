# 06 | 脅威モデル・セキュリティ設計レビュー

## 1. 信頼境界と対象資産

対象: policy、role、membership、identity token、resource属性、業務行・フィールド、API応答、RAG corpus、秘密情報、監査event、cursor、外部サービスcredential。想定する主体: 未認証者、低権限の正規利用者、別tenantの利用者、権限失効した利用者、誤設定した管理者、侵害された外部OSS、敵対的な入力／文書／LLM回答、依存の供給網。管理者によるOS/root侵害、ホスト同一プロセス内での任意コード実行、ネットワーク全体の侵害までSDKだけで保護することは非目標。アクセス制御を適用するホスト自体を信頼する。独立サービスとの通信を新しい信頼境界として扱う。

## 2. リスク登録簿

| ID | 脅威・失敗 | 強制点・最小対策 | 検証 |
|---|---|---|---|
| S01 | 他tenantのresource ID・roleを指定 | hostのmembership解決とmandatory tenant一致、DB tenant filter | A02,A03,I01 |
| S02 | CASL ruleの順序が禁止を上書き | mandatory deny別評価、allow-only、全候補属性検査 | A04,A05 |
| S03 | 型だけのCASL判定で所有者条件回避 | 実体subject、型識別登録、missingはerror | A06,A07 |
| S04 | JWT署名・issuer/aud・期限・token用途不正 | jose、固定profile、鍵URL、現行membership | G01,G02 |
| S05 | 権限失効中に古い応答・更新を確定 | epoch・version、最終チェック、transaction、世代破棄 | E02,I03,G04 |
| S06 | 一覧・count・cursor・filterから存在漏えい | 認可前LIMIT禁止、scope-bound opaque cursor、全page照合 | I02,I04 |
| S07 | 新fieldが自動公開 | closed DTO、allow-list、新tree、unknown reject | D01,D02 |
| S08 | updateでtenant/role/ownerを書換 | write field catalog、管理専用command、変更後検証 | I05 |
| S09 | DLP停止・誤りを検出ゼロと混同 | 明確なerror/unsupported、mandatory block | L01,L02 |
| S10 | 検査した内容と配送内容が異なる | snapshot、最終serialization、sealed bytes、再認可 | D03,E01 |
| S11 | Detector位置・Unicode・重複範囲の誤変換 | offset検証、範囲統合、block fallback | L03 |
| S12 | 過大payload・regex・chunk・外部待機 | 先行byte/node制限、固定regexのみ、deadline、cleanup | A08,G03,L04 |
| S13 | 直接upstream・未登録APIでPEP迂回 | ネットワーク隔離、限定route、credential隔離 | G05,O01 |
| S14 | RAGの権限外検索、生成内容の漏えい | 公開コーパス隔離、検索前の強制、DLPは補助 | O02 |
| S15 | prompt injectionでTool/管理操作 | 初期read-only、Tool無効、固定upstream、host final check | O03 |
| S16 | DLP／audit／エラーに原文・tokenを記録 | allow-list evidence、一般化error、redaction、ログ検査 | E03,I06,L05 |
| S17 | commit応答喪失・二重更新/投稿 | command ID+fingerprint+receipt、outbox atomic、照合 | I07,O04 |
| S18 | policy公開・変更で権限を拡大 | host PAP認可、不変revision、CAS activation、audit | A09,I08 |
| S19 | supply chain/advisory・依存ドリフト | 固定lock、SBOM、license、advisory gate、再検証 | Q01,Q02 |
| S20 | SSE/添付/未知MIMEを素通し | supported content allow-list、初期非stream | G06 |
| S21 | cache/cursorから旧tenant・旧epoch | 初期decision cacheなし、cursor scope、世代変更 | I04,E02 |
| S22 | audit閲覧scope拡大・削除で誤分類 | 不変scope、viewer認可、Retracedの権限再確認 | I06,I09 |
| S23 | async callback / abort再入、late result | ownership tokenを先に切り離し、旧結果破棄 | E04,G04 |
| S24 | 複数データの推測・タイミング差 | 取得前認可、公開数/エラー最小化、rate limit。完全なside channel排除は未保証 | I02,O02 |
| S25 | service主体がhuman向けgrantや`eqPrincipalId`の所有者一致で権限を得る | ruleの`principalKinds`、principal IDの種別横断一意（ADR-014） | A10 |
| S26 | 未登録role・属性・catalog不整合が権限拡大や判定の揺れになる | catalog照合、未登録roleは無視（権限を増やさない）、未登録属性キーはerror、判定優先順位の固定（ADR-012/013） | A09,A11 |
| S27 | 設定ミス・上流障害による全面拒否や再試行の多発に気付かない | 運用指標port、epochの二層化（ADR-016/018） | E05,I10 |

## 3. 失敗時の処理

| 境界 | 失敗 | 結果 |
|---|---|---|
| principal/PIP/policy load | unavailable, invalid, expired | deny/error、upstream/業務処理に進まない |
| mandatory deny / CASL | deny / unexpected exception | fail closed、情報最小化 |
| input検査 | invalid/required DLP unavailable | upstream呼出しなし |
| DB query | unsupported plan / mismatch | whole page reject、件数非返却 |
| host commit | version conflict / stale epoch | retryは新認可から、同じoperationを照合 |
| output | schema invalid/DLP error/epoch changed | response body非配送、commit済みならreceiptを残す |
| audit | outbox書込み不可 | 監査必須更新はtransaction rollback。配送失敗は再送、commit自体は維持 |
| external OSS | timeout/5xx/unknown output | 検査を迂回しない、L1は人間へ移管 |

## 4. 開発時の検証と運用

全テストは合成データ・隔離ホストで実施。第三者サービスや本番テナントを試験対象にしない。セキュリティゲートは「禁止条件の誤許可0」「必須Detectorで未検査データの配送0」「異tenantへの行/field漏えい0」。有限テストで安全性全体を証明したとは言わない。重大な漏えい・誤許可が1件でも発見されたらreleaseを止め、独立レビューと回帰試験を追加。G0で各境界の責任者を決める。監査と診断の保管期間、緊急アクセス、インシデント対応・credential rotation・アップグレード復旧手順は実運用前に承認する。

残余: DLPの誤検出／見逃し、LLMの意味漏えい、合法的な複数応答の組合せによる推測、既に配信済みデータの回収不能、IdP同期遅延、外部APIのexactly-once不能、ホストの経路漏れ。これらを製品の保証から区別し、対象外の経路では利用を開始しない。

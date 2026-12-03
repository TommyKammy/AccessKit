# 12 | セキュリティ不変条件 v0.1.1

01・03・04・05・11に分散していた「破ってはならない性質」を一覧にする。ADR・Issue・PRは該当するINV番号を記載し、変更するときはADRとPO判断を要する。出典の文書が詳細の正、この表は索引。脅威IDは06、受入IDはplanning/acceptance-matrix.csv。

| ID | 不変条件 | 出典 | 脅威 | 受入 |
|---|---|---|---|---|
| INV-01 | 許可なし・provider未設定・評価エラー・未対応・不明・期限切れは、どれもallowにならない | 01 §3.3、03 §2、11 §1.2 | S02 | A01 |
| INV-02 | policy・principal・resourceのtenant不一致はroleに関係なくdeny。cross-tenant adminは初期非対象 | 01 §3.4、03 §2 | S01 | A02, I01 |
| INV-03 | mandatory denyの一致は通常grantで上書きできず、ruleの順序やproviderに依存しない | 03 §2-3、ADR-003 | S02 | A04 |
| INV-04 | 個別データの最終認可は実体のresource snapshotで行い、型だけの判定を使わない | 03 §3 | S03 | A06 |
| INV-05 | 適用候補の条件属性の欠落・型違反はerrorとし、短絡評価で隠さない | 03 §2、11 §1.1-1.2 | S03 | A07 |
| INV-06 | serviceはhuman向けgrantを継承しない。principal IDは種別横断で一意 | 03 §1、ADR-014 | S25 | A10 |
| INV-07 | policyの未登録要素はcompile error。認可入力の未登録action/type/属性キーはerror。主体の未登録roleは無視し権限を増やさない | 11 §1.1、ADR-012/013 | S26 | A09, A11 |
| INV-08 | 開示・更新fieldsは一致grantの和集合∩action.fields−hardProhibited。read許可をwriteに流用しない | 03 §2、04 §2 | S07, S08 | A05, D04 |
| INV-09 | 出力は登録済み許可fieldだけの新しいtree。未知field・型はwhole reject、placeholderで存在を示さない | 04 §2 | S07 | D01, D02 |
| INV-10 | 配送するのは検査済みのsealed bytesだけ。検査後の変更・追加メタデータを通さない | 04 §2.5、05 §1 | S10 | D03, E01 |
| INV-11 | epoch/version変更後の古い判定で返却・commitしない。late async結果は破棄 | 03 §4、04 §4、ADR-016 | S05, S21, S23 | E02, E04, I03, I10, G04 |
| INV-12 | 一覧の認可はLIMIT/COUNT/sortより前。非公開行は件数・cursorに影響しない。cursorはscopeに束縛 | 03 §5 | S06 | I02, I04 |
| INV-13 | tenant・id・owner・role・classification・versionは一般updateで変更できない | 03 §4 | S08 | I05 |
| INV-14 | 監査・診断・エラー・指標に原文・token・検出断片・属性値を含めない | 04 §3、05 §3、ADR-018 | S16 | E03, E05, I06, L05 |
| INV-15 | 業務更新・operation receipt・監査outboxは同一transactionでcommit | 03 §4、05 §3 | S17 | I06, I07 |
| INV-16 | 必須Detectorのerror/timeout/unsupportedはblock。検出ゼロと区別する | 04 §3 | S09 | L01, L02 |
| INV-17 | stream・添付・未知MIME・未登録routeは素通ししない | 05 §1 | S13, S20 | G05, G06 |
| INV-18 | policyは不変revisionで公開し、権限のある公開とCAS有効化だけを受け付ける | 03 §4、ADR-015 | S18 | A09, A12, I08 |
| INV-19 | 同一の入力・compiled policy・provider版なら同一判定。pure coreは時刻・乱数・I/Oを使わない | 03 §6 | — | A12, Q03 |
| INV-20 | 権限外の文書をRAGの検索範囲に入れない。出力DLPで代替しない | 05 §4 | S14 | O02 |

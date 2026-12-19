# G1-03e | G1のGateの報告

- 実施日: 2026-12-19 JST
- ブランチ: `g1/03e-gate-report`（main `0f579e0`の上）
- 受入: 08 §4のG1/D2のうちG1（「G/L系、隔離loopback、実byte/timeout、Detector契約。未対応route・形式の素通しなし」）。09のG1（「G01〜06、mock upstreamで閉鎖性確認」）。D2（L01〜L05）は[D2-03c](D2-03c-dlp-stop-gate.md) §4で報告した
- 関係: [DOC-12](DOC-12-v0-1-release-scope.md) §4の2（G1のGate報告とSBOMの作り直し）、[DOC-09](DOC-09-external-review.md) §5 M-3（SBOM）、ADR-058・ADR-059・ADR-060
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0、TypeScript 6.0.3、Docker Engine 28.4.0（PostgreSQLの試験だけ）
- PO決定（2026-12-19）: POがG1のGateを**Go**と確定した（§1の提案どおり）

## 1. 判定: Go（2026-12-19 PO決定）

G01〜G06を、実loopback HTTP（`node:http`）の合成のIdP・合成のupstream・参照ホストで満たす。どの受入も、試験と欠陥注入（コードを1か所ずつ壊して試験が落ちること）で確かめた。未対応のroute・方式・形式は、どれも素通しせずに閉じた答え（404・405・415・400・413・503）になる。

- 判定は提案のGoで、2026-12-19にPOが確定した。これは、参照ホストでGatewayを使えるという判断である。**実際のIdP・upstreamへの接続、既存業務ホストの認可の置き換えの許可ではない**（§7、08 §4、05 §2）。
- 一覧・receipt（`/v1/operations/:id`）・PAPは、v0.1では旧入口とセッションのtokenのままである（ADR-060 §7）。Gatewayを通るのは、参照ホストのチケットのGETとPATCHである。

| 受入 | 判定 | 主な証拠 |
|---|---|---|
| G01 JWT検証（署名・iss・aud・exp・用途の不正を拒否） | 満たす | [G1-01b](G1-01b-jose-verify.md): 4つのalg、各`reason`、ID tokenの形（`typ`）、issuerが2つ、`alg`の混同（公開鍵で`HS256`）、`alg: none`、`crit`、性質試験。[G1-02c](G1-02c-bearer.md)・[G1-02d](G1-02d-gateway-ticket-get.md): Gatewayで、なし・別のaudience・別のissuer・期限切れ・同じkidの別の鍵・セッションのtokenは401（`WWW-Authenticate: Bearer`）、IdPに届かなければ503 |
| G02 JWKS URLと鍵の更新（許可先に固定、知らない鍵・期限切れを拒否） | 満たす | [G1-01c](G1-01c-jwks.md): profileごとの固定URL（https、redirectに従わない）、締切、64 KiB、Content-Type、更新・ローテーション・知らない`kid`での取り直しとcooldown、`maxStaleMs`の後は`unavailable`。[G1-01d](G1-01d-verify-signal.md): 要求のsignalで待ちを止め、途中でやめた本文をcancel。[G1-01e](G1-01e-jwks-identity.md): `Accept-Encoding: identity`、他の`Content-Encoding`は本文を読まずに`encoding`（DOC-14の案A） |
| G03 HTTPのbyteとUTF-8（実chunkの累積、上限の境界、fatalなdecode、後始末） | 満たす | [G1-02b](G1-02b-gateway.md): 宣言1 MiB+1は本文の前に413、chunkedの1 MiB+1は413、ちょうど1 MiBは通る、chunkの数の上限、本文の途中で止まるclientは締切で503、strict JSON（重複キー・不正なUTF-8・BOM）は400。[G1-02e](G1-02e-gateway-decisions.md): 締切のtimerを残さない（`check:boundaries`の`clearedTimerIn`）、答えは送る前に大きさを決める。[G1-03b](G1-03b-upstream.md): upstreamの答えも同じ（宣言の長さは読む前に`cancel`、chunkの数、strict JSON） |
| G04 非同期の失効・締切（古い応答を返さない、abortを無視する相手の結果も捨てる） | 満たす | [G1-03b](G1-03b-upstream.md): 締切と呼出し側のabortで呼出しを終える。signalを見ないfetchでも締切で終わり、後で来たResponseの本文は`cancel`する。[G1-03c](G1-03c-facade.md): upstreamを呼んでいる間の主体の変化を最終の検査が`stale`として見つけ、1回だけ更新した主体で読み直す（もう許されなければ2回目を呼ばずに404）。要求のabortはupstreamに届き、後の答えは使わない。[G1-03d](G1-03d-write-route.md): 書込みでも`visible`の後に最終の検査（INV-11）、要求のabortは503でcommitしない |
| G05 routeとupstream（未登録のrouteと直接の経路を通さない、許可先だけ） | 満たす | [G1-02b](G1-02b-gateway.md): 未登録のpathは404、他の方式は405、正規でないtarget 14例は404、Honoのroutingとの一致（性質試験）。[G1-02d](G1-02d-gateway-ticket-get.md): 生のrequest target 16種×方式4×資格2の128要求で、直接の経路がない。[G1-03b](G1-03b-upstream.md): 登録したendpoint（https、固定のorigin・方式・path・型・status）だけを呼び、別のserverへの302には従わない。[G1-03c](G1-03c-facade.md): Gatewayは`@accesskit/facade`の印のあるrouteだけを受ける（`check:boundaries`で印の作り手を限る） |
| G06 content type（stream・添付・未知の形式を素通ししない） | 満たす | [G1-02b](G1-02b-gateway.md): JSON以外の8つのContent-Type（multipart・form・octet-stream・charsetの違い）と`Content-Encoding`は415、本文のある`GET`は400、不正な答え17例は500。[G1-02e](G1-02e-gateway-decisions.md): 答えの形の検査。[G1-03b](G1-03b-upstream.md)・[G1-01e](G1-01e-jwks-identity.md): upstreamとJWKSの答えは、登録した型とidentityの`Content-Encoding`だけ |
| 隔離loopback・mock upstream | 満たす | IdP・upstream・参照ホストは、試験の中で立てる`127.0.0.1`のserverだけ。外部へは接続していない |

## 2. 変更範囲

| 対象 | 内容 |
|---|---|
| `docs/measurements/G1-03e-g1-gate-report.md`（新規） | この報告 |
| `docs/measurements/G1-03e-sbom.cdx.json`（新規） | 製品workspaceのSBOM（CycloneDX 1.7、56 components。§4） |
| `scripts/sbom.mjs`（新規）、ルートの`package.json`の`sbom:workspace`、`test/scripts/sbom.test.mjs`（新規、3件） | `pnpm sbom`に、各製品パッケージの依存の辺を足す（§4。PR #93のレビュー） |

製品パッケージ・CIは変えていない。`docs/plan/v0.1/`と`acceptance-matrix.csv`は変えていない（凍結。DOC-12 §5）。

## 3. 欠陥注入（コミットした25の一覧をすべて、今のコードで実行）

`node scripts/fault-injection.mjs <ID> --allow-dirty --json <file>`を、main `0f579e0`のコードで1つずつ実行した。どの一覧も、baselineはpassし、同値でない欠陥をすべて検出した。同値の欠陥は、どれも検出されなかった（各記録のとおり）。

| 段階 | 一覧 | 検出（同値でないもの） | 同値（検出されない） |
|---|---|---:|---:|
| D2 | D2-02d | 6/6 | 0 |
| D2 | D2-03a | 16/16 | 0 |
| D2 | D2-03b | 5/5 | 0 |
| D2 | D2-03c | 8/8 | 0 |
| G1 | G1-01b | 18/18 | 0 |
| G1 | G1-01c | 16/16 | 1 |
| G1 | G1-01d | 9/9 | 1 |
| G1 | G1-01e | 7/7 | 0 |
| G1 | G1-02b | 35/35 | 0 |
| G1 | G1-02c | 22/22 | 0 |
| G1 | G1-02d | 15/15 | 1 |
| G1 | G1-02e | 21/21 | 0 |
| G1 | G1-03b | 32/32 | 0 |
| G1 | G1-03c | 36/36 | 0 |
| G1 | G1-03d | 34/34 | 3 |
| I3（PostgreSQL） | I3-02a | 19/19 | 1 |
| I3（PostgreSQL） | I3-02b | 11/11 | 0 |
| I3（PostgreSQL） | I3-02c | 5/5 | 0 |
| I3（PostgreSQL） | I3-02d | 18/18 | 0 |
| I3（PostgreSQL） | I3-03a | 12/12 | 1 |
| I3（PostgreSQL） | I3-03c | 8/8 | 0 |
| I3（PostgreSQL） | I3-04a | 18/18 | 0 |
| I3（PostgreSQL） | I3-04b | 16/16 | 0 |
| I3（PostgreSQL） | I3-04c | 27/27 | 0 |
| I3（PostgreSQL） | I3-04d | 25/25 | 0 |
| 計 | 25 | 439/439 | 8 |

段階ごと: D2 35/35（同値0）、G1 245/245（同値6）、I3（PostgreSQL） 159/159（同値2）。

- I3の10の一覧は、PostgreSQL 17（digestで固定したコンテナ、`run-postgres.mjs`）の試験を含む。I3-02aは、1回目の実行の間に同じ機械で別の試験を動かしたので、負荷による誤った検出がないよう、もう1度実行した（表は2回目。1回目も19/19）。
- G1-01cとG1-01dはG1-01e（2026-12-19）でも実行した（16/16、9/9）。

## 4. SBOM（DOC-09 M-3）

`pnpm run sbom:workspace -- docs/measurements/G1-03e-sbom.cdx.json`で作った（E1-04の後、初めての作り直し）。

- **作り方:** `scripts/sbom.mjs`は`pnpm sbom --sbom-format cyclonedx`を実行し、各`@accesskit/*`のcomponentの`dependsOn`を、そのpackage.jsonの`dependencies`と`peerDependencies`から作る。`pnpm sbom`は、workspaceのパッケージの依存をすべてworkspaceのrootに付け、パッケージ自身の`dependsOn`を空にするため（PR #93のレビュー。E1-04のSBOMも同じで、`provider-casl`から`@casl/ability`への辺がない）。辺の先は、宣言した版のcomponentがちょうど1つあることを確かめ、なければ失敗する。componentと依存の項目はbom-refの順に並べる（`pnpm sbom`のcomponentの順は実行ごとに変わる）。2回作り、`serialNumber`と時刻のほかは同じだった。
- **辺の例:** `identity-jose`→`jose`、`gateway`→`hono`・`identity-jose`、`dlp-secretlint`→`@secretlint/core`・`dlp-detectors`・`dlp`、`provider-casl`→`@casl/ability`・`core`、`plan-kysely`→`kysely`・`core`。`test/scripts/sbom.test.mjs`は、コミットしたSBOMの辺が各package.jsonと一致することも確かめる。

| | E1-04（2026-12-04） | G1-03e |
|---|---:|---:|
| components | 19 | 56 |
| うちpnpmの`scope`なし（runtime） | | 29（AccessKit 11、第三者18） |
| うち`scope: excluded` | | 27 |

- **E1-04から:** 37件が加わり、なくなったものはない。加わったのは、AccessKitの9パッケージ（`audit`・`audit-kysely`・`dlp`・`dlp-detectors`・`dlp-secretlint`・`facade`・`gateway`・`identity-jose`・`plan-kysely`）と、その第三者の依存である。
- **runtimeの第三者18件:** `jose` 6.2.19、`hono` 4.13.23、`@hono/node-server` 2.1.11、`libphonenumber-js` 1.13.17、`@secretlint/core`・`types`・`profiler` 14.1.0と、その依存（`@textlint/regexp-string-matcher`・`structured-source`・`boundary`・`debug`・`ms`・`picomatch`）、`@casl/ability` 7.1.3、`@ucast/*` 4件。
- **license:** runtimeの第三者は、MIT・BSD-2-Clause（`structured-source`・`boundary`）・Apache-2.0（`@ucast/*`の4件。E1-04と同じ、NOTICEあり）。`excluded`には、ISC（`pg-int8`・`split2`）・BSD-3-Clause（`fast-uri`）・Apache-2.0（`typescript`）がある。
- **`excluded`:** pnpmが付けたもので、開発の依存とpeerを開発で入れたもの（`kysely`・`pg`とその依存、`ajv`、`esbuild`、`fast-check`、`typescript`など）。`plan-kysely`・`audit-kysely`にも付いた（両者の依存はpeerとdevだけ）。配布に何が入るかの判断ではない（配布の検査は`package:check`）。
- **中身:** ローカルのpathや利用者の情報を含まないことを確かめた。メールアドレスは、第三者のパッケージの作者のもの（npmの公開のmetadata。E1-04のSBOMにもある）だけである。
- `pnpm audit`: No known vulnerabilities found。

## 5. 検証

| コマンド | 結果 |
|---|---|
| `pnpm run test:postgres` | 90 tests / pass 90 / fail 0 |
| 欠陥注入（25の一覧） | §3 |
| `node --test packages/identity-jose/test/*.test.mjs` | 36/36 pass |
| `node --test packages/gateway/test/*.test.mjs` | 66/66 pass |
| `node --test packages/facade/test/*.test.mjs` | 32/32 pass |
| `node --test examples/reference-host/test/{gateway,gateway-write,upstream}.test.mjs` | 18/18 pass |
| `pnpm test`（typecheck、check:generated、check:boundaries、欠陥注入の一覧の試験を含む） | 735 tests / pass 735 / fail 0（G1-01eの後の732件と、`sbom.test`の3件） |
| `pnpm run package:check` | exit 0、failuresなし（製品パッケージは変えていない） |
| `pnpm audit` | No known vulnerabilities found |
| `git diff --check` | 問題なし |
| `shasum -a 256 -c MANIFEST.sha256`（`docs/plan/v0.1`） | 29件OK |

## 6. release noteに書くこと（G1から）

DOC-12 §4の3（release note）の材料である。

- **Gatewayを通るroute:** 参照ホストのチケットのGETとPATCHだけ。一覧・receipt（`/v1/operations/:id`）・PAPは、旧入口とセッションのtokenのまま（ADR-060 §7）。
- **identity:** Bearer（JWT）だけ。非対称のalgだけ、固定のtoken profile、JWKSはprofileごとの固定URL。`Accept-Encoding: identity`を無視するIdPからは鍵を取れない（`maxStaleMs`の後は503。G1-01e §8）。
- **upstream:** 登録したhttpsのendpointだけ。JSONの答えだけで、`Content-Encoding`はidentityだけ。
- **未検証:** 実際のIdP・upstreamとの接続。Gatewayの前のproxy・TLS終端の構成。DNSとネットワークの出口の許可リスト（配置の要件、05 §1）。

## 7. G1の後に残る事項

| # | 事項 | 反映先 |
|---|---|---|
| 1 | 独立レビュー（08 §4「全テストが緑でも独立レビューを行う」） | リリースの準備（DOC-12 §4の3） |
| 2 | release note、NOTICE・著作権表示、公開するパッケージの範囲と版、`kysely`のpeerの範囲（DOC-09 M-4） | リリースの準備（DOC-12 §4の3） |
| 3 | 検査の盲点（DOC-09 M-3のうちSBOM以外）: `check-boundaries`が`fetch`の直接の呼出しと公開`.d.ts`の型の依存を見ない、`package:check`がlicenseの許可集合を確かめない、欠陥注入をCIで流していない | CI-03の候補 |
| 4 | Hono 5.xの見直し（14日を満たすのは2026-12-22）と、Honoを続けるか | DOC-09 M-4 |
| 5 | 一覧・receipt・PAPのGatewayへの移行 | v0.1の後 |
| 6 | 実際のIdPで`Accept-Encoding: identity`に従うかの確認（DOC-14 §4） | 配置の前 |
| 7 | ADR-048・ADR-034の決定 | 業務ホストへの導入を説明する前（DOC-12 §4） |

GitHubのIssueは作成していない（外部サービスへの書込みは、POの指示があるときだけ行う）。

## 8. 依存差分

なし（lockfileの差分もない）。

## 9. 安全上の残余リスク・未検証

- **合成のIdP・upstreamだけ:** 鍵・token・upstreamは、試験の中で作った合成のもの。実際のIdPのJWKSの答え（圧縮・Content-Type・鍵の形）と、実際のupstreamの答えは違い得る。
- **参照ホストの範囲:** Gatewayを通るのは2つのrouteだけ。他のrouteは旧入口のままで、Gatewayの検査（Bearer・上限・形式）を受けない。
- **SQLiteの参照ホスト:** Gatewayの経路の試験は、SQLiteの参照ホストで行った。PostgreSQLのadapterは、それぞれの試験（§5の`test:postgres`）で確かめた。
- **1台の開発機:** 試験と欠陥注入は1台で行い、CIでは欠陥注入を流していない（§7の3）。

## 10. 次

- リリースの準備（DOC-12 §4の3）: 独立レビュー、release note、NOTICE、公開するパッケージの範囲。

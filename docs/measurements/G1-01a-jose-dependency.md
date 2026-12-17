# G1-01a | joseの依存調査（ADR-019）と、検証・JWKS取得の振る舞い

- 実施日: 2026-12-17 JST
- ブランチ: `g1/01a-identity-adr`（main `f969249`の上）
- 位置付け: G1-01（jose identity adapter）を3つに分けた1つ目。ADR-058（proposed）の起案の材料。G1-01bで検証の本体（G01）、G1-01cでJWKSの取得とキャッシュ（G02）を作る
- 受入（このdeltaの範囲）: ADR-019の導入時の記録（版・公開日・advisory・license・保守者）。05 §1・02の表「JWT/JWKS: jose」の調査項目（issuer/audience/alg固定、exp/nbf、鍵ローテーション、キャッシュとネットワーク制限）
- 関係: ADR-019、ADR-002、ADR-058（起案）、05 §1、06 S04・S19、受入G01・G02
- 情報源: npm registry（`npm view`）、GitHub Advisory Database（`gh api /advisories`）、GitHub上のjoseのソース（`gh api repos/panva/jose/contents/...?ref=v6.2.19`）
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0

**このdeltaでは、joseをインストールしていない。** `package.json`・lockfileは変えていない。`pnpm audit`・SBOMは、導入するG1-01bで行う。

## 1. 版の選択（14日ルール）

`npm view jose`（2026-12-17に実行）:

| 版 | 公開日（UTC） | 14日以上か |
|---|---|---|
| 6.2.16 | 2026-11-08 | 済 |
| 6.2.17 | 2026-11-09 | 済 |
| 6.2.18 | 2026-11-18 | 済 |
| **6.2.19** | 2026-11-30 | **済（17日）** |
| 6.3.0 | 2026-12-05 | 未（12日） |
| 6.3.1 | 2026-12-08 | 未（9日）。`latest` |

- 候補は**6.2.19**とする。
- 6.3.0は2026-12-19に、6.3.1は2026-12-22に14日を満たす。G1-01bで導入するときに、満たした版と変更点を見直す。G0-02と同じく、最新版が14日未満なら1つ前の版を選ぶ。

## 2. 供給網の記録

| 項目 | 6.2.19 | 備考 |
|---|---|---|
| license | MIT | |
| 直接依存 | なし（`dependencies`が空） | 推移的な依存も0 |
| 保守者（npm） | 1人 | **単独の保守者**。G0-02のhonoと同じく、記録して見直しの条件にする（§5） |
| 展開後の大きさ | 222,448 B（`dist.unpackedSize`） | |
| 配布物 | `exports`の既定はすべて`./dist/webapi/*`（Web API版。Node専用の版はない） | neutral platformでbundleできる見込み（G1-01bの`package:check`で確かめる） |
| advisory（GitHub Advisory DB、`affects=jose`） | 3件。いずれも旧版で、6.xは対象外 | GHSA-hhhv-q57g-882q（medium、`>= 3.0.0, <= 4.15.4`ほか）、GHSA-jv3g-j58f-9mq9（medium、`<= 4.9.1`ほか）、GHSA-58f5-hfqc-jgch（medium、`< 3.11.4`ほか） |

G0-02の記録（6.2.19、「既知advisoryは旧版（≤4.15.4）のみ」）と同じ結論である。

## 3. 検証（`jwtVerify`）の振る舞い（v6.2.19の型定義`src/types.d.ts`）

| option | 振る舞い | ADR-058での扱い |
|---|---|---|
| `algorithms` | 受け付ける`alg`の一覧。既定は鍵に合うすべて。`alg: "none"`は決して受け付けない | profileの固定の一覧を必ず渡す（非対称の署名だけ） |
| `issuer` | `iss`の照合（文字列か配列） | profileの1つのissuerを渡す |
| `audience` | `aud`の照合 | profileのaudienceを渡す |
| `typ` | JWTの`typ`ヘッダーの照合 | ID tokenとの区別の手段の1つ |
| `requiredClaims` | 必須のclaim。**`exp`は、ここに入れないと必須にならない** | `exp`・`iat`・`sub`・`iss`・`aud`を必ず入れる |
| `clockTolerance` | 時刻の許容差 | profileで上限つき |
| `maxTokenAge` | `iat`からの最大の経過 | 任意 |
| `currentDate` | 検証の時刻 | ホストの時計を渡す（パッケージは時計を読まない。ADR-058 §4） |
| `crit` | 認識する`crit`の名前。認識しない`crit`は拒否 | 既定のまま（何も認識しない） |

## 4. JWKSの取得（`createRemoteJWKSet`、`src/jwks/remote.ts`）の振る舞い

| 点 | 振る舞い | 05 §1の要求との差 |
|---|---|---|
| redirect | `redirect: 'manual'`。200以外は失敗にする | redirectに従わない（要求どおり） |
| 締切 | `AbortSignal.timeout(timeoutDuration)`、既定5000 ms | 要求どおり（パッケージの中のtimer） |
| 大きさ | `response.json()`で全体を読む。**bytesの上限がない** | 要求（サイズ上限）を満たさない |
| Content-Type | 検査しない（`accept`ヘッダーは送る） | 登録値だけ、という05 §1の方針と合わない |
| キャッシュ | `cacheMaxAge`（既定600,000 ms）を過ぎると、次の検証で取り直す | 取り直しは検証の経路の中で待つ |
| 知らない`kid` | `cooldownDuration`（既定30,000 ms）を過ぎていれば、1回取り直す | 取り直しの頻度は抑えられる |
| 取り直しの失敗 | キャッシュが古いときに取り直しに失敗すると、検証は失敗する。**古い鍵を期限つきで使い続ける仕組みはない** | 要求（鍵更新失敗時の既存鍵利用期限）を満たさない |
| 鍵の形 | `createLocalJWKSet`に渡す。秘密鍵の成分（`d`など）を含む集合を拒否するかは、このファイルでは見ていない | G1-01cで試験する |
| 時計 | `Date.now()`を読む | パッケージのソースではない（依存の中）。ホストの時計を渡せない |
| 取得の実装 | `fetch`。`[customFetch]`で差し替えられる | 差し替えれば、上限つきの読み取りを入れられる |

まとめ: joseの検証（`jwtVerify`、`createLocalJWKSet`）は要求に合う。JWKSの取得（`createRemoteJWKSet`）は、bytesの上限・Content-Typeの検査・古い鍵の利用期限を持たない。ADR-058は、取得とキャッシュをAccessKitが持ち、joseには検証だけをさせる案を提案する（ADR-058 §5）。

## 5. 見直しの条件

- 単独の保守者: 新しい版を入れるときに、advisoryと変更点を見る。保守が止まったときは、`jose`を使う部分（検証の1関数）を差し替えられるように、adapterの外にjoseの型を出さない（ADR-058 §1）。
- 6.3.xが14日を満たしたら、G1-01bの導入の時点で見直す。

## 6. 実行したコマンド

| コマンド | 結果 |
|---|---|
| `npm view jose --json` | 版と公開日、license MIT、保守者1人、`dependencies`なし（§1・§2） |
| `npm view jose@6.2.19 dist.unpackedSize engines exports --json` | 222,448 B、`exports`はWeb API版（§2） |
| `gh api "/advisories?ecosystem=npm&affects=jose&per_page=20"` | 3件、いずれも6.xは対象外（§2） |
| `gh api "repos/panva/jose/contents/src/jwks/remote.ts?ref=v6.2.19"` | §4 |
| `gh api "repos/panva/jose/contents/src/types.d.ts?ref=v6.2.19"` | §3 |

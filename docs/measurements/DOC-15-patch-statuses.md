# DOC-15 | ADR-060の改め案（PATCHの答えのstatus）

- 実施日: 2026-12-19 JST
- ブランチ: `doc/15-patch-statuses`（main `16563ae`の上）
- 位置付け: G1-03d（PR #90）で見つけた、ADR-060 §3の文と参照ホストの規則・実装の食い違いを、ADR-060の改め案にする
- 成果: [ADR-060](../adr/ADR-060-composed-routes-and-upstream.md)の「改め案（DOC-15、2026-12-19 PO決定）」と「POに決めてほしいこと」7。POは(a)を案A（§3の文を改める）に決めた（§3）。ADR-060 §3の文を、決定に合わせて改めた
- しなかったこと: コード・契約・試験は変えていない。ADR-060の決定（DOC-13の1〜6）は変えていない

## 1. 問題

ADR-060 §3の`writeRoute`の起案の文（DOC-15で改める前）:

> 答えの表は参照ホストの今の規則（409・412・422・428・503）に合わせ、200の`etag`は応答の再認可の証跡のversionから作る。

この5つのstatusは、参照ホストの規則ではない。

- **出どころ:** Gatewayがhandlerに許す閉じた一覧`ANSWER_STATUSES`（200・201・400・403・404・409・412・422・428・503。ADR-059「G1-02bで具体化したこと」、`packages/gateway/src/index.ts`）のうち、200・201・400・403・404を除いた5つと一致する。起案（G1-03a）のとき、Gatewayの一覧を参照ホストの規則として写したと考えられる。
- **参照ホストの規則:** 旧入口のPATCH（G1-03dの前の`updateItem`）は、handlerとして200・400・404・409・500・503で答えた（他に、認証の401、方式の405、本文の413・415）。412・422・428を使ったことはなく、`If-Match`を読まない。
- **前提条件のstatus:** 412・428は`If-Match`の前提条件のstatusである。ADR-059の改め（DOC-10 (b)）は、「`If-Match`・`If-None-Match`はGatewayでは読まない（304・412をGatewayは作らない）。versionの照合は、今までどおり本文の`expectedVersion`で行う」と決めている。
- **契約:** contracts/11 §4のPATCHは、request「operationId, expectedVersion, patch」、成功「receipt + 再認可済みDTO」、拒否・失敗「409/403/404、重複キー異内容拒否」である。412・422・428はない。ADR-060は、contracts/11を変えないと決めた（Compatibility）。

## 2. 今の実装（G1-03d）

`@accesskit/facade`の`writeRoute`は、参照ホストの今の規則で答える（G1-03dの記録§3.4の表）。

| status | とき |
|---|---|
| 200 | committed（受領と再認可した項目、`etag`は応答の決定のversion。項目を渡せなければ受領だけ）、同じ操作の再生 |
| 400 | 本文がcontracts/11 §4の形でない、validateの拒否、取引の`invalid`、入力のDLPの内容の拒否（`confirm`が`true`のとき） |
| 404 | 行がない・決定の拒否・受領を見せられない・入力のDLPの`confirm`が`true`でない |
| 409 | `version_conflict`（本文の`expectedVersion`が今のversionと違う）、`operation_conflict`（同じ操作IDで違う内容） |
| 500 | ホストの誤り（`load`の例外、外れた形の`prior`・setup） |
| 503 | 締切・abort・取引の`busy`・2度目の`stale`・`commit_unknown`・入力のDLPが動かない |

旧入口のPATCHとの同値は、同じ20の要求をGatewayと旧入口に送り、status・ヘッダー・本文をbytesで比べる試験で確かめた（`examples/reference-host/test/gateway-write.test.mjs`。G1-03dの記録§4.2）。

## 3. 案と決定

ADR-060の「改め案（DOC-15）」に書いた。2026-12-19、POは案Aに決めた（ADR-060「POに決めてほしいこと」7）。要点:

- **案A（推す、採用）: §3の文を改める。** 「答えの表は参照ホストの今の規則（200・400・404・409・500・503）に合わせる。versionの照合は本文の`expectedVersion`で、`If-Match`の前提条件（412・428）と422は使わない」とする。コード・契約・試験は変えない。Gatewayの`ANSWER_STATUSES`も変えない（facadeが選ばないだけ）。
- **案B: `If-Match`の前提条件をv0.2で入れる。** v0.1（G1のGateまで。DOC-12）は案Aの文で出す。v0.2で、PATCHに`If-Match`を求め（ないときは428、違えば412）、contracts/11 §4・ADR-059の改め・ADR-041・参照ホスト・`writeRoute`・試験を改める。
- **案C: 文を改めない。** 「G1-03dで実装したこと」の注記だけにし、決まったADRの文と実装が違うままG1のGateの報告に入る。

案Aを推す理由:

- §3の文の意図（参照ホストの今の規則に合わせる）は、そのまま守られる。違うのは、括弧の中の数字だけである。
- contracts/11とADR-059の改め（DOC-10）に合う。決まったADRどうしの食い違いがなくなる。
- 実装は、旧入口とbytesで同値であることを試験で確かめてある。改めても、コードも契約も変わらない。

案Bを今入れない理由: 本文の`expectedVersion`で照合する今の契約に対し、`If-Match`はもう1つの照合の道になる。受領の内容の指紋（ADR-041）に何を入れるか、2つが食い違うときにどちらに従うか、を決める必要があり、v0.1の範囲（DOC-12）を越える。

## 4. 決定の後の作業

- 案A（採用）: ADR-060 §3の文を改め、「改め案（DOC-15）」を「PO決定」にし、Status・README・G1-03dの記録の注記を改めた（ドキュメントだけ。このブランチで行った）。G1-03eのG1のGateの報告では、§3の文と実装が一致しているものとして扱う。
- 案B: 案Aの作業に加え、v0.2の候補として`If-Match`の前提条件を記録する（v0.1のrelease noteに「versionの照合は本文の`expectedVersion`」と書く）。
- 案C: G1-03eのG1のGateの報告に、食い違いを残余として書く。

## 5. 確かめたこと

コマンドは実行していない（文書の照合だけ）。照合した箇所:

- ADR-060 §3・Compatibility・「G1-03dで実装したこと」
- ADR-059「G1-02bで具体化したこと」（handlerのstatusの一覧）、DOC-10 (b)（`If-Match`をGatewayで読まない）
- contracts/11 §4（`docs/plan/v0.1/contracts/11_Public_Contracts.md`）
- `packages/gateway/src/index.ts`の`ANSWER_STATUSES`、`packages/facade/src/write.ts`の答えの表
- G1-03dの記録§3.4・§4.2

# I0-01 | 参照ホスト薄い縦切り

- 実施日: 2026-12-04 JST
- ブランチ: `i0/01-reference-host`（main `40e1aec`の上）
- 受入: I00（参照ホストの単体GETでcore+providerを実利用し、発見した契約の不備をD1/E1着手前にADR/Issueへ反映）
- 環境: Node v26.13.0 / darwin-arm64、`node:sqlite`（同梱SQLite 3.54.1）、pnpm 12.23.0

## 1. 変更範囲

| 対象 | 内容 |
|---|---|
| `examples/reference-host/`（新規、`@accesskit/reference-host`、private） | 参照ホスト。製品パッケージではない。依存は`@accesskit/core`と`@accesskit/provider-casl`（`workspace:*`）だけ。新しい外部依存はない |
| `src/host.mjs` | Nodeの`http`だけで書いたhost。`127.0.0.1`だけで待ち受け、`GET /v1/tickets/:id`の1 routeを持つ |
| `src/db.mjs` | `node:sqlite`の1表（`tickets`、`STRICT`、主キーは`(tenant_id, id)`）。GETは読取り専用の接続を使い、tenantで絞ったSQLで1行を読む |
| `src/snapshot.mjs` | 行からResourceSnapshotを作る。許可fieldからDTOを作る。catalogの名前とcolumnの対応は、ホスト側の表で持つ |
| `src/directory.mjs` | 合成の主体ディレクトリとsession。access epochは、tenant policy epochとprincipal epochの合成（ADR-016） |
| `src/policy.mjs` | policyの有効化。保存したbytesのdigestを計算し、検査してから`compilePolicy`する（CASL provider） |
| `test/host.test.mjs`（9件） | 実loopback HTTPと実SQLiteファイルを使った試験 |
| `pnpm-workspace.yaml`、ルート`package.json` | `examples/*`をworkspaceに加えた。試験のglobに`examples/*/test/**`を加えた |
| ADR | ADR-023、ADR-024（proposed）を追加し、一覧を更新した |

参照ホストはJavaScript（ESM）で書いた。TypeScriptで書くと`@types/node`が必要になるが、これはG0-02で評価していない依存なので入れなかった。型は、公開APIのJSDoc参照に留めた。

## 2. 縦切りの流れ

1. **session:** `Authorization: Bearer <token>`から、sessionに保持したPrincipalSnapshotを得る。なければ401。tokenは起動ごとの乱数で、ログに出さない。
2. **行の読込み:** sessionのtenantと、URLのIDで1行を読む。
   - IDはcontracts/11 §1.1のopaque token（可視ASCII、1〜256文字）として、読む前に検査する。
   - 別tenantの行は、SQLの条件で読まない（INV-02の多重防御）。
3. **snapshotの作成:** 行からResourceSnapshotを作る。`expectedAccessEpoch`は、ディレクトリの現在値を使う。
4. **判定:** `authorize`する（action `read`）。`STALE_CONTEXT`なら、sessionのsnapshotを最新に取り直し、1回だけ判定し直す（03 §2「原則1回まで新snapshotで再試行」）。古いsnapshotでは答えない。
5. **応答:**
   - allowなら、許可fieldだけをcatalogの順でJSONにする。
   - それ以外はすべて、同じ404の本文（`code`と`correlationId`）にする（ADR-023）。
   - 理由（outcome・reasonCode・再試行の有無）は、correlationIdに紐づけてホストのログに出す。
   - ヘッダーは`cache-control: no-store`と`x-content-type-options: nosniff`。

## 3. 検証

`pnpm test`: **136 tests / pass 136 / fail 0**（A1-06の127件に、参照ホストの9件を追加）。

| 試験 | 内容 |
|---|---|
| loopback | 待ち受けアドレスが`127.0.0.1`だけ |
| allow | 本人の行・agent・auditor・serviceの4つで、許可fieldだけが返る。属性（`ownerId`、`restricted`、`priority`）や主体IDは、本文に出ない |
| 同じ404 | 次の10通りで、本文のキーが`code`と`correlationId`だけで、内容も同じになる: `NO_GRANT`、`MANDATORY_DENY`、別tenantの行、行なし、NULL属性（`INVALID_INPUT`）、安全な範囲を超える整数（`INVALID_INPUT`）、所属無効、policyのないtenant、不正なpercent-encoding、opaque tokenでないID |
| ログ | outcomeとreasonCodeはcorrelationIdで追える。本文・title・主体ID・行ID・未登録role名はログに出ない。別tenantの行は`no_row`（SQLで読まれず、判定もされない） |
| 入口 | session・Bearer以外の方式・route外のpath（query付き・末尾`/`・別版）は通らない。GET以外は405（`allow: GET`）。長すぎるURLは414 |
| role変更 | login後にroleが変わると、次のrequestで`STALE_CONTEXT`になり、snapshotを取り直して新しいroleで判定する。roleを外すと、同じsessionでも404になる |
| tenant epoch | tenant policy epochを進めると、そのtenantのsessionはすべて1回再試行し、その後は再試行しない |
| 同値性 | org-aの7主体×6行の全組合せで、HTTPの結果が、同じsnapshotでの`authorize`と一致する。allowなら本文のキーが`fields`と同じ順で、値は行のcolumnと等しい。allow以外は404。allowとそれ以外がそれぞれ10件以上あることも確かめた |
| policy有効化 | digestは保存したbytesのSHA-256で、`CompiledPolicy.policyRef.digest`に入る。重複キー（入れ子・配列内を含む）・BOM・不正なUTF-8は、compileの前に拒否する |

**試験が欠陥を検出すること:** 参照ホストのソースに15通りの欠陥を1つずつ入れた。14通りで試験が失敗した。

| 区分 | 欠陥 |
|---|---|
| 行の読込み | SQLでtenantを絞らない（2通り） |
| 応答の中身 | 行全体を返す、全fieldを返す、404の本文にreasonCodeを入れる |
| 応答の区別 | denyを403にする、errorを500にする |
| epoch | ホストがepochを照合しない、staleでsnapshotを取り直さない |
| 入口 | Bearer以外の認証方式も受け付ける、全interfaceで待ち受ける |
| snapshot・ログ・有効化 | NULL属性を空文字列にする、ログにtitleを入れる、重複キー検査なし |

残る1通り（範囲外の整数を`Number`に変換する）では、試験は失敗しなかった。変換しても値は安全な範囲外のままで、coreが`INVALID_INPUT`にするため、判定は変わらない（等価な変更）。

## 4. ホスト側から見つかった契約の不備と反映先（I00）

| # | 見つかったこと | 反映先 |
|---|---|---|
| 1 | **errorの応答が未規定。** 順位3以降のerrorは行が存在するときだけ起きるので、500で返すと存在が分かる。行の読込み時の例外（範囲外の整数）も同じ。compiled policyのないtenantの扱いも未規定 | **ADR-023**（proposed）: deny・error・行なし・policyなしは同じ404。理由はログとADR-018の指標へ。行ごとの値の異常は例外にせず`INVALID_INPUT`まで運ぶ。E1の応答規則に引き継ぐ |
| 2 | **digestの対象（canonical content）が未定義。** 保存bytesとparse後のobjectがずれ得る。とくに重複キーは、digestとcompileの対象を食い違わせる。coreはparse済みのobjectを受け取るので、検出できない | **ADR-024**（proposed）: digestは保存したUTF-8 bytesのSHA-256。重複キー・BOM・不正UTF-8はcompile前にホストが拒否する。I1-06（PAP）の実装条件 |
| 3 | **保存値とsnapshotの対応はホストの責務だが、規則が書かれていない。** 例: SQLiteにbooleanがない（0/1）、INTEGERは64bit（安全な整数の範囲外がある）、NULLを「欠落」として渡すか（候補ruleが参照したときだけ`INVALID_INPUT`）、`null`の値として渡すか（常に順位1で`INVALID_INPUT`）、versionは整数か文字列か。どれもfail closedだが、ホストによって拒否の範囲が変わる | 提案Issue **I1-01への追加**: 参照ホストの対応表（§2の`snapshot.mjs`）を、I1-01のsnapshot生成規則として文書化する。NULLは「欠落」と統一することを提案する |
| 4 | **IDの形の規則が、ホストから使えない。** opaque tokenの規則（可視ASCII、1〜256文字）はcoreの内部関数で、exportされていない。ホストはDBを引く前に同じ規則を書き直すことになる | 提案Issue（P3）: 規則をcontracts/11 §1.1の文言に留めるか、検査関数を公開APIにするかをD1/E1で決める。公開APIにするなら、ADR-013の範囲で追加する |
| 5 | **投影は、判定に使った行と同じものから作る必要がある。** `authorize`はfield名を返すだけで、field→column対応、DTOの作成、判定と同じ行objectを使うこと（再読込みしない）はホストに任されている。catalogのfield `id`と`ResourceSnapshot.id`が重なる | **D1-01**（平坦DTO allow-list）の入力: 投影APIは、decisionと、判定に使った同じsnapshot（行）を受け取る形にする（D03の参照共有の扱いと合わせる） |
| 6 | **STALE_CONTEXTの再試行は、既存の規定で足りた。** 03 §2の「原則1回まで新snapshotで再試行、なお不明なら拒否」に従って実装できた。session保持のsnapshotと、ディレクトリの現在epochの組で自然に表せた | 不備なし。E1-03の`stale_retry`指標の発生点として記録する。「返却直前の最終チェック」は、外部I/Oのないこの縦切りでは判定と応答が同期のため不要。E1で扱う |
| 7 | **`node:sqlite`はNode 26でStability 1.2（Release candidate）。** Node 26.14のdocsでは、`DatabaseSync`が`Database`の非推奨の別名（DEP0210）になっている | I1-01への注記: `Database`を使う（参照ホストは`Database`を使用）。整数は`readBigInts`で読み、範囲の判定はsnapshotで行う |

GitHubのIssueは作成していない（外部サービスへの書込みは、POの指示があるときだけ行う）。上の提案Issue（#3、#4）と、D1-01・E1・I1-06への引継ぎ事項は、この記録とADRに置いた。

## 5. 依存差分

なし。参照ホストは、Nodeの組込みmodule（`http`、`crypto`、`fs`、`node:sqlite`）と、workspaceの2パッケージだけを使う。lockfileの差分は、workspaceのmember追加だけである。

## 6. 安全上の残余リスク・未検証

- **認証は合成:** sessionはメモリ上の乱数tokenで、loginも失効もない。実際の認証（G1のJWT等）は扱っていない。tokenの照合は`Map`の引き当てで、時間差攻撃への対策はしていない（loopback限定の参照コードとして許容）。
- **単一プロセス・単一接続:** 読取り専用の接続が1つで、書込みと失効の競合（I03）、複数接続（I1）は扱っていない。
- **最終チェック:** 判定と応答が同期のため、返却直前の再照合（03 §2）は実装していない。外部I/Oが入るE1以降で必要になる。
- **errorが利用者から見えない:** ADR-023により、`INVALID_INPUT`や`PROVIDER_ERROR`も404になる。検知はログだけで、運用指標はE1-03まで未実装。
- **HTTPの範囲:** Nodeの`http`の既定値（header上限など）に依存する。HTTPの実bytes検査、chunk、UTF-8（G03）はG1で扱う。
- **ADR-023・024はproposed:** 採否はPOが決める。不採用の場合は、参照ホストの応答とpolicy有効化を合わせて改める。

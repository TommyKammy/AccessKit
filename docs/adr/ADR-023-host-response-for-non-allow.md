# ADR-023 | allow以外の判定は、denyもerrorも同じ「存在しない」応答にする

- Status: accepted（DOC-01、2026-12-05 PO決定。根拠: I0-01の10通りの同一404の試験と、E1-04 Gateの統合の負の試験（障害注入時もallow以外は同じ404））
- 経緯: proposed（I0-01、2026-12-04。採否はPO）
- Date: 2026-12-04
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 関係: contracts/11 §4（参照ホストAPI）、ADR-018（運用指標）、ADR-022（最小error evidence）

## Context

contracts/11 §4は、単体GETの拒否を「404（存在と権限を区別しない）」とし、「403/404はhostの存在秘匿規約で選択、エラーに対象の存在・属性を含めない」とする。しかし`authorize`の`outcome: 'error'`をどう返すかは書いていない。

I0-01の参照ホストで単体GETを通すと、順位3以降のerrorは**行が存在するときにしか起きない**ことが分かった。属性の欠落・型違反（`INVALID_INPUT`）、provider障害（`PROVIDER_ERROR`）がそうである。例:

- `owner_id`がNULLの行を、所有者条件のgrantで判定する。
- 64bit整数の`priority`が、安全な整数の範囲を超えている。

errorを500で返すと、denyの404との違いから、「そのIDの行が存在する」ことが外から分かる。同じく、行の読込み時の例外（範囲外の整数で`node:sqlite`が投げる`ERR_OUT_OF_RANGE`など）も、存在する行でだけ起きる。

ホストにそのtenantのcompiled policyがない場合の応答も、規定がない。

## Decision

- 単体の読取で、行がない、別tenant、compiled policyがない、`deny`、`error`のいずれも、同じ本文の404にする。本文は`{ code: 'not_found', correlationId }`だけで、reasonCodeや属性を含めない。
- 行ごとの値の異常は、読込みで例外にせず、snapshotまで運んで`authorize`の`INVALID_INPUT`にする。参照ホストでは、整数をBigIntで読み、安全な範囲外の値をBigIntのまま渡す。
- 500を返すのは、行の有無に依存しない障害（DBへ接続できない等）だけにする。
- 理由は、correlationIdに紐づけてホストのログに出す。出すのはoutcome・reasonCode・stale再試行の有無だけで、request値は出さない。
  - error（とくに`INVALID_INPUT`、`PROVIDER_ERROR`）は利用者から見えなくなるので、ADR-018の運用指標（reasonCode別件数）で検知する。指標はE1-03で実装する。
- 401（認証不成立）は、対象と無関係に決まるので区別してよい。

## Alternatives

- errorを500で返す: 運用者が気付きやすい。しかし、行の存在が外から分かる（S06、INV-14の趣旨）。却下。
- denyを403、存在しない行を404にする: 権限の有無と存在が区別される。contracts/11 §4の「存在と権限を区別しない」に反する。却下。
- errorだけ503で返す: 500と同じく存在が分かる。却下。

## Security invariants

INV-01（errorはallowにならない）、INV-02（別tenantは読まない）、INV-14（応答・ログにrequest値を出さない）。脅威はS06（存在漏えい）、S16（エラーへの原文）。

## Compatibility

契約の型は変えない。contracts/11 §4の表に「errorも404」と、「理由はログと指標へ」の注記を加える案である。E1（enforcement）の応答規則に引き継ぐ。

## Verification evidence

I0-01（`docs/measurements/I0-01-reference-host.md`）: 次の10通りが、同じ404の本文になることを確かめた。

- `NO_GRANT`、`MANDATORY_DENY`、`INVALID_INPUT`（NULL属性、範囲外の整数）、`INACTIVE`。
- 行なし、別tenantの行、compiled policyなし。
- 不正なIDの表記（2通り）。

ログには、reasonCodeだけが残る。

## Rollback

errorを500に戻すのは、存在秘匿を求めないホストの判断としてなら可能（安全側ではない）。

# ADR-024 | policy・catalogのdigestは保存したbytesに対して計算し、重複キーはcompile前に拒否する

- Status: accepted（DOC-01、2026-12-05 PO決定。根拠: I0-01の参照ホストの試験（保存bytesからのdigest、重複キーの有効化前拒否））
- 経緯: proposed（I0-01、2026-12-04。採否はPO）
- Date: 2026-12-04
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 関係: 03 §2（「canonical contentのdigest計算」）、contracts/11 §1（`PolicyRef.digest`、`CatalogRef.digest`）、ADR-015

## Context

03 §2は、ホストが「canonical contentのdigest」を計算するとしている。contracts/11 §1は、digestの計算と照合をホストの責務とする。しかし、何をcanonical contentとするかは定義されていない。

I0-01の参照ホストでpolicyを有効化すると、次のずれが分かった。

- ホストは、保存した文書（bytes）からdigestを計算する。
- `compilePolicy`は、そのbytesをホストが`JSON.parse`したobjectを受け取る。内部では、objectを`JSON.stringify`した形で検証・計測・compileする。
- JSONの同じobjectに**同じキーが2回**あると、`JSON.parse`は後の値だけを残す。digestは両方を含むbytesを指すが、compileされるのは後の値だけになる。監査で「このdigestの文書」を読む人と、評価器とで、見ている規則が食い違う。
- UTF-8として不正なbytesやBOMも、decoderの設定によって黙って置き換わり得る。
- coreは、parse済みのobjectしか受け取らないので、重複キーを検出できない。

## Decision

- digestは、保存した不変revisionの**UTF-8のbytesそのもの**に対するSHA-256とし、`sha256:<hex>`の形にする。再整形（canonicalization）はしない。
- ホストは、compileの前にbytesを次のとおり検査する。いずれかに当たれば、有効化しない。
  - `TextDecoder('utf-8', { fatal: true })`でdecodeする（不正なbytesはerror）。
  - BOMを許さない。
  - どのobjectにも重複キーがないことを確かめる。
- compileに渡すのは、検査したbytesそのものを`JSON.parse`したobjectに限る。
- 公開時（PAP、I1-06）とload時の両方で、同じ手順でdigestを計算・照合する。

## Alternatives

- JSONの正規化（RFC 8785 JCS等）をdigestの対象にする: 書式の違いでdigestが変わらない。しかし、正規化の実装（数値表現、Unicode）が新しい依存か自前の実装になる。保存bytesの監査とも一致しない。I1で必要になれば別ADRとする。
- 重複キーの検出をcoreに入れる: coreの入力はparse済みのobjectなので、検出できない。文字列を受け取るAPIを増やすことになる。却下。

## Security invariants

INV-05（policyの不変性・束縛。compiled policyとrevision・digestの一意な組）。脅威はS18（policy公開・変更による権限拡大。監査と評価の食い違い）。

## Compatibility

契約の型は変えない。03 §2の「canonical content」を「保存したUTF-8のbytes」と読む注記を、contracts/11 §1に加える案である。I1-06（PAP公開とversion）の実装条件にする。

## Verification evidence

I0-01: 参照ホスト（`examples/reference-host/src/policy.mjs`）は、保存したbytesからdigestを計算し、それが`CompiledPolicy.policyRef.digest`に入ることを試験した。重複キー（入れ子・配列内を含む）は、有効化の前に拒否した。

I1-06（[記録](../measurements/I1-06-pap-publication.md)、ADR-042）: 公開時とload時に同じ検査（`documentOf`）を行う。公開は、文書を文字列で受けてそのUTF-8のbytesを検査・保存し（孤立surrogateは拒否）、重複キー・BOM・schema/semantic違反・別tenantの文書を保存しない。load時は保存bytesのdigestを計算し直し、保存したdigestと違えば、そのrevisionを使わない（試験で、APIを通さずに入れた行を拒否した）。

## Rollback

重複キー検査は安全側の追加なので、外すことはしない。digestを正規化した文書に対して計算する方式へ移る場合は、新しいADRで、revisionごとに方式を記録する。

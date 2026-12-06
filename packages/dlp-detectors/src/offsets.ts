// Offset helpers for detector adapters (D2-02; 04 §3 "外部Detectorがcode point等で返す場合adapterで
// 厳密変換。surrogate split・範囲外・不一致はerror"; ADR-051). A host that writes its own adapter
// converts and checks every range with these before it reports a finding; a range that does not
// convert is an error of that detector, never a guess.
export { codePointRangeToUtf16, isRangeOf, widthFold } from './fold.js';

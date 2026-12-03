# G0 PoC（隔離・凍結）

G0（開発開始パック v0.1）の検証用コードです。**製品コードではありません**。`packages/` から参照しないでください。結果の記録は `docs/measurements/G0-0*.md` にあります。

```bash
pnpm install --frozen-lockfile --ignore-scripts
pnpm test      # validator生成 + node:test（fixture、差分、CASL挙動、compile・authorize時のprovider guard、redact/validator）
pnpm measure   # bundleサイズと性能（out/measure.json）
```

差分試験の件数とseedは `FC_RUNS`、`FC_SEED` で変更できます（既定 2000 / 20261203）。

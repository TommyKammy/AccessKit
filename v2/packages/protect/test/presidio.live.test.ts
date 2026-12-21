import { localPresidio } from '../../../scripts/fixture-services.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { JsonProtector, PresidioDlpProvider } from '../src/index.js';
import {
  ALL_TOP_FIELDS,
  makeDirective,
  makeSampleRecord,
  TestTicketContract,
  ticketArrayFilters,
} from './fixtures.js';

const RUN_LIVE = process.env.RUN_LIVE_PRESIDIO === '1';

describe(
  'presidio.live: Docker 実 Presidio 結合テスト',
  { skip: !RUN_LIVE ? 'Run with scripts/with-fixtures.ts test:live' : false },
  () => {
    if (!RUN_LIVE) return;
    const { analyzer: ANALYZER_URL, anonymizer: ANONYMIZER_URL } = localPresidio(process.env);
    const protector = new JsonProtector(
      new PresidioDlpProvider({ analyzerUrl: ANALYZER_URL, anonymizerUrl: ANONYMIZER_URL, language: 'en' }),
    );

    it('実 Presidio で自由記述 PII が除去される', async () => {
      const t0 = performance.now();
      const res = await protector.protectRead(
        TestTicketContract,
        makeSampleRecord(),
        makeDirective({
          allowedFields: new Set(ALL_TOP_FIELDS.filter((f) => f !== 'internal_note')),
          stripRestricted: true,
        }),
        { arrayItemFilters: ticketArrayFilters, dlpTimeoutMs: 3000 },
      );
      const elapsed = performance.now() - t0;
      assert.equal(res.ok, true);
      if (!res.ok) return;
      const raw = new TextDecoder().decode(res.value.bytes);
      assert.equal(raw.includes('john.miller@acme-corp.example'), false);
      assert.equal(raw.includes('John Miller'), false);
      console.log(`[presidio.live] protectRead ok in ${elapsed.toFixed(1)}ms`);
    });
  },
);

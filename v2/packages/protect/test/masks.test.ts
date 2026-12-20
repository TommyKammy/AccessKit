import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyStructuredMask,
  FIXED_REDACTION_MARKER,
  maskEmail,
  maskPhoneLast4,
} from '../src/index.js';

describe('masks: 構造化部分マスクと非文字列フォールバック', () => {
  it('maskEmail は先頭1文字とドメインを残し、不正形式は固定マスクへ倒す', () => {
    assert.equal(maskEmail('john.miller@acme-corp.example'), 'j***@acme-corp.example');
    assert.equal(maskEmail('  alice@example.com  '), 'a***@example.com');
    assert.equal(maskEmail('a@example.com'), FIXED_REDACTION_MARKER);
    assert.equal(maskEmail('not-an-email'), FIXED_REDACTION_MARKER);
    assert.equal(maskEmail('trailing@'), FIXED_REDACTION_MARKER);
  });

  it('maskPhoneLast4 は末尾4桁のみ残し、4桁未満は固定マスクへ倒す', () => {
    assert.equal(maskPhoneLast4('090-1234-5678'), '***-****-5678');
    assert.equal(maskPhoneLast4('+1 (415) 555-0192'), '***-****-0192');
    assert.equal(maskPhoneLast4('123'), FIXED_REDACTION_MARKER);
  });

  it('applyStructuredMask は各戦略と null / 非文字列を安全に処理する', () => {
    assert.deepEqual(applyStructuredMask('secret', 'none'), { omit: false, value: 'secret', masked: false });
    assert.deepEqual(applyStructuredMask('secret', 'remove'), { omit: true, value: undefined, masked: true });
    assert.deepEqual(applyStructuredMask('secret', 'redact_fixed'), { omit: false, value: '***', masked: true });
    assert.deepEqual(applyStructuredMask(null, 'mask_email'), { omit: false, value: null, masked: false });
    assert.deepEqual(applyStructuredMask(12345678, 'mask_email'), { omit: false, value: '***', masked: true });
  });
});

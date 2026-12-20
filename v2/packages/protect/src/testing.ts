/**
 * テストコード専用の封印ヘルパー。
 * 本番 src/ からのインポートは scripts/check-boundaries.ts により CI で禁止される。
 */
export { sealJsonBytes } from './types.js';

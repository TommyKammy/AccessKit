import { err, ok, type Result } from '@accesskit/contract';
import type { DlpAnonymizeResult, DlpProvider } from './types.js';

export interface PresidioConfig {
  readonly analyzerUrl: string;
  readonly anonymizerUrl: string;
  readonly language?: string;
  readonly entities?: readonly string[];
  readonly scoreThreshold?: number;
  readonly fetchImpl?: typeof fetch;
}

interface PresidioAnalyzeItem {
  readonly entity_type: string;
  readonly start: number;
  readonly end: number;
  readonly score: number;
}

export class PresidioDlpProvider implements DlpProvider {
  private readonly analyzerEndpoint: string;
  private readonly anonymizerEndpoint: string;
  private readonly language: string;
  private readonly entities?: readonly string[];
  private readonly scoreThreshold: number;
  private readonly fetchImpl: typeof fetch;

  constructor(config: PresidioConfig) {
    this.analyzerEndpoint = `${config.analyzerUrl.replace(/\/+$/, '')}/analyze`;
    this.anonymizerEndpoint = `${config.anonymizerUrl.replace(/\/+$/, '')}/anonymize`;
    this.language = config.language ?? 'en';
    this.entities = config.entities;
    this.scoreThreshold = config.scoreThreshold ?? 0.4;
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  async anonymizeText(
    text: string,
    signal: AbortSignal,
  ): Promise<Result<DlpAnonymizeResult>> {
    if (signal.aborted) {
      return dlpUnavailable('dlp.presidio.aborted_before_call');
    }

    let analyzeItems: PresidioAnalyzeItem[];
    try {
      const analyzeBody: Record<string, unknown> = {
        text,
        language: this.language,
        score_threshold: this.scoreThreshold,
      };
      if (this.entities && this.entities.length > 0) {
        analyzeBody.entities = this.entities;
      }

      const anRes = await this.fetchImpl(this.analyzerEndpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(analyzeBody),
        signal,
      });

      if (!anRes.ok) {
        return dlpUnavailable(`dlp.presidio.analyze_http_${anRes.status}`);
      }

      const parsed: unknown = await anRes.json();
      if (signal.aborted) return dlpUnavailable('dlp.presidio.analyze_aborted');
      const length = Array.from(text).length;
      if (!Array.isArray(parsed) || !parsed.every((item: PresidioAnalyzeItem) =>
        item && typeof item.entity_type === 'string' && item.entity_type.trim().length > 0 &&
        Number.isInteger(item.start) && Number.isInteger(item.end) &&
        item.start >= 0 && item.start < item.end && item.end <= length &&
        Number.isFinite(item.score) && item.score >= 0 && item.score <= 1)) {
        return dlpUnavailable('dlp.presidio.analyze_malformed_response');
      }
      analyzeItems = parsed as PresidioAnalyzeItem[];
    } catch (e) {
      return dlpUnavailable(classifyFetchError('analyze', e));
    }

    if (analyzeItems.length === 0) {
      return ok({ anonymizedText: text, entitiesDetected: 0 });
    }

    try {
      const anonRes = await this.fetchImpl(this.anonymizerEndpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          text,
          analyzer_results: analyzeItems,
        }),
        signal,
      });

      if (!anonRes.ok) {
        return dlpUnavailable(`dlp.presidio.anonymize_http_${anonRes.status}`);
      }

      const parsed = (await anonRes.json()) as { text?: unknown };
      if (signal.aborted) return dlpUnavailable('dlp.presidio.anonymize_aborted');
      if (typeof parsed?.text !== 'string' || parsed.text === text) {
        return dlpUnavailable('dlp.presidio.anonymize_malformed_response');
      }

      return ok({
        anonymizedText: parsed.text,
        entitiesDetected: analyzeItems.length,
      });
    } catch (e) {
      return dlpUnavailable(classifyFetchError('anonymize', e));
    }
  }
}

function classifyFetchError(stage: 'analyze' | 'anonymize', e: unknown): string {
  if (e instanceof Error) {
    if (e.name === 'TimeoutError') return `dlp.presidio.${stage}_timeout`;
    if (e.name === 'AbortError') return `dlp.presidio.${stage}_aborted`;
  }
  return `dlp.presidio.${stage}_network_error`;
}

function dlpUnavailable(reasonTag: string): Result<never> {
  return err({
    code: 'DLP_UNAVAILABLE',
    publicMessage: 'Data protection service is temporarily unavailable.',
    httpStatus: 503,
    reasonTag,
  });
}

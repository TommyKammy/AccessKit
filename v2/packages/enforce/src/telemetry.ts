import { metrics, SpanStatusCode, trace, type Span } from '@opentelemetry/api';
import type { AccessChannel } from '@accesskit/contract';

const INSTRUMENTATION_NAME = '@accesskit/enforce';
const INSTRUMENTATION_VERSION = '2.0.0-mvp';

export interface TelemetryOutcome {
  readonly action: string;
  readonly resourceType: string;
  readonly channel: AccessChannel;
  readonly delegated: boolean;
  readonly policyVersion: string;
  readonly decision: 'allow' | 'deny' | 'error';
  readonly reasonTag: string;
  readonly dlpApplied: boolean;
  readonly dlpCalls: number;
  readonly dlpEntitiesDetected: number;
  readonly itemCount: number;
  readonly byteLength: number;
  readonly durationMs: number;
}

export class EnforceTelemetry {
  private readonly tracer = trace.getTracer(INSTRUMENTATION_NAME, INSTRUMENTATION_VERSION);
  private readonly meter = metrics.getMeter(INSTRUMENTATION_NAME, INSTRUMENTATION_VERSION);

  private readonly decisionCounter = this.meter.createCounter('accesskit.enforce.decisions', {
    description: 'Count of AccessKit enforcement outcomes (non-sensitive tags only)',
  });

  private readonly durationHistogram = this.meter.createHistogram('accesskit.enforce.duration', {
    description: 'End-to-end enforcement pipeline duration in milliseconds',
    unit: 'ms',
  });

  private readonly dlpEntityCounter = this.meter.createCounter('accesskit.dlp.entities_redacted', {
    description: 'Total PII entities redacted by conditional DLP',
  });

  private readonly shadowDiffCounter = this.meter.createCounter('accesskit.shadow.diffs', {
    description: 'Shadow mode mismatches between legacy host and AccessKit',
  });

  async withSpan<T>(
    spanName: string,
    attrs: {
      readonly action: string;
      readonly resourceType: string;
      readonly channel: AccessChannel;
      readonly delegated: boolean;
      readonly policyVersion: string;
    },
    fn: (span: Span) => Promise<T>,
  ): Promise<T> {
    return this.tracer.startActiveSpan(
      spanName,
      {
        attributes: {
          'ak.action': attrs.action,
          'ak.resource': attrs.resourceType,
          'ak.channel': attrs.channel,
          'ak.delegated': attrs.delegated,
          'ak.policy_version': attrs.policyVersion,
        },
      },
      async (span) => {
        try {
          return await fn(span);
        } finally {
          span.end();
        }
      },
    );
  }

  recordOutcome(span: Span, outcome: TelemetryOutcome): void {
    const baseAttrs = {
      'ak.action': outcome.action,
      'ak.resource': outcome.resourceType,
      'ak.channel': outcome.channel,
      'ak.delegated': outcome.delegated,
      'ak.decision': outcome.decision,
      'ak.reason_tag': outcome.reasonTag,
      'ak.dlp_applied': outcome.dlpApplied,
    };

    span.setAttributes({
      ...baseAttrs,
      'ak.dlp_calls': outcome.dlpCalls,
      'ak.dlp_entities': outcome.dlpEntitiesDetected,
      'ak.item_count': outcome.itemCount,
      'ak.byte_length': outcome.byteLength,
    });

    if (outcome.decision === 'error') {
      span.setStatus({ code: SpanStatusCode.ERROR, message: outcome.reasonTag });
    } else {
      span.setStatus({ code: SpanStatusCode.OK });
    }

    this.decisionCounter.add(1, baseAttrs);
    this.durationHistogram.record(outcome.durationMs, baseAttrs);

    if (outcome.dlpEntitiesDetected > 0) {
      this.dlpEntityCounter.add(outcome.dlpEntitiesDetected, {
        'ak.action': outcome.action,
        'ak.resource': outcome.resourceType,
        'ak.channel': outcome.channel,
      });
    }
  }

  recordShadowDiff(input: {
    readonly action: string;
    readonly channel: AccessChannel;
    readonly kind: 'decision_mismatch' | 'legacy_field_overexposure' | 'ak_field_overexposure' | 'projection_mismatch' | 'shadow_error';
    readonly count?: number;
  }): void {
    this.shadowDiffCounter.add(input.count ?? 1, {
      'ak.action': input.action,
      'ak.channel': input.channel,
      'ak.shadow.diff_kind': input.kind,
    });
  }
}

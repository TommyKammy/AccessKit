import {
  JsonProtector,
  PresidioDlpProvider,
  type ArrayItemFilter,
} from '@accesskit/protect';

export const ticketArrayFilters: Readonly<Record<string, ArrayItemFilter>> = {
  comments: (comment, directive) =>
    directive.allowInternalComments || comment.is_internal !== true,
};

export function createTicketProtector(opts?: {
  analyzerUrl?: string;
  anonymizerUrl?: string;
}): JsonProtector {
  const analyzerUrl = opts?.analyzerUrl ?? process.env.PRESIDIO_ANALYZER_URL;
  const anonymizerUrl = opts?.anonymizerUrl ?? process.env.PRESIDIO_ANONYMIZER_URL;
  if (!analyzerUrl || !anonymizerUrl) throw new Error('Configure both Presidio endpoints');
  return new JsonProtector(
    new PresidioDlpProvider({
      analyzerUrl,
      anonymizerUrl,
      language: 'en',
      scoreThreshold: 0.4,
    }),
  );
}

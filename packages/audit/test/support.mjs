// Sample audit events of the reference host's two kinds (I1-05 ticket update, I1-06 PAP publish and
// activate), as the host writes them to its outbox.
export const DIGEST_A = `sha256:${'a'.repeat(64)}`;
export const DIGEST_B = `sha256:${'b'.repeat(64)}`;

export const ticketEvent = () => ({
  eventId: '6f1c1f0e-8a52-4a8e-9c1c-0d1f3a2b4c5d',
  type: 'ticket.update',
  occurredAt: '2026-12-05T01:02:03.456Z',
  scope: { tenantId: 'tenant-a', resourceType: 'Ticket', resourceId: 't-1' },
  decision: { subjectId: 'u-agent', subjectKind: 'human', action: 'update', policyRef: { id: 'p-tickets', revision: 1, digest: DIGEST_A }, outcome: 'allow' },
  operation: { operationId: 'op-1', decisionId: 'd-1', status: 'committed', resourceVersion: '2', changedFields: ['title', 'status'] },
});

export const publishEvent = () => ({
  eventId: 'e-publish-1',
  type: 'policy.publish',
  occurredAt: '2026-12-05T01:02:04.000Z',
  scope: { tenantId: 'tenant-a', resourceType: 'Policy', resourceId: 'p-tickets' },
  decision: { subjectId: 'u-admin', subjectKind: 'human', action: 'publish', authority: 'host', permission: 'policy.publish', outcome: 'allow' },
  operation: { operationId: 'op-pub', decisionId: 'd-2', status: 'committed', resourceVersion: '2', policyRef: { id: 'p-tickets', revision: 2, digest: DIGEST_B } },
});

export const activateEvent = (previous = { id: 'p-tickets', revision: 1, digest: DIGEST_A }) => ({
  eventId: 'e-activate-1',
  type: 'policy.activate',
  occurredAt: '2026-12-05T01:02:05.000Z',
  scope: { tenantId: 'tenant-a', resourceType: 'Policy', resourceId: 'p-tickets' },
  decision: { subjectId: 'svc-deploy', subjectKind: 'service', action: 'activate', authority: 'host', permission: 'policy.activate', outcome: 'allow' },
  operation: {
    operationId: 'op-act', decisionId: 'd-3', status: 'committed', resourceVersion: '2',
    policyRef: { id: 'p-tickets', revision: 2, digest: DIGEST_B }, previous, policyEpoch: 3,
  },
});

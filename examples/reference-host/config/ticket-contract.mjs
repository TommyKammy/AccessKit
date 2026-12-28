// Build input only. The running host reads ticket-detail.generated.json.
import { Type } from '@sinclair/typebox';
import { akField, defineResourceContract } from '@accesskit-js/contract';

// TypeBox counts UTF-16 units for maxLength, JSON Schema counts code points.
// A pair is one character with or without the validator's Unicode flag.
const titlePattern = /^(?:[\uD800-\uDBFF][\uDC00-\uDFFF]|[^\uD800-\uDFFF\u0000-\u001F\u007F]){1,200}$/.source;

export const ticketContract = defineResourceContract({
  name: 'Ticket', version: 'detail/1', tenantColumn: 'tenant_id', versionColumn: 'version',
  fieldMappings: [
    { path: 'id', id: 'id', column: 'id' },
    { path: 'title', id: 'title', column: 'title' },
    { path: 'status', id: 'status', column: 'status' },
  ],
  readSchema: Type.Object({
    id: akField(Type.String(), { sensitivity: 'INTERNAL' }),
    title: akField(Type.String({ pattern: titlePattern }), {
      sensitivity: 'INTERNAL', writable: true, freeText: true,
    }),
    status: akField(Type.Union(['open', 'resolved', 'closed'].map(value => Type.Literal(value))), {
      sensitivity: 'INTERNAL', writable: true,
    }),
  }, { additionalProperties: false }),
});

// @accesskit/protector-json public entry (D1-01): allow-list projection of flat DTOs and the
// output schema it conforms to. Masking (D1-02), sealing and write DTOs (D1-03) come later.
export type { FieldSource, FlatDto, ProjectionErrorCode, ProjectionResult } from './project.js';
export { PROJECTION_ERROR_CODES, projectRead } from './project.js';
export type { OutputSchema } from './schema.js';
export { outputSchemaOf } from './schema.js';

import { Type, type Static, type TObject } from '@sinclair/typebox';
import {
  compileSchemaIndex,
  derivePatchSchema,
  stripAkMeta,
  type CompiledSchemaIndex,
} from './schema.js';
import type { AccessChannel } from './context.js';

export interface ChannelPolicyOverrides {
  readonly maxItemsPerCall: number;
  readonly forceStripRestricted: boolean;
  readonly forceDlpOnFreeText: boolean;
}

export interface ResourceContractDefinition<TRead extends TObject> {
  readonly name: string;
  readonly version: string;
  readonly tenantColumn: string;
  readonly versionColumn: string;
  readonly readSchema: TRead;
  readonly patchRequiredFields?: Record<string, ReturnType<typeof Type.Integer>>;
  readonly channelDefaults: Readonly<Record<AccessChannel, ChannelPolicyOverrides>>;
}

export interface CompiledResourceContract<TRead extends TObject>
  extends ResourceContractDefinition<TRead> {
  readonly index: CompiledSchemaIndex;
  readonly patchSchema: TObject;
  readonly listEnvelopeSchema: TObject;
  readonly publicPatchJsonSchema: Record<string, unknown>;
}

export function defineResourceContract<TRead extends TObject>(
  def: ResourceContractDefinition<TRead>,
): CompiledResourceContract<TRead> {
  const index = compileSchemaIndex(def.readSchema);
  const patchSchema = derivePatchSchema(def.readSchema, index.writableFields, def.patchRequiredFields);
  const listEnvelopeSchema = Type.Object(
    {
      items: Type.Array(def.readSchema),
      nextCursor: Type.Union([Type.String(), Type.Null()]),
    },
    { additionalProperties: false },
  );

  return Object.freeze({
    ...def,
    index,
    patchSchema,
    listEnvelopeSchema,
    publicPatchJsonSchema: stripAkMeta(patchSchema),
  });
}

export type ContractReadType<C> = C extends CompiledResourceContract<infer T> ? Static<T> : never;

import type { MongoAbility, AbilityBuilder } from '@casl/ability';
import type {
  AccessChannel,
  Actor,
  CompiledResourceContract,
} from '@accesskit/contract';
import type { TObject } from '@sinclair/typebox';

export type StandardAction = 'read' | 'update' | 'delete' | 'read_raw_pii' | 'read_internal_comments';

export type AccessKitAbility = MongoAbility<[StandardAction, any]>;

export interface EffectiveAuthority {
  readonly tenantId: string;
  readonly principalId: string;
  readonly principalKind: 'user' | 'service';
  readonly roles: readonly string[];
  readonly scopes: readonly string[];
  readonly attributes: Readonly<Record<string, string | number | boolean>>;
  readonly channel: AccessChannel;
  readonly delegated: boolean;
  readonly actorId?: string;
  readonly actorKind?: Actor['kind'];
}

export type PolicyRulesRegistrar = (
  authority: EffectiveAuthority,
  builder: Pick<AbilityBuilder<AccessKitAbility>, 'can' | 'cannot'>,
) => void;

export interface CompiledSqlWhere {
  readonly sql: string;
  readonly params: readonly unknown[];
  readonly nextParamIndex: number;
}

export interface ProtectionDirective {
  readonly allowedFields: ReadonlySet<string>;
  /** Explicit descendant denials override a grant on a container. */
  readonly deniedPaths?: ReadonlySet<string>;
  readonly stripRestricted: boolean;
  readonly allowRawPii: boolean;
  readonly runDlpOnFreeText: boolean;
  readonly allowInternalComments: boolean;
  readonly maxItemsPerCall: number;
}

export interface SqlCompileOptions {
  readonly tableAlias?: string;
  readonly startParamIndex?: number;
  /** @deprecated Unconditional grants are always rejected, including when set to false. */
  readonly requireConditionsOnCan?: boolean;
}

export type AnyContract = CompiledResourceContract<TObject>;

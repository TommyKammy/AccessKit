export type AccessChannel = 'http' | 'mcp' | 'batch' | 'export';

/** データの正当な権限主体（エンドユーザーまたはサービス主体） */
export interface Principal {
  readonly id: string;
  readonly kind: 'user' | 'service';
  readonly roles: readonly string[];
  readonly scopes: readonly string[];
  /** ABAC 条件で参照する安全な属性（部署ID・チームID等。値はプリミティブ限定） */
  readonly attributes: Readonly<Record<string, string | number | boolean>>;
}

/** 代理実行者（AIエージェント / MCPクライアント / ヘルプデスク等） */
export interface Actor {
  readonly id: string;
  readonly kind: 'ai_agent' | 'helpdesk' | 'service';
  /** Week 2 の「principal ∩ actor」積集合評価に使う許可ロール・スコープ上限 */
  readonly allowedRoles: readonly string[];
  readonly allowedScopes: readonly string[];
}

export interface SecurityContext {
  readonly tenantId: string;
  readonly principal: Principal;
  /** 代理実行時のみ存在。直接操作時は undefined */
  readonly actor?: Actor;
  readonly channel: AccessChannel;
  /** JWT の jti または要求単位の相関ID（監査証跡と OTel を結合） */
  readonly correlationId: string;
  /** 評価に使用したトークン発行時刻・失効時刻（エポック秒） */
  readonly issuedAt: number;
  readonly expiresAt: number;
  /** 適用対象のポリシー版（契約・ポリシー更新の追跡用） */
  readonly policyVersion: string;
}

/** ランタイム改ざんを防止する深い freeze ヘルパー */
export function freezeSecurityContext(ctx: SecurityContext): SecurityContext {
  Object.freeze(ctx.principal.roles);
  Object.freeze(ctx.principal.scopes);
  Object.freeze(ctx.principal.attributes);
  Object.freeze(ctx.principal);
  if (ctx.actor) {
    Object.freeze(ctx.actor.allowedRoles);
    Object.freeze(ctx.actor.allowedScopes);
    Object.freeze(ctx.actor);
  }
  return Object.freeze(ctx);
}

import type { AuthorizationDecision } from '@accesskit-js/core';
import { bindDecision } from './binding.js';
import type { ProtectionInternal } from './profile.js';
import type { FieldSource, ProjectionErrorCode } from './project.js';
import { dataArray, dataRecord } from './record.js';
import type { Leaf, Node, Structure } from './structure.js';
import type { Json } from './utf8.js';

type Strings = Readonly<Record<string, string>>;
type Render = (texts: Strings) => Json;
export interface StructuredDraft {
  readonly texts: Strings;
  readonly writable: ReadonlySet<string>;
  readonly redacted: boolean;
  readonly mandatory: boolean;
  readonly render: Render;
}

const MAX_NODES = 65536;
const MAX_TEXT = 1024 * 1024;

// Partial masks are deliberately conservative. Ambiguous values reveal no part of the input.
function mask(value: string, strategy: Leaf['mask']): string {
  const text = value.trim();
  if (strategy === 'mask_email' && text.length <= 254) {
    const parts = text.split('@');
    const local = parts[0]!;
    const domain = parts[1];
    if (parts.length === 2 && domain && local.length >= 2 && local.length <= 64 &&
        /^[a-z0-9][a-z0-9._+-]*[a-z0-9]$/i.test(local) && !local.includes('..') &&
        domain.includes('.') && domain.split('.').every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part)) &&
        /\.[a-z]{2,63}$/i.test(domain)) return local[0] + '***@' + domain;
  }
  if (strategy === 'mask_phone_last4' && text.length <= 40 && /^\+?[\d ()-]+$/.test(text)) {
    const digits = text.replace(/\D/g, '');
    if (digits.length > 4 && digits.length <= 15) return '***-****-' + digits.slice(-4);
  }
  return '***';
}

const invalid = (): never => { throw new TypeError('Invalid structured source'); };

/** Visit every input node, even when hidden. Only capture authorized output primitives.
 * Rendering after inspection never consults the source, its prototypes or the decision again. */
export function snapshot(
  internal: ProtectionInternal, structure: Structure, decision: AuthorizationDecision, source: FieldSource,
): StructuredDraft | ProjectionErrorCode | 'PROFILE_MISMATCH' | 'BLOCKED_FIELD' {
  try {
    const bound = bindDecision(internal.compiled, decision, 'read');
    if (typeof bound === 'string') return bound;
    const { evidence, desc, allowed } = bound;
    if (desc.resourceType !== internal.resourceType || desc.action !== internal.action) return 'PROFILE_MISMATCH';
    const src = dataRecord(source, 5);
    if (!src || !['type', 'id', 'tenantId', 'version', 'values'].every(k => src.has(k))) return 'INVALID_SOURCE';
    if (src.get('type') !== internal.resourceType || src.get('tenantId') !== evidence.tenantId ||
        src.get('id') !== evidence.resourceId || src.get('version') !== evidence.resourceVersion) return 'BINDING_MISMATCH';

    const visible = new Set<Node>();
    function select(node: Node): void {
      if (node.kind === 'object') {
        for (const child of node.children.values()) {
          select(child);
          if (visible.has(child)) visible.add(node);
        }
      } else if (node.kind === 'array') {
        select(node.item);
        if (visible.has(node.item)) visible.add(node);
      } else if (node.output && allowed.has(node.id)) visible.add(node);
    }
    select(structure.root);
    visible.add(structure.root);

    const texts: Record<string, string> = Object.create(null);
    const writable = new Set<string>();
    let remaining = MAX_NODES;
    let unitsLeft = MAX_TEXT;
    let blocked = false;
    let redacted = false;
    let mandatory = false;
    function visit(node: Node, value: unknown, path: string): Render | undefined {
      if (--remaining < 0) return invalid();
      if (node.kind === 'object') {
        const values = dataRecord(value, node.children.size);
        if (!values) return invalid();
        for (const key of values.keys()) if (!node.children.has(key)) return invalid();
        const children = new Map<string, Render>();
        for (const [key, child] of node.children) {
          if (!values.has(key)) {
            if (node.required.has(key)) return invalid();
            continue;
          }
          const render = visit(child, values.get(key), path ? path + '.' + key : key);
          if (render) children.set(key, render);
        }
        if (!visible.has(node)) return undefined;
        return checked => {
          const out: Record<string, Json> = Object.create(null);
          for (const [key, render] of children) out[key] = render(checked);
          return out;
        };
      }
      if (node.kind === 'array') {
        const items = dataArray(value, Math.min(node.max, remaining));
        if (!items || items.length < node.min) return invalid();
        const elements: Render[] = [];
        for (let i = 0; i < items.length; i++) {
          const render = visit(node.item, items[i], path + '[' + i + ']');
          if (render) elements.push(render);
        }
        if (!visible.has(node)) return undefined;
        if (elements.length !== items.length) return invalid();
        return checked => {
          const out = elements.map(render => render(checked));
          // JSON.stringify also looks for an inherited toJSON on arrays.
          Object.defineProperty(out, 'toJSON', { value: undefined });
          return out;
        };
      }
      if (typeof value === 'string' && (unitsLeft -= value.length) < 0) return invalid();
      if (!node.valid(value)) return invalid();
      const effect = internal.effects.get(node.id);
      if (allowed.has(node.id) && effect === 'block') blocked = true;
      if (!visible.has(node)) {
        redacted ||= node.mask === 'remove' || (allowed.has(node.id) && effect === 'remove');
        return undefined;
      }
      if (typeof value !== 'string') return () => value as boolean | number | null;
      if (effect === 'mask' || node.mask !== 'none') {
        const masked = effect === 'mask' ? internal.mask! : mask(value, node.mask);
        if (!node.valid(masked)) return invalid();
        redacted = true;
        return () => masked;
      }
      texts[path] = value;
      if (node.writable) writable.add(path);
      mandatory ||= node.freeText;
      return checked => {
        const result = checked[path];
        if (typeof result !== 'string' || !node.valid(result)) return invalid();
        return result;
      };
    }
    const render = visit(structure.root, src.get('values'), '');
    if (!render) return 'INVALID_SOURCE';
    if (blocked) return 'BLOCKED_FIELD';
    return { texts: Object.freeze(texts), redacted, mandatory, writable, render };
  } catch {
    return 'INVALID_SOURCE';
  }
}

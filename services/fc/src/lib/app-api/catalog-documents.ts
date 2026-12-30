import { createHash } from 'node:crypto';
import { isAlias, isMap, isScalar, isSeq, parseDocument as parseYaml } from 'yaml';
import { ApiError } from '../http-utils.js';
import { operationValidator } from './catalog-input.js';

type Fields = Record<string, any>;
const maxBytes = 1024 * 1024;
const maxDepth = 32;
const maxNodes = 50000;
const refKind = Symbol('component kind');

function invalid(reason: string): never {
  throw new ApiError(422, 'validation_failed', reason);
}

function object(input: unknown, kind?: string): Fields {
  if (!input || typeof input !== 'object' || Array.isArray(input)) invalid('Expected an OpenAPI object');
  if (input[refKind] && input[refKind] !== kind) invalid('Incorrect component reference type');
  return input;
}

function read(content: string): Fields {
  if (typeof content !== 'string' || Buffer.byteLength(content) > maxBytes) invalid('Expected up to 1 MiB of OpenAPI text');
  // One parser for both syntaxes. Check duplicate decoded keys with a Set to
  // avoid a quadratic pair scan, before conversion can overwrite a value.
  const doc = parseYaml(content, {
    schema: 'core', stringKeys: true, uniqueKeys: false, merge: false,
    resolveKnownTags: false, prettyErrors: false, logLevel: 'error',
  });
  if (doc.errors.length || doc.warnings.length || doc.directives.yaml.version !== '1.2') invalid('Invalid JSON or YAML');
  let nodes = 0;
  function check(node: unknown, depth: number) {
    if (++nodes > maxNodes || depth > maxDepth) invalid('Document exceeds node or depth limit');
    if (node == null) return;
    if (isAlias(node) || !(isMap(node) || isSeq(node) || isScalar(node)) || node.tag || node.anchor) {
      invalid('YAML tags, anchors and aliases are not supported');
    }
    if (isMap(node)) {
      const keys = new Set<string>();
      for (const { key, value } of node.items) {
        if (!isScalar(key) || key.tag || key.anchor || typeof key.value !== 'string' || key.value === '<<'
          || keys.has(key.value)) invalid('Expected unique string keys');
        keys.add(key.value);
        check(value, depth + 1);
      }
    } else if (isSeq(node)) {
      for (const item of node.items) check(item, depth + 1);
    } else if (typeof node.value === 'number' && !Number.isFinite(node.value)) invalid('Invalid number');
  }
  check(doc.contents, 0);
  return object(doc.toJS({ maxAliasCount: 0 }));
}

// Resolve only named component references. Even unused components must obey
// the same limits. Count expanded bytes as well as nodes for large scalars.
function expanded(root: Fields): Fields {
  let nodes = 0;
  let bytes = 0;
  const stack = new Set<object>();
  function expand(value: any, depth: number): any {
    if (++nodes > maxNodes || depth > maxDepth || bytes > 4 * maxBytes) invalid('Reference expansion limit exceeded');
    if (typeof value === 'string') bytes += Buffer.byteLength(value);
    if (!value || typeof value !== 'object') return value;
    if (stack.has(value)) invalid('Circular local reference');
    stack.add(value);
    let result: any;
    if (Array.isArray(value)) result = value.map(v => expand(v, depth + 1));
    else if (Object.hasOwn(value, '$ref')) {
      const match = typeof value.$ref === 'string'
        && /^#\/components\/(schemas|parameters|responses|headers|examples|requestBodies|pathItems)\/([A-Za-z0-9._-]+)$/.exec(value.$ref);
      if (!match || !Object.hasOwn(root.components?.[match[1]] ?? {}, match[2])) invalid('Expected an existing local component reference');
      if (Object.keys(value).some(k => !['$ref', 'summary', 'description'].includes(k))) invalid('Unsupported reference siblings');
      result = object(expand(root.components[match[1]][match[2]], depth + 1), match[1]);
      result[refKind] = match[1];
      for (const k of ['summary', 'description']) if (Object.hasOwn(value, k)) result[k] = expand(value[k], depth + 1);
    } else {
      result = Object.create(null);
      for (const [key, child] of Object.entries(value)) {
        bytes += Buffer.byteLength(key);
        result[key] = expand(child, depth + 1);
      }
    }
    stack.delete(value);
    return result;
  }
  return expand(root, 0);
}

const credential = /(?:^|[-_])(?:auth|authorization|signature|jwt|session(?:[-_]?id)?|proxy-authorization|cookie|set-cookie|password|passwd|secret|client[-_]?secret|(?:x[-_]?)?api[-_]?key|(?:access[-_]?|refresh[-_]?|id[-_]?)?token|private[-_]?key)$/i;
const unsafeText = /\b(?:basic|bearer)\s+\S+|-----BEGIN [\w ]*PRIVATE KEY-----|\b(?:sk-|ghp_|AKIA)[\w-]{12,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+|\b[a-z][a-z0-9+.-]{0,20}:\/\/|\blocalhost\b|\.(?:internal|local|svc)\b|\b(?:token|secret|password|api[-_]?key)\s*[:=]\s*\S+|\b(?:10|127|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d+\.\d+\b/i;

function publicString(value: unknown): string {
  if (typeof value !== 'string' || unsafeText.test(value) || value.includes('\0')) invalid('Expected public text without credentials or internal addresses');
  return value;
}

function literal(value: any): any {
  if (Array.isArray(value)) return value.map(literal);
  if (typeof value === 'string') return publicString(value);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(object(value)).map(([key, child]) => {
    if (credential.test(key) || /^(?:servers|x-.*)$/i.test(key)) invalid('Private metadata or credentials in example');
    return [publicString(key), literal(child)];
  }));
}

// Only traverse fields explicitly supported in the public contract. Map
// keys such as a schema property named "description" remain structural.
const fields: Record<string, Record<string, string>> = {
  parameters: { name: 'text', in: 'text', required: 'boolean', deprecated: 'boolean', style: 'text', explode: 'boolean',
    schema: 'schemas', content: 'map:media', example: 'literal', examples: 'map:examples' },
  headers: { schema: 'schemas', required: 'boolean', example: 'literal', examples: 'map:examples' },
  requestBodies: { required: 'boolean', content: 'map:media' },
  responses: { headers: 'map:headers', content: 'map:media' },
  media: { schema: 'schemas', example: 'literal', examples: 'map:examples' },
  examples: { summary: 'text', value: 'literal' },
  schemas: {
    type: 'literal', format: 'text', title: 'text', nullable: 'boolean', deprecated: 'boolean',
    required: 'literal', properties: 'map:schemas', items: 'schemas', additionalProperties: 'schemas',
    allOf: 'array:schemas', anyOf: 'array:schemas', oneOf: 'array:schemas', not: 'schemas',
    enum: 'literal', const: 'literal', default: 'literal', example: 'literal', examples: 'literal',
    minLength: 'count', maxLength: 'count', pattern: 'text', minimum: 'number', maximum: 'number',
    exclusiveMinimum: 'exclusive', exclusiveMaximum: 'exclusive', multipleOf: 'number',
    minItems: 'count', maxItems: 'count', uniqueItems: 'boolean', minProperties: 'count',
    maxProperties: 'count', readOnly: 'boolean', writeOnly: 'boolean',
  },
};
const schemaTypes = new Set(['array', 'boolean', 'integer', 'number', 'object', 'string']);
const literalKeys = ['example', 'examples', 'default', 'const', 'enum'];

function validateSchema(schema: Fields, is31: boolean) {
  if ('type' in schema) {
    const types = is31 && Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.length || new Set(types).size !== types.length ||
        types.some(t => !schemaTypes.has(t) && !(is31 && t === 'null'))) invalid('Invalid schema type');
  }
  if ('required' in schema) {
    const names = schema.required;
    if (!Array.isArray(names) || (!is31 && !names.length) || names.some(n => typeof n !== 'string')
      || new Set(names).size !== names.length) invalid('Invalid required property names');
  }
  for (const key of ['enum', 'allOf', 'anyOf', 'oneOf', 'examples']) {
    if (key in schema && (!Array.isArray(schema[key]) || !schema[key].length)) invalid('Expected non-empty schema list');
  }
  if ('multipleOf' in schema && schema.multipleOf <= 0) invalid('Expected positive multipleOf');
}

// A media/parameter example may sit beside the schema it instantiates.
function containsSensitiveSchema(value: any): boolean {
  if (!value || typeof value !== 'object') return false;
  return value.format === 'password' || value.writeOnly === true ||
    Object.entries(value).some(([key, child]) => credential.test(key) || containsSensitiveSchema(child));
}

type Projection = { structure: boolean; is31: boolean; sensitive?: boolean };
function project(value: any, kind: string, context: Projection): any {
  const { structure, is31 } = context;
  if (kind === 'literal') return literal(value);
  if (kind === 'text') return publicString(value);
  if (kind === 'exclusive') kind = is31 ? 'number' : 'boolean';
  if (kind === 'boolean' || kind === 'number') {
    if (typeof value !== kind) invalid('Invalid boolean or numeric constraint');
    return value;
  }
  if (kind === 'count') {
    if (!Number.isSafeInteger(value) || value < 0) invalid('Expected a non-negative integer');
    return value;
  }
  if (kind.startsWith('array:')) {
    if (!Array.isArray(value)) invalid('Expected array');
    return value.map(child => project(child, kind.slice(6), context));
  }
  if (kind.startsWith('map:')) {
    return Object.fromEntries(Object.entries(object(value)).filter(([key]) =>
      !key.startsWith('x-') || kind === 'map:schemas' || kind === 'map:headers'
    ).map(([key, child]) => {
      const childContext = kind === 'map:schemas' && credential.test(key)
        ? { ...context, sensitive: true } : context;
      if (kind === 'map:responses' && !/^(?:[1-5](?:\d{2}|XX)|default)$/.test(key)) invalid('Invalid response status');
      if (kind === 'map:headers' && credential.test(key)) invalid('Credential headers cannot be documented');
      return [publicString(key), project(child, kind.slice(4), childContext)];
    }));
  }
  if (kind === 'schemas' && is31 && typeof value === 'boolean') return value;
  const source = object(value, kind);
  for (const key of Object.keys(source)) {
    if (key.startsWith('x-') || key === 'description' || Object.hasOwn(fields[kind], key)) continue;
    if (kind === 'responses' && key === 'links') continue;
    invalid('Unsupported OpenAPI field in ' + kind);
  }
  if (kind === 'responses' && typeof source.description !== 'string') invalid('Response description required');
  if (kind === 'requestBodies' && !source.content) invalid('Request body content required');
  if (kind === 'parameters' && (!source.name || credential.test(source.name) || !['query', 'header', 'cookie'].includes(source.in))) {
    invalid('Expected a non-credential query, header or cookie parameter');
  }
  if (kind === 'parameters') {
    if (Object.hasOwn(source, 'schema') === Object.hasOwn(source, 'content')) {
      invalid('Parameter requires exactly one of schema or content');
    }
    if (source.in === 'cookie') context = { ...context, sensitive: true };
  }
  if (kind === 'schemas') validateSchema(source, is31);
  // Composition branches describe the same instance and may split a
  // sensitive annotation from a literal supplied by another branch.
  const composition = kind === 'schemas' && ['allOf', 'oneOf', 'anyOf'].some(k => k in source);
  if (source.format === 'password' || source.writeOnly === true || (composition && containsSensitiveSchema(source))) {
    context = { ...context, sensitive: true };
  }
  if (literalKeys.some(k => Object.hasOwn(source, k))
      && (context.sensitive || containsSensitiveSchema(kind === 'schemas' ? source : source.schema))) {
    invalid('Sensitive schema value');
  }
  const result: Fields = {};
  for (const [key, childKind] of Object.entries({ description: 'text', ...fields[kind] })) {
    if (!Object.hasOwn(source, key)) continue;
    if (structure && ['description', 'title', 'example', 'examples', 'summary'].includes(key)) continue;
    if (key === 'additionalProperties' && typeof source[key] === 'boolean') result[key] = source[key];
    else result[key] = project(source[key], childKind, context);
  }
  return result;
}

function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map(key => [key, v[key]])) : v)).digest('hex');
}

function operation(method: string, path: string, op: Fields, inherited: unknown, is31: boolean) {
  const operationId = op.operationId === undefined ? null : publicString(op.operationId);
  if (operationId !== null && !operationId.trim()) invalid('Empty operationId');
  if (op.tags !== undefined && !Array.isArray(op.tags)) invalid('Expected tags array');
  function contract(structure: boolean) {
    const context = { structure, is31 };
    const parameters = new Map<string, Fields>();
    for (const list of [inherited, op.parameters]) {
      if (list === undefined) continue;
      const seen = new Set<string>();
      for (const parameter of project(list, 'array:parameters', context)) {
        const key = parameter.in + ':' + parameter.name;
        if (seen.has(key)) invalid('Duplicate parameter');
        seen.add(key);
        parameters.set(key, parameter);
      }
    }
    const responses = project(op.responses, 'map:responses', context);
    if (!Object.keys(responses).length) invalid('At least one response required');
    const requestBody = op.requestBody === undefined ? null : project(op.requestBody, 'requestBodies', context);
    return { method, path, parameters: [...parameters.values()], requestBody, responses };
  }
  const visible = { ...contract(false), operationId, tags: (op.tags ?? []).map(publicString),
    summary: publicString(op.summary ?? ''), description: publicString(op.description ?? '') };
  return { ...visible, structureHash: hash(contract(true)), contentHash: hash(visible) };
}

export function parseDocument(content: string, mode: 'kong' | 'apig' = 'kong') {
  const validOperation = operationValidator(mode);
  try {
    const raw = read(content);
    const root = expanded(raw);
    if (typeof root.openapi !== 'string' || !/^3\.[01]\.\d+$/.test(root.openapi)
      || typeof object(root.info).title !== 'string' || typeof root.info.version !== 'string') {
      invalid('OpenAPI 3.0 or 3.1 with info.title and info.version required');
    }
    const operations: ReturnType<typeof operation>[] = [];
    const ids = new Set<string>();
    let outputBytes = 0;
    for (const [path, item] of Object.entries(object(root.paths))) {
      if (path.startsWith('x-')) continue;
      if (Buffer.byteLength(path) > 512) invalid('Catalog paths cannot exceed 512 bytes');
      if (!validOperation('GET', path)) invalid('Expected literal internal API path');
      const methods = object(item, 'pathItems');
      for (const [key, value] of Object.entries(methods)) {
        if (key.startsWith('x-') || ['summary', 'description', 'servers', 'parameters'].includes(key)) continue;
        const method = key.toUpperCase();
        if (key !== method.toLowerCase() || !validOperation(method, path)) invalid('Unsupported HTTP method');
        if (operations.length >= 200) invalid('Maximum 200 operations');
        const result = operation(method, path, object(value), methods.parameters, root.openapi.startsWith('3.1.'));
        if (result.operationId) {
          if (ids.has(result.operationId)) invalid('Duplicate operationId');
          ids.add(result.operationId);
        }
        outputBytes += Buffer.byteLength(JSON.stringify(result));
        if (outputBytes > 4 * maxBytes) invalid('Expanded operations exceed 4 MiB');
        operations.push(result);
      }
    }
    if (!operations.length) invalid('At least one operation required');
    return { digest: hash(raw), operations };
  } catch (error) {
    if (error instanceof ApiError) throw error;
    invalid('Invalid OpenAPI document');
  }
}

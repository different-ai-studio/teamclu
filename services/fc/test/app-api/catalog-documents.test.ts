import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiError } from '../../src/lib/http-utils.js';
import { parseDocument } from '../../src/lib/app-api/catalog-documents.js';

const path = '/internal/api/v1/orders';
const info = { title: 'Orders', version: '1' };
const responses = { 200: { description: 'OK' } };
function documentFor(item: unknown = { get: { responses } }, extra = {}) {
  return JSON.stringify({ openapi: '3.1.0', info, paths: { [path]: item }, ...extra });
}
function rejects(input: string) {
  assert.throws(() => parseDocument(input), (error: unknown) =>
    error instanceof ApiError && error.statusCode === 422 && !error.message.includes('private-value'));
}
const yaml = `openapi: 3.0.3
info: { title: Orders, version: "1" }
paths:
  /internal/api/v1/orders:
    get:
      responses:
        '200': { description: OK }
`;

test('JSON and safe YAML have equivalent projections without inventing operation IDs', () => {
  const result = parseDocument(yaml);
  assert.match(result.digest, /^[0-9a-f]{64}$/);
  assert.equal(result.operations.length, 1);
  assert.deepEqual(result.operations, parseDocument(documentFor()).operations);
  assert.equal(result.operations[0].method, 'GET');
  assert.equal(result.operations[0].path, path);
  assert.equal(result.operations[0].operationId, null);
});

test('rejects duplicate JSON/YAML keys, tags, aliases and multiple documents', () => {
  rejects(documentFor().replace('"get":', '"get":{},"g\\u0065t":'));
  rejects(yaml + '    get: {}\n');
  rejects(yaml + 'x: &x [1]\ny: *x');
  rejects(yaml + 'x: !secret private-value');
  rejects(yaml + '---\nx: 1');
  rejects(yaml + 'x: [private-value');
});

test('enforces exact Stage 1B routes, version, response and operation identity', () => {
  for (const invalid of ['/{id}', '/*', '/..', '/%2f', '/a?query', '//b', '/']) {
    rejects(documentFor().replace(path, path + invalid));
  }
  for (const method of ['trace', 'connect', 'GET']) rejects(documentFor({ [method]: { responses } }));
  rejects(documentFor({ get: { responses, operationId: 'read' }, post: { responses, operationId: 'read' } }));
  rejects(documentFor({ get: { responses: {} } }));
  rejects(documentFor({ get: { responses } }, { openapi: '3.2.0' }));
  rejects(documentFor({ get: { responses } }, { info: null }));
  assert.equal(parseDocument(documentFor({ get: { responses }, head: { responses } })).operations.length, 2);
});

test('resolves component schemas, inherits path parameters, strips private metadata and retains public examples', () => {
  const parameters = [{ in: 'query', name: 'limit', schema: { type: 'integer' } }];
  const operation = { operationId: 'addOrder', tags: ['orders'], summary: 'Add', description: 'Add order',
    servers: [{ url: 'http://private-value' }], 'x-source': 'private-value',
    requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' }, example: { id: 1 } } } },
    responses: { 200: { description: 'OK', 'x-debug': 'private-value', links: { secret: 'private-value' } } } };
  const schema = { type: 'object', properties: { id: { type: 'integer' } } };
  const result = parseDocument(documentFor({ parameters, post: operation }, {
    components: { schemas: { Order: { ...schema, 'x-draft': 'private-value' } } },
  }));
  assert.doesNotMatch(JSON.stringify(result), /private-value|\$ref/);
  const op = result.operations[0];
  assert.deepEqual(op.parameters, parameters);
  assert.deepEqual(op.requestBody, { content: { 'application/json': { schema, example: { id: 1 } } } });
  assert.deepEqual(op.responses, responses);
  assert.equal(op.operationId, 'addOrder');
  assert.deepEqual(op.tags, ['orders']);
});

test('rejects external, missing, circular and cross-kind refs, including in unused components', () => {
  for (const $ref of ['https://private-value', 'file:///etc/hosts', '#/components/schemas/Order', '#/missing']) {
    rejects(documentFor(undefined, { components: { schemas: { Order: { $ref } } } }));
  }
  for (const $ref of ['#/info', '#/x-draft', '#/components/schemas/Order']) {
    rejects(documentFor({ get: { responses: { 200: { $ref } } } }, {
      'x-draft': { description: 'private-value' }, components: { schemas: { Order: { description: 'private-value' } } },
    }));
  }
});

test('rejects likely credentials without reflecting their values', () => {
  for (const example of [{ password: 'private-value' }, { nested: [{ apiKey: 'private-value' }] },
    'Bearer private-value', 'Basic cHJpdmF0ZS12YWx1ZQ==', '-----BEGIN PRIVATE KEY-----']) {
    rejects(documentFor({ post: { responses, requestBody: { content: { 'application/json': { example } } } } }));
  }
});

test('limits bytes, operation count, depth and reference expansion', () => {
  rejects(documentFor(undefined, { 'x-large': '字'.repeat(350000) }));
  const paths = Object.fromEntries(Array.from({ length: 201 }, (_, n) => [path + n, { get: { responses } }]));
  rejects(documentFor(undefined, { paths }));
  rejects(documentFor(undefined, { 'x-deep': Array.from({ length: 35 }).reduce(v => [v], {}) }));
  const schemas: Record<string, unknown> = { T0: { type: 'number' } };
  for (let n = 1; n <= 17; n++) schemas['T' + n] = { allOf: Array(2).fill({ $ref: '#/components/schemas/T' + (n - 1) }) };
  rejects(documentFor(undefined, { components: { schemas } }));
});

test('hashes distinguish prose from shape, including properties named like prose fields', () => {
  const parse = (description: string, type: string) => parseDocument(documentFor({
    post: { responses, description, requestBody: { content: { 'application/json': {
      schema: { type: 'object', properties: { description: { type } } },
    } } } },
  })).operations[0];
  const a = parse('first', 'number');
  const b = parse('second', 'number');
  assert.equal(a.structureHash, b.structureHash);
  assert.notEqual(a.contentHash, b.contentHash);
  assert.notEqual(a.structureHash, parse('first', 'string').structureHash);
});

test('rejects credentials in named schema properties and public prose', () => {
  for (const schema of [
    { type: 'object', properties: { password: { type: 'string', example: 'private-value' } } },
    { type: 'object', properties: { api_key: { type: 'string', default: 'private-value' } } },
  ]) rejects(documentFor({ post: { responses, requestBody: { content: { 'application/json': { schema } } } } }));
  for (const description of ['token=private-value', 'Host is 10.1.2.3', 'http://private-value', 'postgres://private-value']) {
    rejects(documentFor({ get: { description, responses } }));
  }
});

test('same local component may be reused, without exposing extension metadata', () => {
  const response = { $ref: '#/components/responses/OK' };
  const doc = documentFor({ get: { responses: { '200': response, '201': response } } }, {
    components: { responses: { OK: { description: 'OK', 'x-debug': 'private-value' } } },
  });
  assert.deepEqual(parseDocument(doc).operations[0].responses, { 200: { description: 'OK' }, 201: { description: 'OK' } });
});

test('bounds expanded output including inherited parameters', () => {
  const item: Record<string, unknown> = {
    parameters: [{ in: 'query', name: 'verbose', description: 'a'.repeat(650000) }],
  };
  for (const method of ['get', 'put', 'patch', 'post', 'delete', 'head', 'options']) item[method] = { responses };
  rejects(documentFor(item));
});

function withSchema(schema: unknown, media = {}) {
  return documentFor({ post: { responses, requestBody: { content: { 'application/json': { schema, ...media } } } } });
}

test('sensitive schema contexts forbid literal values through composition, references and nested properties', () => {
  for (const child of [
    { allOf: [{ example: 'private-value' }] },
    { items: { anyOf: [{ const: 'private-value' }] } },
    { properties: { nested: { default: 'private-value' } } },
  ]) rejects(withSchema({ properties: { password: child } }));
  for (const value of [{ enum: ['private-value'] }, { const: 'private-value' }, { oneOf: [{ examples: ['private-value'] }] }]) {
    rejects(withSchema({ format: 'password', ...value }));
    rejects(withSchema({ writeOnly: true, ...value }));
  }
  const doc = JSON.parse(withSchema({ properties: { api_key: { $ref: '#/components/schemas/Key' } } }));
  doc.components = { schemas: { Key: { allOf: [{ example: 'private-value' }] } } };
  rejects(JSON.stringify(doc));
  rejects(withSchema({ format: 'password' }, { example: 'private-value' }));
  assert.equal(parseDocument(withSchema({ properties: { password: { type: 'string' } } })).operations.length, 1);
});

test('rejects unsupported schema keywords rather than discarding structural changes', () => {
  for (const value of [true, false]) rejects(withSchema({ type: 'object', unevaluatedProperties: value }));
  rejects(withSchema({ properties: { x: { if: { type: 'string' } } } }));
});

test('validates types, lists and numeric schema constraints using the OpenAPI dialect', () => {
  for (const schema of [
    { type: 'foo' }, { type: ['string', 'foo'] }, { type: [] }, { type: ['string', 'string'] },
    { minLength: true }, { maxItems: -1 }, { minProperties: 1.5 }, { multipleOf: 0 }, { minimum: true },
    { exclusiveMaximum: false }, { required: true }, { required: [1] }, { enum: 'text' }, { allOf: [] }, { readOnly: 1 },
  ]) rejects(withSchema(schema));
  for (const schema of [{ type: ['string', 'null'] }, { exclusiveMaximum: 2 }, true]) {
    assert.equal(parseDocument(withSchema(schema)).operations.length, 1);
    rejects(withSchema(schema).replace('3.1.0', '3.0.3'));
  }
  assert.equal(parseDocument(withSchema({ type: 'string', minLength: 0, nullable: true })
    .replace('3.1.0', '3.0.3')).operations.length, 1);
});

test('catalog path must fit the indexed key without narrowing Stage 1B', () => {
  const doc = (length: number) => documentFor().replace(path, path.padEnd(length, 'a'));
  assert.equal(parseDocument(doc(512)).operations[0].path.length, 512);
  rejects(doc(513));
});

test('composition cannot split the sensitive annotation and the value into separate branches', () => {
  rejects(withSchema({ allOf: [{ format: 'password' }, { example: 'private-value' }] }));
  rejects(withSchema({ allOf: [{ properties: { password: {} } }, { properties: {
    password: { example: 'private-value' },
  } }] }));
});

test('rejects unsupported serialization options rather than hashing a partial contract', () => {
  rejects(withSchema({ type: 'object' }, { encoding: { file: { contentType: 'application/pdf' } } }));
  rejects(documentFor({ get: { responses, parameters: [{ name: 'q', in: 'query', allowReserved: true }] } }));
});

test('credential headers and cookie values are not publishable, parameters require exactly one representation', () => {
  const schema = { type: 'string' };
  const query = { name: 'filter', in: 'query' };
  for (const parameter of [
    ...['X-Auth-Token','X-TeamClu-Origin-Authorization','X-TeamClu-Cron-Signature'].map(name =>
      ({ name, in: 'header', schema, example: 'fixture-value' })),
    { name: 'session', in: 'cookie', schema, example: 'fixture-value' },
    { name: 'custom', in: 'cookie', schema: { ...schema, default: 'fixture-value' } },
    query, { ...query, schema, content: { 'application/json': { schema } } },
  ]) rejects(documentFor({ get: { responses, parameters: [parameter] } }));
  parseDocument(documentFor({ get: { responses, parameters: [{ ...query, schema }] } }));
});

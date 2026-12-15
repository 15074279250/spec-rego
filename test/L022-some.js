// L022-some: `some x, y` declared locals and their scope (DESIGN.md "Leaves").
// Expected outcomes are OPA v1.23.0's.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rego } from '../src/index.js';

const bindings = (query, extra = {}) => JSON.parse(rego({ query, ...extra }))
  .map((row) => JSON.stringify(row.bindings ?? {}));

test('declared locals bind through later literals', () => {
  assert.deepEqual(bindings('some x; x = 1'), ['{"x":1}']);
  assert.deepEqual(bindings('some x, y, z; x = 1; y = 2; z = 3'), ['{"x":1,"y":2,"z":3}']);
  assert.deepEqual(bindings('some x; x == input.foos[x]', { input: '{"foos":[2,1,0]}' }), ['{"x":1}']);
  assert.deepEqual(bindings('some x; x == input.foos[x]', { input: '{"foos":["foo"]}' }), []);
  // A comparison used as a term keeps its false value; it is not undefined.
  assert.deepEqual(bindings('y := input.a[x] < 0', { input: '{"a":[1,2]}' }),
    ['{"x":0,"y":false}', '{"x":1,"y":false}']);
  assert.deepEqual(bindings('y := 0 > input.a[x]', { input: '{"a":[1,2]}' }),
    ['{"x":0,"y":false}', '{"x":1,"y":false}']);
  assert.deepEqual(bindings('y := input.a[x] + 1 == 5', { input: '{"a":[1,2]}' }),
    ['{"x":0,"y":false}', '{"x":1,"y":false}']);
});

test('some in with patterns, handed to L024', () => {
  assert.deepEqual(bindings('some {"a": x} in [{"a": 1}, {"b": 2}]'), ['{"x":1}']);
  assert.deepEqual(bindings('some "a", x in {"a": 1}'), ['{"x":1}']);
  assert.deepEqual(bindings('some k, v in {"a": 1}'), ['{"k":"a","v":1}']);
});

test('a declared name shadows the outer one', () => {
  assert.deepEqual(bindings('x := 1; [y | some x; x = 2; y = x] = z'), ['{"x":1,"z":[2]}']);
});

test('in rules, the head sees the declared local', () => {
  const modules = ['package test\n\np := x if {\n\tsome x\n\tx = 1\n}\n'];
  assert.deepEqual(bindings('data.test.p = x', { modules }), ['{"x":1}']);
});

test('declaration errors', () => {
  assert.throws(() => rego({ query: 'some x; true' }), /declared var x unused/);
  assert.throws(() => rego({ query: 'some x; some x; x = 1' }), /var x declared above/);
  assert.throws(() => rego({ query: 'some x, x; x = 1' }), /var x declared above/);
  assert.throws(() => rego({ query: 'some x; x := 1' }), /var x declared above/);
  assert.throws(() => rego({ query: 'x := 1; some x; x = 1' }), /var x assigned above/);
});

test('only variables may be declared', () => {
  for (const query of ['some 1', 'some "x"', 'some [x]', 'some f(x)', 'some a.b', 'some x,']) {
    assert.throws(() => rego({ query }), (err) => err.code === 'rego_parse_error', query);
  }
});

test('a declaration is no query expression, and root documents may be declared', () => {
  assert.equal(rego({ query: 'some x; x = 1' }),
    '[{"bindings":{"x":1},"expressions":[{"text":"x = 1","value":true}]}]');
  assert.deepEqual(bindings('some input; input = 1'), ['{"input":1}']);
  assert.deepEqual(bindings('some data; data = 1'), ['{"data":1}']);
  const modules = ['package test\n\np := 1 if {\n\tsome input\n\tinput = 2\n}\n'];
  assert.deepEqual(bindings('data.test.p', { modules }), ['{}']);
  assert.throws(() => rego({ query: 'some (x); x = 1' }), (err) => err.code === 'rego_parse_error');
  assert.throws(() => rego({ query: 'some x with input as {}; x = 1' }),
    (err) => err.code === 'rego_parse_error');
  assert.deepEqual(bindings('some x; x < input.a[x]', { input: '{"a":[2,1,0]}' }), ['{"x":0}']);
  assert.deepEqual(bindings('some x; input.a[x] < x', { input: '{"a":[2,1,0]}' }), ['{"x":2}']);
  // A declared root is the variable even unbound, heading a ref, or in a rule's head:
  // the document it shadows is not read, and no recursion is seen through it.
  assert.throws(() => rego({ query: 'some input; input.x = 1', input: '{"x":5}' }),
    /var input is unsafe/);
  assert.throws(() => rego({ query: 'some data; count(data) = x' }), /var data is unsafe/);
  assert.throws(() => rego({ query: 'some input; input := 1' }), /var input declared above/);
  assert.deepEqual(bindings('some input; input = {"x": 1}; input.x = y'),
    ['{"input":{"x":1},"y":1}']);
  assert.deepEqual(bindings('[y | some input; input = 2; y = input] = z'), ['{"z":[2]}']);
  const head = ['package test\n\np := data if {\n\tsome data\n\tdata = 7\n}\n'];
  assert.deepEqual(bindings('data.test.p = x', { modules: head }), ['{"x":7}']);
});

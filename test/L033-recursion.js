// L033-recursion: rules and functions that depend on themselves (DESIGN.md "Compile stages").
// Every expectation below was cross-checked directly against OPA v1.23.0.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkRecursion } from '../src/compiler/recursion.js';
import { rego } from '../src/index.js';

function expectErrors(modules, messages) {
  assert.throws(
    () => rego({ modules, query: 'x = 1' }),
    (err) => {
      assert.equal(err.name, 'RegoError');
      assert.deepEqual(err.errors.map((e) => [e.code, e.message]), messages);
      return true;
    },
  );
}

const recursive = (message) => ['rego_recursion_error', message];

test('direct, mutual and longer cycles report every rule in the cycle', () => {
  assert.equal(typeof checkRecursion, 'function');
  expectErrors(['package test\np if { p }'], [
    recursive('rule data.test.p is recursive: data.test.p -> data.test.p'),
  ]);
  expectErrors(['package test\np if { q }\nq if { p }'], [
    recursive('rule data.test.p is recursive: data.test.p -> data.test.q -> data.test.p'),
    recursive('rule data.test.q is recursive: data.test.q -> data.test.p -> data.test.q'),
  ]);
  expectErrors(['package test\np if { q }\nq if { r }\nr if { p }'], [
    recursive('rule data.test.p is recursive: data.test.p -> data.test.q -> data.test.r -> data.test.p'),
    recursive('rule data.test.q is recursive: data.test.q -> data.test.r -> data.test.p -> data.test.q'),
    recursive('rule data.test.r is recursive: data.test.r -> data.test.p -> data.test.q -> data.test.r'),
  ]);
  expectErrors(['package test\nf(x) := g(x)\ng(x) := f(x)'], [
    recursive('rule data.test.f is recursive: data.test.f -> data.test.g -> data.test.f'),
    recursive('rule data.test.g is recursive: data.test.g -> data.test.f -> data.test.g'),
  ]);
});

test('refs that may meet a rule depend on it; siblings and input do not', () => {
  expectErrors(['package test\np if { data.test }'], [
    recursive('rule data.test.p is recursive: data.test.p -> data.test.p'),
  ]);
  expectErrors(['package test\np.q := 1 if { data.test.p }'], [
    recursive('rule data.test.p.q is recursive: data.test.p.q -> data.test.p.q'),
  ]);
  expectErrors(['package test\np if { data.test[k] }'], [
    recursive('rule data.test.p is recursive: data.test.p -> data.test.p'),
  ]);
  const rows = JSON.parse(rego({
    modules: ['package test\np.q := 1 if { data.test.p.r }\np.r := 2\ns if { input.s }'],
    query: 'data.test.p.q',
  }));
  assert.equal(rows[0].expressions[0].value, 1);
});

test('head, key, else, comprehension and with refs all count', () => {
  expectErrors(['package test\np := p'], [
    recursive('rule data.test.p is recursive: data.test.p -> data.test.p'),
  ]);
  expectErrors(['package test\np contains p'], [
    recursive('rule data.test.p is recursive: data.test.p -> data.test.p'),
  ]);
  expectErrors(['package test\np := 1 if { false } else := p if { true }'], [
    recursive('rule data.test.p is recursive: data.test.p -> data.test.p'),
  ]);
  expectErrors(['package test\np := [x | x := p]'], [
    recursive('rule data.test.p is recursive: data.test.p -> data.test.p'),
  ]);
  expectErrors(['package test\np if { true with data.test.p as 1 }'], [
    recursive('rule data.test.p is recursive: data.test.p -> data.test.p'),
  ]);
});

test('a declared-but-unused variable is reported after recursion, together with it', () => {
  expectErrors(['package test\np if { some x; p }'], [
    recursive('rule data.test.p is recursive: data.test.p -> data.test.p'),
    ['rego_compile_error', 'declared var x unused'],
  ]);
});

test('a cycle through a bound variable term is only possible, with its cause', () => {
  expectErrors(['package test\np := data.test[k]'], [
    recursive('rule data.test.p may be recursive: data.test.p -> data.test.p (data.test[k] refers to data.test.p if k is "p")'),
  ]);
  expectErrors(['package test\np := data[k][j]'], [
    recursive('rule data.test.p may be recursive: data.test.p -> data.test.p (data[k][j] refers to data.test.p if k is "test" and j is "p")'),
  ]);
  expectErrors(['package test\np(k) := data.test[k]'], [
    recursive('rule data.test.p may be recursive: data.test.p -> data.test.p (data.test[k] refers to data.test.p if k is "p" (k is an argument of data.test.p))'),
  ]);
  // An unbound variable enumerates, and a variable narrowed to the rule selects it outright.
  expectErrors(['package test\np if { data.test[k] }'], [
    recursive('rule data.test.p is recursive: data.test.p -> data.test.p'),
  ]);
  expectErrors(['package test\np := data.test[k] if { k := "p" }'], [
    recursive('rule data.test.p is recursive: data.test.p -> data.test.p'),
  ]);
  const rows = JSON.parse(rego({
    modules: ['package test\np := data.test[k] if { k := "q" }\nq := 1'],
    query: 'data.test.p',
  }));
  assert.equal(rows[0].expressions[0].value, 1);
});

test('cause notes name the rule a value comes from, collections, and rewritten terms', () => {
  expectErrors(['package test\np := data.test[k] if { k := q }\nq := "p"'], [
    recursive('rule data.test.p may be recursive: data.test.p -> data.test.p (data.test[k] refers to data.test.p if k is "p" (k comes from rule data.test.q, whose value isn\'t known at compile time))'),
  ]);
  expectErrors(['package test\np := data.test[k] if { k = ["p", "q"][_] }'], [
    recursive('rule data.test.p may be recursive: data.test.p -> data.test.p (data.test[k] refers to data.test.p if k is "p" (k is one of ["p", "q"]))'),
  ]);
  // A variable the body binds only by equality still makes the head ref merely possible.
  expectErrors(['package test\np := data.test[k] if { k == "p" }'], [
    recursive('rule data.test.p may be recursive: data.test.p -> data.test.p (data.test[k] refers to data.test.p if k is "p")'),
  ]);
  expectErrors(['package test\np := data.test[count([1])]'], [
    recursive('rule data.test.p may be recursive: data.test.p -> data.test.p (data.test[__local0__] could refer to data.test.p)'),
  ]);
});

test('cause notes keep ref terms and name the computing builtin', () => {
  expectErrors(['package test\np := data.test[input.k]'], [
    recursive('rule data.test.p may be recursive: data.test.p -> data.test.p (data.test[input.k] refers to data.test.p if input.k is "p")'),
  ]);
  expectErrors(['package test\np := data.test[data.x.k]'], [
    recursive('rule data.test.p may be recursive: data.test.p -> data.test.p (data.test[data.x.k] refers to data.test.p if data.x.k is "p" (rule values aren\'t known at compile time))'),
  ]);
  expectErrors(['package test\np := data.test[concat("", ["p"])]'], [
    recursive('rule data.test.p may be recursive: data.test.p -> data.test.p (data.test[__local0__] refers to data.test.p if __local0__ is "p" (__local0__ is computed by concat))'),
  ]);
  expectErrors(['package test\np := data.test[k] if { k := count([1]) }'], [
    recursive('rule data.test.p may be recursive: data.test.p -> data.test.p (data.test[k] could refer to data.test.p)'),
  ]);
  expectErrors(['package test\np := data.test[k] if { k := f(1) }\nf(x) := "p"'], [
    recursive('rule data.test.p may be recursive: data.test.p -> data.test.p (data.test[k] refers to data.test.p if k is "p")'),
  ]);
});

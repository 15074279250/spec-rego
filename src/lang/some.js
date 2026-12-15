// L022-some: `some x, y`: declared locals and their scope (DESIGN.md "Leaves"). The
// declaration itself always holds and binds nothing; what it changes is the scope of the
// names it declares, which the locals stage (L012-assign) rewrites and checks: a declared
// name is a fresh local from the declaration on, shadowing any outer name, and declaring
// a name twice, assigning to it with `:=`, or never using it are OPA's compile errors.
//
// The parser reads the first one or two terms tighter than `in` and hands over to the
// `some in` entry (L024-some-in) when `in` follows, so its key and value may be patterns
// (`some {"foo": x} in xs`, `some "foo", x in obj`). Without `in`, every term after
// `some` must be a variable, as many as are comma-separated; anything else is a parse
// error. A root document named here (`some input`) is the variable it declares, as in
// the AST's `vars` of Var terms.

import { walk } from '../core/ast-walk.js';
import { afterStages, beforeStages } from '../core/compile.js';
import { evaluate, intercept } from '../core/eval.js';
import { compare } from '../core/value.js';
import { defineNode, defineSyntax, syntaxOf } from '../core/registry.js';
import { INFIX, ROOT_DOCUMENTS } from '../core/syntax.js';

// Operands bind tighter than `in`: the landed parseTerm(min) keeps operators of power >= min.
const POWER = INFIX.in.power + 1;

// The variable `term` declares, or null when it declares none: a Var, or a bare root
// document (`input`, `data`) read as the variable of that name.
function asVariable(term) {
  if (term.text.startsWith('(')) return null;
  if (term.kind === 'Var') return term;
  if (term.kind === 'Ref' && term.path.length === 0 && ROOT_DOCUMENTS.includes(term.head.name)) {
    return { kind: 'Var', name: term.head.name, text: term.text };
  }
  return null;
}

function parseSome(p, token) {
  const parenthesised = [];
  const read = () => {
    parenthesised.push(p.at('('));
    return p.parseTerm(POWER);
  };
  const terms = [read()];
  if (p.at('in')) return syntaxOf('literal', 'some in')(p, token, terms.map((t) => asVariable(t) ?? t));
  if (p.accept(',')) {
    terms.push(read());
    if (p.at('in')) return syntaxOf('literal', 'some in')(p, token, terms.map((t) => asVariable(t) ?? t));
    while (p.accept(',')) terms.push(read());
  }
  if (parenthesised.includes(true)) p.fail('expected variable after "some"');
  const vars = terms.map(asVariable);
  if (vars.includes(null)) p.fail('expected variable after "some"');
  if (p.at('with')) p.fail('unexpected with keyword');
  return { kind: 'Some', text: p.text(token), vars, negated: false, with: [] };
}

function evalSome(literal, env) {
  return [env];
}

defineSyntax('literal', 'some', parseSome);
defineNode('Some', evalSome);

// The core this leaf lands over answers Some literals itself; this stands in front of it.
intercept('literal', 'Some', (literal, env) => evalSome(literal, env));

// A declaration of a root document (`some input`, `some data`) shadows the document from
// there on: a bare mention after it is the local variable, in the query and in a rule
// alike, and a rule's head sees it too. The stages have judged the program by then, so
// this last rewrite only turns those bare refs into the variable they now name. A query's
// declaration is no expression of the result either (OPA reports none for it), so the
// query keeps only its other literals.
const bareRoot = (node, roots) => node?.kind === 'Ref' && node.path.length === 0
  && roots.has(node.head.name);

function readRoots(node, roots) {
  if (roots.size === 0 || node === null || typeof node !== 'object') return;
  for (const [field, value] of Object.entries(node)) {
    if (field === 'with') continue;
    const swap = (item) => (bareRoot(item, roots)
      ? { kind: 'Var', name: item.head.name, text: item.text } : item);
    node[field] = Array.isArray(value)
      ? value.map((item) => (Array.isArray(item) ? item.map(swap) : swap(item)))
      : swap(value);
  }
  walk([node], (inner) => {
    if (inner !== node) readRoots(inner, roots);
    return undefined;
  });
}

function scanBody(body, roots) {
  const declared = new Set(roots);
  for (const literal of body) {
    readRoots(literal, declared);
    if (literal.kind === 'Some') {
      for (const v of literal.vars) if (ROOT_DOCUMENTS.includes(v.name)) declared.add(v.name);
    }
  }
  return declared;
}

beforeStages((program) => {
  for (const module of program.modules) {
    for (const rule of module.rules) {
      for (let link = rule; link; link = link.else) {
        const declared = scanBody(link.body, new Set());
        for (const term of [link.key, link.value, ...(link.ref?.path ?? [])]) {
          if (term) readRoots(term, declared);
        }
      }
    }
  }
  scanBody(program.query, new Set());
});

afterStages((program) => {
  program.query = program.query.filter((literal) => literal.kind !== 'Some');
});

// A comparison against a ref that mentions the declared variable itself
// (`some foo; foo == input.foos[foo]`): OPA's safety makes foo safe through the ref, and
// evaluating the ref binds it, so the comparison holds for the index whose value it is.
// The evaluator core reads the bare variable first and finds it unbound, so this one
// shape -- a bare unbound variable on one side, a ref mentioning it on the other -- is
// answered here, the ref side evaluated first. Every other comparison is the core's:
// intercepting more (any compound term with an unbound variable) swallows the false
// value of a comparison used as a term (`y := input.a[x] < 0` binds y to false, it is
// not undefined) and reorders evaluation the core already gets right.
const COMPARISONS = {
  equal: (sign) => sign === 0,
  neq: (sign) => sign !== 0,
  lt: (sign) => sign < 0,
  lte: (sign) => sign <= 0,
  gt: (sign) => sign > 0,
  gte: (sign) => sign >= 0,
};

const COMPREHENSIONS = new Set(['ArrayCompr', 'ObjectCompr', 'SetCompr']);

// Whether `term` holds a ref whose path mentions variable `name` (outside a
// comprehension, whose variables are its own), so evaluating it can bind `name`.
function refBinds(term, name) {
  let found = false;
  walk([term], (node) => {
    if (COMPREHENSIONS.has(node.kind)) return false;
    if (node.kind === 'Ref') {
      walk(node.path, (seg) => {
        if (seg.kind === 'Var' && seg.name === name) found = true;
      });
    }
    return undefined;
  });
  return found;
}

// The [first, second, flip] evaluation order for a self-referential comparison, or null
// when `call` is not one: a comparison builtin with a bare unbound variable on one side
// and a ref mentioning that variable on the other.
function selfRef(call, env) {
  if (call.target?.kind !== 'builtin' || !Object.hasOwn(COMPARISONS, call.target.name)
    || call.args.length !== 2) return null;
  const [a, b] = call.args;
  if (a.kind === 'Var' && !env.isBound(a.name) && refBinds(b, a.name)) return [b, a, false];
  if (b.kind === 'Var' && !env.isBound(b.name) && refBinds(a, b.name)) return [a, b, true];
  return null;
}

function* evalComparison(call, env, order) {
  const [first, second, flip] = order;
  for (const [v1, e1] of evaluate(first, env)) {
    for (const [v2, e2] of evaluate(second, e1)) {
      const sign = flip ? compare(v1, v2) : compare(v2, v1);
      yield [COMPARISONS[call.target.name](sign), e2];
    }
  }
}

intercept('literal', 'Expr', (literal, env, next) => {
  const order = literal.term.kind === 'Call' ? selfRef(literal.term, env) : null;
  if (order === null) return next();
  return (function* holds() {
    for (const [value, e] of evalComparison(literal.term, env, order)) if (value) yield e;
  })();
});

// A comparison as a term (a query literal, an assignment's value) keeps its boolean,
// false included, under each env the ref side bound.
intercept('node', 'Call', (call, env, next) => {
  const order = selfRef(call, env);
  return order === null ? next() : evalComparison(call, env, order);
});

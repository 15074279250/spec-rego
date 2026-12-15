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
import { evaluate, intercept } from '../core/eval.js';
import { compare } from '../core/value.js';
import { defineNode, defineSyntax, syntaxOf } from '../core/registry.js';
import { INFIX, ROOT_DOCUMENTS } from '../core/syntax.js';

// Operands bind tighter than `in`: the landed parseTerm(min) keeps operators of power >= min.
const POWER = INFIX.in.power + 1;

// The variable `term` declares, or null when it declares none: a Var, or a bare root
// document (`input`, `data`) read as the variable of that name.
function asVariable(term) {
  if (term.kind === 'Var') return term;
  if (term.kind === 'Ref' && term.path.length === 0 && ROOT_DOCUMENTS.includes(term.head.name)) {
    return { kind: 'Var', name: term.head.name, text: term.text };
  }
  return null;
}

function parseSome(p, token) {
  const terms = [p.parseTerm(POWER)];
  if (p.at('in')) return syntaxOf('literal', 'some in')(p, token, terms.map((t) => asVariable(t) ?? t));
  if (p.accept(',')) {
    terms.push(p.parseTerm(POWER));
    if (p.at('in')) return syntaxOf('literal', 'some in')(p, token, terms.map((t) => asVariable(t) ?? t));
    while (p.accept(',')) terms.push(p.parseTerm(POWER));
  }
  const vars = terms.map(asVariable);
  if (vars.includes(null)) p.fail('expected variable after "some"');
  return { kind: 'Some', text: p.text(token), vars, negated: false, with: [] };
}

function evalSome(literal, env) {
  return [env];
}

defineSyntax('literal', 'some', parseSome);
defineNode('Some', evalSome);

// The core this leaf lands over answers Some literals itself; this stands in front of it.
intercept('literal', 'Some', (literal, env) => evalSome(literal, env));

// A comparison against a ref that mentions the declared variable itself
// (`some foo; foo == input.foos[foo]`): OPA's safety makes foo safe through the ref, and
// evaluating the ref binds it, so the comparison holds for the index whose value it is.
// The evaluator core reads the bare variable first and finds it unbound, so a comparison
// with an unbound variable inside one side is answered here, that side evaluated first.
const COMPARISONS = {
  equal: (sign) => sign === 0,
  neq: (sign) => sign !== 0,
  lt: (sign) => sign < 0,
  lte: (sign) => sign <= 0,
  gt: (sign) => sign > 0,
  gte: (sign) => sign >= 0,
};

function bindsThrough(term, env) {
  if (term.kind === 'Var') return false;
  let found = false;
  walk([term], (node) => {
    if (node.kind === 'Var' && !env.isBound(node.name)) found = true;
  });
  return found;
}

function* evalComparison(call, env) {
  const [a, b] = call.args;
  const [first, second, flip] = bindsThrough(b, env) && !bindsThrough(a, env) ? [b, a, true] : [a, b, false];
  for (const [v1, e1] of evaluate(first, env)) {
    for (const [v2, e2] of evaluate(second, e1)) {
      const sign = flip ? compare(v2, v1) : compare(v1, v2);
      if (COMPARISONS[call.target.name](sign)) yield e2;
    }
  }
}

intercept('literal', 'Expr', (literal, env, next) => {
  const { term } = literal;
  const comparison = term.kind === 'Call' && term.target?.kind === 'builtin'
    && Object.hasOwn(COMPARISONS, term.target.name) && term.args.length === 2;
  if (!comparison || (!bindsThrough(term.args[0], env) && !bindsThrough(term.args[1], env))) return next();
  return evalComparison(term, env);
});

// A query literal is read through its term, so the same comparison as a call.
intercept('node', 'Call', (call, env, next) => {
  const comparison = call.target?.kind === 'builtin' && Object.hasOwn(COMPARISONS, call.target.name)
    && call.args.length === 2;
  if (!comparison || (!bindsThrough(call.args[0], env) && !bindsThrough(call.args[1], env))) return next();
  return (function* compared() {
    for (const e of evalComparison(call, env)) yield [true, e];
  })();
});

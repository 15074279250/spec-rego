// The refs one rule definition reads, and how their variable terms are bound where they stand: the
// head's variables, the body expressions ahead of each ref, and the constant values an earlier
// binding narrows a variable to. OPA v1.23.0's checkRecursion judges a cycle through a bound
// variable term only possible, and one through an unbound term (a wildcard) outright.

import { children, walk } from '../../core/ast-walk.js';
import { refPathText } from '../../core/text.js';
import { equal } from '../../core/value.js';

// Whether two constant segments are the same segment: numbers by their text, as OPA's graph compares
// ref segments (`p[1.0]` does not read `p[1]`), other constants by value.
export function sameSegment(a, b) {
  if (a?.text !== undefined || b?.text !== undefined) return a?.text === b?.text;
  return equal(a, b);
}

function refSegment(seg) {
  if (seg.kind === 'Scalar') return { value: seg.value };
  if (seg.kind === 'Var') return { name: seg.name, term: seg };
  // A ref term (`data.test[input.k]`, an imported `input.k` rewritten to a ref) keeps its own
  // text in OPA's note; a call term becomes a `__localN__` computed by the builtin.
  if (seg.kind === 'Ref' && seg.path?.every((s) => s.kind === 'Scalar')) {
    let name = seg.head.name;
    for (const s of seg.path) name += refPathText([s.value]).slice('data'.length);
    return { name, term: seg, refHead: seg.head.name };
  }
  return { name: null, term: seg };
}


// The variables written in `roots`.
function varNames(roots) {
  const names = new Set();
  walk(roots.filter((r) => r !== null && r !== undefined), (node) => {
    if (node.kind === 'Var') names.add(node.name);
  });
  return names;
}

// Constant values a term can hold, or null: a scalar, a constant collection's members.
function constValues(term) {
  if (term === null || term === undefined) return null;
  if (term.kind === 'Scalar') return [term.value];
  if (term.kind === 'ArrayTerm' || term.kind === 'SetTerm') {
    const values = [];
    for (const item of term.items) {
      const v = constValues(item);
      if (v === null || v.length !== 1) return null;
      values.push(v[0]);
    }
    return values;
  }
  if (term.kind === 'Ref' && term.path?.length === 1 && term.path[0].kind === 'Var') {
    return constValues(term.head);
  }
  return null;
}

// The full data path a ref reads, as OPA writes it in the dynamic-cause note.
function dataPathText(term) {
  if (!term.path?.every((seg) => seg.kind === 'Scalar')) return term.text;
  let text = 'data';
  for (const seg of term.path) text += refPathText([seg.value]).slice('data'.length);
  return text;
}

// Where a variable bound to `term` gets its value, for the dynamic-cause note, or null.
function originOf(term) {
  if (term?.kind === 'Ref' && term.head?.name === 'input') return { kind: 'input', text: term.text };
  if (term?.kind === 'Ref' && term.head?.name === 'data') return { kind: 'rule', text: dataPathText(term) };
  if (term?.kind === 'Call' && term.target?.kind === 'builtin') return { kind: 'builtin', text: term.target.name };
  return null;
}

// Record what binding variable `v` to `term` narrows it to, and where its value comes from.
function bindVar(known, origins, v, term) {
  if (v?.kind !== 'Var' || known.has(v.name)) return;
  const values = term?.kind === 'Var' ? known.get(term.name) : constValues(term);
  if (values !== undefined && values !== null) {
    known.set(v.name, values);
    if (values.length > 1) origins.set(v.name, { kind: 'collection', values });
    return;
  }
  const origin = originOf(term);
  if (origin !== null) origins.set(v.name, origin);
}

// Record the binding one body expression makes, if it is a some-in over constants or an
// assign/eq of a variable.
function bindExpr(known, origins, expr) {
  if (expr.kind === 'SomeIn') {
    if (expr.value?.kind === 'Var' && !known.has(expr.value.name)) {
      const values = constValues(expr.domain);
      if (values !== null) {
        known.set(expr.value.name, values);
        origins.set(expr.value.name, { kind: 'collection', values });
      }
    }
    return;
  }
  const call = expr.kind === 'Expr' ? expr.term : null;
  if (call?.kind !== 'Call' || expr.negated || (expr.with?.length ?? 0) > 0) return;
  const fn = call.fn?.head?.name;
  if (fn !== 'assign' && fn !== 'eq') return;
  const [a, b] = call.args;
  bindVar(known, origins, a, b);
  bindVar(known, origins, b, a);
}

// Bindings the body makes ahead of each expression: variables narrowed to constant values, and
// where a variable's value comes from (for the dynamic-cause note).
function bodyBindings(body) {
  const known = new Map();
  const origins = new Map();
  const snapshots = [];
  for (const expr of body) {
    snapshots.push({ known: new Map(known), origins: new Map(origins) });
    bindExpr(known, origins, expr);
  }
  snapshots.push({ known, origins });
  return snapshots;
}

// The data refs one rule definition reads, body expressions first then the head, each with the
// variables that may hold a value when it is evaluated: the head's, and those of the body
// expressions ahead of it (the whole body, for a head ref). A ref in the head's own ref path, or
// inside a call in the head, is rewritten by OPA into the body, where its variables are still
// unbound, so it counts as static.
export function readRefs(rule) {
  const refs = [];
  const headParts = [rule.args ?? [], rule.key, rule.value].filter((part) => part !== null && part !== undefined);
  const headVars = varNames([rule.ref.path, ...headParts]);
  const argVars = varNames([rule.args ?? []]);
  const keyVars = varNames([rule.ref.path]);
  const body = rule.body ?? [];
  const snapshots = bodyBindings(body);
  const collect = (roots, bound, snap, inHeadPath = false) => {
    const visit = (node, inCall) => {
      if (node.kind === 'Ref' && node.head?.name === 'data') {
        const origins = new Map(snap.origins);
        for (const name of argVars) if (!origins.has(name)) origins.set(name, { kind: 'arg' });
        for (const name of keyVars) if (!origins.has(name)) origins.set(name, { kind: 'key' });
        refs.push({
          localOffset: argVars.size + [...varNames(body)].filter((n) => !n.startsWith('__local')).length,
          segs: node.path.map(refSegment),
          bound: inCall ? new Set([...bound].filter((n) => !headVars.has(n) || argVars.has(n) || keyVars.has(n))) : bound,
          known: snap.known,
          origins,
          inHeadPath,
        });
      }
      return true;
    };
    const walkCall = (node, inCall) => {
      if (Array.isArray(node)) { for (const n of node) walkCall(n, inCall); return; }
      if (node === null || node === undefined || typeof node.kind !== 'string') return;
      visit(node, inCall);
      for (const child of children(node)) walkCall(child, node.kind.endsWith('Compr') ? false : inCall || (node.kind === 'Call' && !['assign', 'eq'].includes(node.fn?.head?.name)));
    };
    walkCall(roots, false);
  };
  const seen = new Set(headVars);
  const bodyVars = varNames(body);
  body.forEach((expr, i) => {
    // A head term the safety stage hoisted into the body (`__local_rN__ = <term>`) is judged with
    // the whole body binding its variables, as OPA judges the head.
    const hoisted = expr.kind === 'Expr' && expr.term?.kind === 'Call'
      && expr.term.args?.some((a) => a?.kind === 'Var' && /^__local_r\d+__$/.test(a.name));
    if (hoisted) collect([expr], new Set([...seen, ...bodyVars]), snapshots[body.length]);
    else collect([expr], new Set(seen), snapshots[i]);
    for (const name of varNames([expr])) seen.add(name);
  });
  collect([rule.ref.path], new Set(), snapshots[body.length], true);
  collect(headParts, seen, snapshots[body.length]);
  return refs;
}


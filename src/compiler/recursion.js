// L033-recursion: Recursion: rules and functions that depend on themselves, rego_recursion_error. Its row is in
// DESIGN.md "Leaves". The `recursion` stage, as OPA v1.23.0's checkRecursion reports it: a graph whose nodes are
// the rules (one node for every definition of the same ref, an else chain with its rule), an edge from a rule to
// every rule a ref in its head, key, value or body may read -- a ref reads a rule when their paths may meet: the
// rule's path a prefix of the ref's, the ref's a prefix of the rule's (a package or a partial document read as an
// object), or a variable segment meeting either. Every rule that reaches itself is reported once, with a cycle
// from itself back to itself, in the order the modules' files and their rules stand.

import { children, walk } from '../core/ast-walk.js';
import { onStageError } from '../core/compile.js';
import { CODES, compileErrors } from '../core/errors.js';
import { headLocals } from '../core/head-locals.js';
import { defineStage } from '../core/registry.js';
import { refPathText, textOf } from '../core/text.js';
import { equal } from '../core/value.js';

const fileName = (i) => `module-${i}.rego`;

// The indexes of `modules` in the order OPA reads their files.
function fileOrder(modules) {
  const byName = (a, b) => (fileName(a) < fileName(b) ? -1 : fileName(a) > fileName(b) ? 1 : a - b);
  return modules.map((_, i) => i).sort(byName);
}

const segValue = (seg) => (seg.kind === 'Scalar' ? seg.value : undefined);
const packagePath = (module) => module.package.path.map(segValue);

// A path segment: {value} for a constant, {name} for a variable or a term that may hold anything.
function headSegment(seg, locals) {
  if (seg.kind === 'Scalar') return { value: seg.value };
  if (seg.kind === 'Var') return { name: seg.name };
  return { name: locals.get(seg) };
}

function refSegment(seg) {
  return seg.kind === 'Scalar' ? { value: seg.value } : { name: seg.kind === 'Var' ? seg.name : (seg.text ?? null), term: seg };
}

// The text of a rule's path, its variables by name: data.test.p[x], data.test.p[1].
function pathText(path) {
  let text = 'data';
  for (const seg of path) {
    text += 'value' in seg ? refPathText([seg.value]).slice('data'.length) : `[${seg.name}]`;
  }
  return text;
}

const segmentKey = (seg) => ('value' in seg ? `=${JSON.stringify(seg.value?.text ?? seg.value)}` : `?${seg.name}`);

// Whether two constant segments are the same segment: numbers by their text, as OPA's graph compares
// ref segments (`p[1.0]` does not read `p[1]`), other constants by value.
function sameSegment(a, b) {
  if (a?.text !== undefined || b?.text !== undefined) return a?.text === b?.text;
  return equal(a, b);
}

// Whether the paths `a` and `b` may meet: every pair of segments they share is compatible.
function mayMeet(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i += 1) {
    if ('value' in a[i] && 'value' in b[i] && !sameSegment(a[i].value, b[i].value)) return false;
  }
  return true;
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
  return null;
}

// Bindings the body makes ahead of each expression: variables narrowed to constant values, and
// where a variable's value comes from (for the dynamic-cause note).
function bodyBindings(body) {
  const known = new Map();
  const origins = new Map();
  const snapshots = [];
  for (const expr of body) {
    snapshots.push({ known: new Map(known), origins: new Map(origins) });
    if (expr.kind === 'SomeIn' && expr.value?.kind === 'Var' && !known.has(expr.value.name)) {
      const values = constValues(expr.domain);
      if (values !== null) {
        known.set(expr.value.name, values);
        origins.set(expr.value.name, { kind: 'collection', values });
      }
      continue;
    }
    const call = expr.kind === 'Expr' ? expr.term : null;
    if (call?.kind !== 'Call' || expr.negated || (expr.with?.length ?? 0) > 0) continue;
    const fn = call.fn?.head?.name;
    if (fn !== 'assign' && fn !== 'eq') continue;
    const [a, b] = call.args;
    for (const [v, term] of [[a, b], [b, a]]) {
      if (v?.kind !== 'Var' || known.has(v.name)) continue;
      const values = term?.kind === 'Var' ? known.get(term.name) : constValues(term);
      if (values !== undefined && values !== null) {
        known.set(v.name, values);
        if (values.length > 1) origins.set(v.name, { kind: 'collection', values });
      } else if (term?.kind === 'Ref' && term.head?.name === 'input') {
        origins.set(v.name, { kind: 'input', text: term.text });
      } else if (term?.kind === 'Ref' && term.head?.name === 'data') {
        origins.set(v.name, { kind: 'rule', text: term.text });
      } else if (term?.kind === 'Call') {
        origins.set(v.name, { kind: 'builtin', text: term.fn?.head?.name });
      }
    }
  }
  snapshots.push({ known, origins });
  return snapshots;
}

// The data refs one rule definition reads, body expressions first then the head, each with the
// variables that may hold a value when it is evaluated: the head's, and those of the body
// expressions ahead of it (the whole body, for a head ref). A ref in the head's own ref path, or
// inside a call in the head, is rewritten by OPA into the body, where its variables are still
// unbound, so it counts as static.
function readRefs(rule) {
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
  body.forEach((expr, i) => {
    collect([expr], new Set(seen), snapshots[i]);
    for (const name of varNames([expr])) seen.add(name);
  });
  collect([rule.ref.path], new Set(), snapshots[body.length], true);
  collect(headParts, seen, snapshots[body.length]);
  return refs;
}

// Whether `ref` selects the rule at `path` whatever its variable terms hold, and the positions
// that must match for it to select it: a variable not bound at the ref, occurring once, enumerates
// like a wildcard; any other non-constant term makes the edge dynamic. Variable terms in the
// rule's own path match anything.
function selectInfo(ref, path) {
  const positions = [];
  const n = Math.min(ref.segs.length, path.length);
  for (let i = 0; i < n; i += 1) {
    if (!('value' in path[i])) continue;
    const seg = ref.segs[i];
    if ('value' in seg) {
      if (!sameSegment(seg.value, path[i].value)) return null;
      continue;
    }
    if (seg.term?.kind === 'Var' && !ref.bound.has(seg.name)
      && ref.segs.filter((s) => s.name === seg.name).length === 1) continue;
    const known = seg.term?.kind === 'Var' ? ref.known?.get(seg.name) : undefined;
    if (known !== undefined) {
      if (!known.some((v) => sameSegment(v, path[i].value))) return null;
      if (known.length === 1) continue;
    }
    positions.push(i);
  }
  return positions;
}

// A path from `start` back to `start` following edges, or null. With `staticOnly`, dynamic edges
// are not followed. Edges stand in the order their refs were read.
function findCycle(start, staticOnly = false) {
  const visited = new Set([start]);
  const path = [start];
  const visit = (node) => {
    for (const edge of node.edges) {
      if (staticOnly && edge.dynamic) continue;
      const next = edge.to;
      if (next === start) return true;
      if (visited.has(next)) continue;
      visited.add(next);
      path.push(next);
      if (visit(next)) return true;
      path.pop();
    }
    return false;
  };
  return visit(start) ? path : null;
}

// The text of a ref cut to `length` segments, as OPA's dynamic-cause note writes it.
function refText(segs, length) {
  let text = 'data';
  for (const seg of segs.slice(0, length)) {
    text += 'value' in seg ? refPathText([seg.value]).slice('data'.length) : `[${seg.name ?? '_'}]`;
  }
  return text;
}

// The "(... refers to ... if k is "p")" note for the first dynamic edge on `cycle`, or the
// "could refer to" form when the conditions are too many or cannot all hold.
function dynamicCause(cycle, start) {
  const ring = [...cycle, start];
  for (let i = 1; i < ring.length; i += 1) {
    const edge = ring[i - 1].edges.find((e) => e.to === ring[i] && e.dynamic);
    if (edge === undefined) continue;
    const target = ring[i];
    const ref = refText(edge.ref.segs, Math.min(edge.ref.segs.length, target.path.length));
    const owner = i > 1 ? ` in ${ring[i - 1].name}` : '';
    const conds = [];
    let ok = true;
    for (const pos of edge.positions) {
      const seg = edge.ref.segs[pos];
      const term = seg.name ?? '_';
      const value = target.path[pos].value;
      const prior = conds.find((c) => c.term === term);
      if (prior === undefined) conds.push({ term, value });
      else if (!sameSegment(prior.value, value)) ok = false;
    }
    if (!ok || conds.length === 0 || conds.length > 2) {
      return ` (${ref}${owner} could refer to ${target.name})`;
    }
    const spelled = conds.map((c) => {
      const origin = edge.ref.origins?.get(c.term);
      let note = '';
      if (origin?.kind === 'collection') {
        note = origin.values.length > 5
          ? ` (${c.term} is one of ${origin.values.length} values)`
          : ` (${c.term} is one of [${origin.values.map((v) => textOf(v)).join(', ')}])`;
      } else if (origin?.kind === 'input') note = ` (${c.term} comes from ${origin.text})`;
      else if (origin?.kind === 'rule') note = ` (${c.term} comes from rule ${origin.text}, whose value isn't known at compile time)`;
      else if (origin?.kind === 'builtin') note = ` (${c.term} is computed by ${origin.text})`;
      else if (origin?.kind === 'arg') note = ` (${c.term} is an argument of ${ring[i - 1].name})`;
      else if (origin?.kind === 'key') note = ` (${c.term} is a key of ${ring[i - 1].name})`;
      return `${c.term} is ${textOf(c.value)}${note}`;
    }).join(' and ');
    return ` (${ref}${owner} refers to ${target.name} if ${spelled})`;
  }
  return '';
}

/** checkRecursion(program): the `recursion` stage: every cycle of the rule graph reported. */
export function checkRecursion(program) {
  const errors = recursionErrors(program);
  if (errors.length > 0) throw compileErrors(errors);
}

function recursionErrors(program) {
  const { modules } = program;
  const { names: locals } = headLocals(modules);
  const nodes = [];
  for (const i of fileOrder(modules)) {
    const module = modules[i];
    const rules = [...module.rules].sort((a, b) => a.line - b.line);
    for (const rule of rules) {
      for (let r = rule; r !== null && r !== undefined; r = r.else) {
        const path = [...packagePath(module), r.ref.head.name].map((value) => ({ value }));
        for (const seg of r.ref.path) path.push(headSegment(seg, locals));
        nodes.push({ path, name: pathText(path), refs: readRefs(r), edges: [], main: r === rule, ruleRef: rule });
      }
    }
  }
  // A ref selecting a rule depends on the rule and every else branch of it.
  for (const node of nodes) {
    const byTarget = new Map();
    for (const ref of node.refs) {
      for (const target of nodes) {
        const positions = selectInfo(ref, target.path);
        if (positions === null) continue;
        const dynamic = positions.length > 0;
        const prior = byTarget.get(target);
        if (prior === undefined) {
          const edge = { to: target, dynamic, ref, positions };
          byTarget.set(target, edge);
          node.edges.push(edge);
        } else if (prior.dynamic && !dynamic) {
          prior.dynamic = false;
          prior.ref = ref;
          prior.positions = positions;
        }
      }
    }
  }
  const errors = [];
  for (const node of nodes) {
    let cycle = findCycle(node);
    if (cycle === null) continue;
    const ring = [...cycle, node];
    const hasDynamic = ring.some((n, i) => i > 0
      && ring[i - 1].edges.some((e) => e.to === n && e.dynamic)
      && !ring[i - 1].edges.some((e) => e.to === n && !e.dynamic));
    let message;
    if (hasDynamic) {
      const staticCycle = findCycle(node, true);
      if (staticCycle !== null) cycle = staticCycle;
    }
    const shown = [...cycle, node].map((n) => n.name).join(' -> ');
    if (hasDynamic && findCycle(node, true) === null) {
      message = `rule ${node.name} may be recursive: ${shown}${dynamicCause(cycle, node)}`;
    } else {
      message = `rule ${node.name} is recursive: ${shown}`;
    }
    errors.push({ code: CODES.recursion, message });
  }
  return errors;
}

defineStage('recursion', checkRecursion);

// The seed's `modules` stage carries a reduced recursion check (the first short cycle only) for the heads before
// this leaf lands. With this stage registered it stands aside, so the stages OPA runs before recursion report
// first and this stage reports every recursive rule.
// The names a body declares with `some` or `every`, as written.
function declaredNames(roots) {
  const names = new Set();
  walk(roots, (node) => {
    if (node.kind === 'Some') for (const v of node.vars) names.add(v.name);
    if (node.kind === 'Every') {
      for (const t of [node.key, node.value]) if (t?.kind === 'Var') names.add(t.name);
    }
  });
  return names;
}

// Whether a call of the function `name` stands in `roots`.
function callsFunction(roots, name) {
  let found = false;
  walk(roots, (node) => {
    if (node.kind === 'Call' && node.fn?.text === name) found = true;
    return !found;
  });
  return found;
}

onStageError((stage, error, program) => {
  if (stage === 'modules' && error?.code === CODES.recursion) return true;
  // OPA compiles the modules, recursion included, before it judges the query: an undefined function the
  // query alone calls does not preempt a recursive rule.
  const undef = /^undefined function (.+)$/.exec(error?.message ?? '');
  if ((stage === 'functions' || stage === 'modules') && undef !== null && callsFunction(program.query, undef[1])
    && !callsFunction(program.modules, undef[1])) {
    const errors = recursionErrors(program);
    if (errors.length > 0) throw compileErrors(errors);
  }
  // OPA reports a declared-but-unused variable only after recursion, and together with it: when the
  // declarations stage fails with nothing else, recursion's errors go first, both in one report.
  const unusedOnly = error?.errors?.every((e) => /^declared var .+ unused$/.test(e.message));
  if ((stage === 'declarations' || stage === 'locals') && unusedOnly) {
    const errors = recursionErrors(program);
    if (errors.length > 0) {
      // An unused declaration of the query alone is not reported with the modules' recursion: it stands
      // aside and this stage reports the recursion alone. A module's is reported together with it.
      const inModules = declaredNames(program.modules);
      const named = error.errors.map((e) => /^declared var (.+) unused$/.exec(e.message)[1]);
      if (!named.some((name) => inModules.has(name))) return true;
      throw compileErrors([...errors, ...error.errors]);
    }
  }
  return false;
});

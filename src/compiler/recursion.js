// L033-recursion: Recursion: rules and functions that depend on themselves, rego_recursion_error. Its row is in
// DESIGN.md "Leaves". The `recursion` stage, as OPA v1.23.0's checkRecursion reports it: a graph whose nodes are
// the rules (one node for every definition of the same ref, an else chain with its rule), an edge from a rule to
// every rule a ref in its head, key, value or body may read -- a ref reads a rule when their paths may meet: the
// rule's path a prefix of the ref's, the ref's a prefix of the rule's (a package or a partial document read as an
// object), or a variable segment meeting either. Every rule that reaches itself is reported once, with a cycle
// from itself back to itself, in the order the modules' files and their rules stand.

import { walk } from '../core/ast-walk.js';
import { onStageError } from '../core/compile.js';
import { CODES, compileErrors } from '../core/errors.js';
import { headLocals } from '../core/head-locals.js';
import { defineStage } from '../core/registry.js';
import { refPathText } from '../core/text.js';
import { dynamicCause } from './recursion/cause.js';
import { readRefs, sameSegment } from './recursion/refs.js';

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

// The text of a rule's path, its variables by name: data.test.p[x], data.test.p[1].
function pathText(path) {
  let text = 'data';
  for (const seg of path) {
    text += 'value' in seg ? refPathText([seg.value]).slice('data'.length) : `[${seg.name}]`;
  }
  return text;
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

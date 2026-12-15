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
  return seg.kind === 'Scalar' ? { value: seg.value } : { name: seg.kind === 'Var' ? seg.name : null };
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

// The data refs a rule (and its else chain) reads, in the order they stand: head segments, key, value, body.
function readRefs(rule) {
  const refs = [];
  for (let r = rule; r !== null && r !== undefined; r = r.else) {
    const parts = [r.ref.path, r.key, r.value, r.body].filter((part) => part !== null && part !== undefined);
    walk(parts, (node) => {
      if (node.kind === 'Ref' && node.head?.name === 'data') refs.push(node.path.map(refSegment));
    });
  }
  return refs;
}

// A path from `start` back to `start` following edges, or null: depth-first, edges in the order they were read.
function findCycle(start) {
  const visited = new Set([start]);
  const path = [start];
  const visit = (node) => {
    for (const next of node.edges) {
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
  const byKey = new Map();
  const nodeOf = (path) => {
    const key = path.map(segmentKey).join('/');
    if (!byKey.has(key)) {
      const node = { path, name: pathText(path), refs: [], edges: [] };
      byKey.set(key, node);
      nodes.push(node);
    }
    return byKey.get(key);
  };
  for (const i of fileOrder(modules)) {
    const module = modules[i];
    const rules = [...module.rules].sort((a, b) => a.line - b.line);
    for (const rule of rules) {
      const path = [...packagePath(module), rule.ref.head.name].map((value) => ({ value }));
      for (const seg of rule.ref.path) path.push(headSegment(seg, locals));
      nodeOf(path).refs.push(...readRefs(rule));
    }
  }
  for (const node of nodes) {
    for (const ref of node.refs) {
      for (const target of nodes) {
        if (mayMeet(ref, target.path) && !node.edges.includes(target)) node.edges.push(target);
      }
    }
  }
  const errors = [];
  for (const node of nodes) {
    const cycle = findCycle(node);
    if (cycle !== null) {
      const shown = [...cycle, node].map((n) => n.name).join(' -> ');
      errors.push({ code: CODES.recursion, message: `rule ${node.name} is recursive: ${shown}` });
    }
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

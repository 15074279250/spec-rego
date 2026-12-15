// The compile pipeline (DESIGN.md "Compile stages"): a program, {modules, query, tree}, goes through each stage of
// STAGES in order. A stage is the registry's `stage` entry of that name; a stage no landed leaf has registered is
// skipped, so the seed compiles with the stages its landed leaves bring and no other. A stage reads the program and
// may rewrite it in place (the rule tree, resolved names, reordered bodies); a stage that finds errors throws one
// RegoError holding all it found, in OPA's order, and the stages after it never run, as OPA's compiler stops at the
// first stage that fails.

import { ruleOf, STAGES, stageOf } from './registry.js';

export { STAGES };

const reviews = [];

/**
 * Registers `review(name, error, program)`, asked when the stage `name` fails with `error`, before the error leaves
 * the compiler. A leaf whose checks OPA runs in an earlier stage than the one that failed throws its own error
 * there; a leaf that knows the refusal to be none of OPA's (the stage's check does not know a construct the leaf
 * brings) answers true, and the compiler goes on with the next stage. Otherwise the error stands.
 */
export function onStageError(review) {
  reviews.push(review);
}

const finishers = [];

/** Registers `finish(program)`, run once every stage has passed: a last rewrite of the compiled program. */
export function afterStages(finish) {
  finishers.push(finish);
}

const starters = [];

/** Registers `start(program)`, run before every stage: a first rewrite of the parsed program. */
export function beforeStages(start) {
  starters.push(start);
}

/** The program of the parsed `modules` (Module nodes, in the order given) and `query` (a body), compiled. */
export function compileProgram(modules, query) {
  const program = { modules, query, tree: null };
  // A rule kind may need the parsed program readied before any stage judges it (the
  // complete leaf's ground non-string query segments); most register no such step.
  const complete = ruleOf('complete');
  if (complete !== null && typeof complete === 'object' && typeof complete.prepare === 'function') {
    complete.prepare(program);
  }
  for (const start of starters) start(program);
  for (const name of STAGES) {
    const stage = stageOf(name);
    if (stage === undefined) continue;
    try {
      stage(program);
    } catch (error) {
      // A review may refuse with an error of its own; the reviews after it are asked
      // about that error in turn, as they are about the stage's.
      let refused = error;
      let answered = false;
      for (const review of reviews) {
        try {
          if (review(name, refused, program) === true) { answered = true; break; }
        } catch (next) {
          refused = next;
        }
      }
      if (!answered) throw refused;
    }
  }
  for (const finish of finishers) finish(program);
  return program;
}

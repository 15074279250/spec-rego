// The dynamic-cause note OPA v1.23.0 appends to a `may be recursive` error: which ref may select
// which rule, and the values its variable terms need for that, with where a term's value comes
// from when that is known.

import { catalogueEntry } from '../../core/catalogue.js';
import { refPathText, textOf } from '../../core/text.js';
import { sameSegment } from './refs.js';

// The text of a ref cut to `length` segments, as OPA's dynamic-cause note writes it.
function refText(segs, length, localOffset = 0) {
  let text = 'data';
  let locals = localOffset;
  for (const seg of segs.slice(0, length)) {
    if ('value' in seg) text += refPathText([seg.value]).slice('data'.length);
    else if (seg.name !== null && seg.name !== undefined) text += `[${seg.name}]`;
    else { text += `[__local${locals}__]`; locals += 1; }
  }
  return text;
}

// The "(... refers to ... if k is "p")" note for the first dynamic edge on `cycle`, or the
// "could refer to" form when the conditions are too many or cannot all hold.
export function dynamicCause(cycle, start) {
  const ring = [...cycle, start];
  for (let i = 1; i < ring.length; i += 1) {
    const edge = ring[i - 1].edges.find((e) => e.to === ring[i] && e.dynamic);
    if (edge === undefined) continue;
    const target = ring[i];
    const ref = refText(edge.ref.segs, Math.min(edge.ref.segs.length, target.path.length), edge.ref.localOffset);
    const owner = i > 1 ? ` in ${ring[i - 1].name}` : '';
    const conds = [];
    let ok = true;
    for (const pos of edge.positions) {
      const seg = edge.ref.segs[pos];
      let term = seg.name ?? '_';
      let segOrigin = null;
      const resultKind = seg.term?.kind === 'Call' && seg.term.target?.kind === 'builtin'
        ? catalogueEntry(seg.term.target.name)?.decl.result.kind : null;
      const valueKind = typeof target.path[pos].value === 'object' ? 'number' : typeof target.path[pos].value;
      if (seg.name === null && resultKind !== null && (resultKind === 'any' || resultKind === valueKind)) {
        const localsBefore = edge.ref.segs.slice(0, pos).filter((s) => !('value' in s) && s.name === null).length;
        term = `__local${(edge.ref.localOffset ?? 0) + localsBefore}__`;
        segOrigin = { kind: 'builtin', text: seg.term.target.name };
      } else if (seg.refHead === 'data') {
        segOrigin = { kind: 'dataref' };
      }
      const value = target.path[pos].value;
      const prior = conds.find((c) => c.term === term);
      if (prior === undefined) conds.push({ term, value, segOrigin });
      else if (!sameSegment(prior.value, value)) ok = false;
    }
    const typeMismatch = conds.some((cond) => {
      const origin = cond.segOrigin ?? edge.ref.origins?.get(cond.term);
      if (origin?.kind !== 'builtin') return false;
      const kind = catalogueEntry(origin.text)?.decl.result.kind;
      const valueKind = typeof cond.value === 'object' ? 'number' : typeof cond.value;
      return kind !== undefined && kind !== 'any' && kind !== valueKind;
    });
    if (!ok || typeMismatch || conds.length === 0 || conds.length > 2 || conds.some((cond) => cond.term === '_')) {
      return ` (${ref}${owner} could refer to ${target.name})`;
    }
    const spelled = conds.map((c) => {
      const origin = c.segOrigin ?? edge.ref.origins?.get(c.term);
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
      else if (origin?.kind === 'dataref') note = ` (rule values aren't known at compile time)`;
      return `${c.term} is ${textOf(c.value)}${note}`;
    }).join(' and ');
    return ` (${ref}${owner} refers to ${target.name} if ${spelled})`;
  }
  return '';
}


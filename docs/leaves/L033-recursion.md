# L033-recursion

The `recursion` compile stage: a graph whose nodes are the rules (one node for every definition of the same ref,
an else chain with its rule), an edge from a rule to every rule a ref in its head, key, value or body may read.
A ref reads a rule when their paths may meet: the rule's path a prefix of the ref's, the ref's a prefix of the
rule's (a package or a partial document read as an object), or a variable segment meeting either. Every rule
that reaches itself is reported once, with a cycle from itself back to itself, in the order the modules' files
and their rules stand, as `rego_recursion_error`.

The seed's `modules` stage carries a reduced recursion check (the first short cycle only); with this stage
registered it stands aside, so the stages OPA runs before recursion report first. A declared-but-unused variable
is reported by OPA only after recursion and together with it, so that refusal is combined with this stage's
errors instead of ending the compile before it.

A cycle that only closes through a variable term of a ref -- one bound where the ref stands, so it
may or may not select the rule -- is reported as `may be recursive`, with the ref and the values its
terms need (`data.test[k] refers to data.test.p if k is "p"`), and where a term's value comes from
when that is known. A variable still unbound at the ref enumerates like a wildcard and selects
outright, as does one narrowed by an earlier binding to the rule's segment; narrowed away from it,
the ref does not depend on the rule at all. Each definition, and each else branch, is a node of its
own, so two definitions of one rule are reported separately.

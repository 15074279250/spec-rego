# L022-some: `some x, y`

`some x, y` declares local variables, as OPA v1.23.0 writes it. The declaration always
holds and binds nothing itself; the locals stage (L012-assign) gives each declared name
a fresh local from the declaration on, shadowing any outer name, and reports OPA's
errors for a name declared twice, assigned with `:=` after its declaration, or never
used. A rule's head sees its body's declared locals.

The parser reads the first one or two terms tighter than `in` and hands over to the
`some in` entry (L024-some-in) when `in` follows, so that form's key and value may be
patterns (`some {"foo": x} in xs`, `some "foo", x in obj`). Without `in`, every
comma-separated term after `some` must be a variable; anything else is a parse error.

A comparison against a ref mentioning the declared variable itself
(`some foo; foo == input.foos[foo]`) is answered by evaluating the ref side first, as
OPA's safety makes the variable safe through the ref and evaluating it binds the index.

A declaration is no expression of a query's result: `some x; x = 1` reports only the
`x = 1` expression, with `x` in the bindings. A root document may be declared
(`some input; input = 1`, in a rule too): from the declaration on, a mention of the
name, bare or heading a ref (`input.x`), is the local variable, shadowing the
document, in nested bodies and a rule's head too; unbound, it is unsafe like any
declared local, and the document behind it is neither read nor recursed through.
A parenthesised variable (`some (x)`) and a `with` modifier on a declaration are
parse errors, as OPA reads them.

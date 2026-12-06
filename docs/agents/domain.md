# Domain docs

How to use splown's domain documentation when exploring or changing the code.

## Before exploring, read these

- **`CONTEXT.md`** at the repo root: the glossary. splown is a single-context repo; there is no `CONTEXT-MAP.md`.
- **`docs/adr/`**: read the ADRs that touch the area you are about to work in. They hold the decisions and their reasons; `README.md` holds how to run things and where the code is.

## Use the glossary's vocabulary

When your output names a domain concept (a problem or option title, a test name, a commit message, a hypothesis), use the term as `CONTEXT.md` defines it, and none of the words it lists under _Avoid_. "Connect" alone is ambiguous here: say **Merge** or **Connect request**.

A concept you need that the glossary lacks is a signal: either you are inventing language the project does not use (reconsider), or there is a real gap (add the term to `CONTEXT.md` in the same change).

## Record decisions as ADRs

A change that makes or reverses a decision (a new trust boundary, a new binding or store, a new way an account starts, a new limit's reason) gets an ADR in `docs/adr/`, numbered after the last one: a title that states the decision, a paragraph saying what was chosen over what and why, then `## Consequences`. A change to a decision already recorded amends that ADR with a dated paragraph instead of writing a second one. `README.md` points to the ADR rather than repeating it.

## Flag ADR conflicts

If your output contradicts an ADR, say so explicitly rather than silently overriding it:

> _Contradicts ADR 0002 (strangers' HTML on a separate site), but worth reopening because..._

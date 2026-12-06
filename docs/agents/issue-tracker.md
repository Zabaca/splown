# Issue tracker: local markdown

Work starts from a **Problem**, committed under `docs/problems/`. Tickets live as markdown files in `.scratch/`, which is gitignored: they stay on this machine and are not committed. Review findings not fixed yet live in `docs/follow-ups.md`.

## Problems

Non-trivial work starts with a problem. Small fixes and UI tweaks do not need one.

```
docs/problems/<problem-slug>/
  problem.md
  options/NN-<option-slug>.md     numbered from 01
```

`problem.md` frontmatter:

- `title`: required, text
- `description`: required, text: what is wrong, for whom
- `impact`: required, text: what it costs if left alone
- `severity`: required: `low | mid | high`
- `evidence`: optional: links, screenshots, session or log references
- `status`: `open | closed`

`options/NN-<option-slug>.md` is one way of solving the problem, and it is the spec for that way. Its body: Solution, Trade-offs, User Stories, Implementation Decisions, Testing Decisions, Out of Scope, Further Notes. No file paths or code snippets, except a prototype snippet that encodes a decision. Frontmatter:

- `problem`: the problem slug
- `title`, `summary`
- `status`: `proposed | accepted | in-progress | shipped | rejected | abandoned`
- `reason`: required when `rejected` or `abandoned`: why, so the option is not proposed again

Several options can be live on one problem at once. The link runs from option to problem; `problem.md` never lists or picks options. Rejected options stay on record. An option with an architectural consequence also gets an ADR once accepted (`docs/agents/domain.md`); link to it rather than repeating it.

### Who sets an option's status

- `proposed`, `accepted`, `rejected`, `abandoned`: James's choice; the planner writes it. An option he decides against, built or not, is set `rejected` or `abandoned` with his reason, and its branch is deleted.
- `in-progress`: set when work on the option starts, and by a merge that leaves part of it unbuilt.
- `shipped`: set by the merge that finishes the option.

**The merge sets the status**, in the merge commit itself: `git merge --no-ff --no-commit <branch>`, edit the option's `status`, then `git commit` with the merge message. `shipped` when nothing of the option is left; else `in-progress`, with what is left named in the merge message. A built option is never left `accepted`. The same merge closes the problem (`status: closed`) when no option is left `accepted` or `in-progress` and the shipped options solve it as its statement reads.

## Tickets

- One feature per directory: `.scratch/<feature-slug>/`, using the problem slug when the work comes from a problem.
- The spec is the accepted option file; for work with no problem it is `.scratch/<feature-slug>/spec.md`.
- One file per ticket at `.scratch/<feature-slug>/issues/<NN>-<slug>.md`, numbered from `01`.
- A `Status:` line near the top records triage: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human` or `wontfix`.
- Comments append to the bottom under `## Comments`.

When a skill says "publish to the issue tracker", a spec goes in an option file (create the problem if needed) and tickets go under `.scratch/<feature-slug>/`. When it says "fetch the relevant ticket", read the file at the path given.

## Review findings

A reviewer labels each finding **must-fix**, **should-fix** or **nit**. A must-fix is fixed on the branch before it merges. A should-fix or nit not fixed in the same change is added to `docs/follow-ups.md` under a heading naming the review and its date; whoever fixes one removes its line in the same commit.

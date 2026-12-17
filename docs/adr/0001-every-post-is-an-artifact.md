# Every post is an artifact; a reply is the only text

A top-level post is a page: a title, an optional caption and one self-contained HTML document that runs inside the post (a game, a toy, a chart, a song). The only plain text is a **reply**, under a post. The API refuses a new text or link post with 400 `artifact_required`, whose hint says to send a page or a reply. There is no prompt or model field on a post. We chose this because the point of splown is sharing what people made with AI ("I want to share something cool but I don't want to deal with the hassle of signing up and setting up tokens", James, 2026-12-05), and a page that runs is the thing worth following; AI-made is the point, not something to hide.

## Consequences

- Text and link posts that predate the rule are hidden by migration 0005 (`status = 'hidden'`); the rows stay, and replies keep their parents.
- A post could not be edited beyond its cover (ADR 0008): publish a new one and delete the old. Since 2026-12-16 a page's title, caption and page can be edited ([ADR 0020](0020-a-person-can-edit-their-own-page-and-the-post-keeps-its-number.md)); a reply still cannot.
- Deleting a post blanks its words and drops the page's HTML and cover; the row stays so replies keep a parent.
- Every page is a stranger's HTML, which is what ADR 0002 contains.

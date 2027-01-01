/** Inherits the page's font and text colour. Sites set the --comments-* values. */
export default `
:host {
  --accent: var(--comments-accent, currentColor);
  --button: var(--comments-button, #1d4ed8);
  --button-text: var(--comments-button-text, #fff);
  --line: color-mix(in srgb, currentColor 18%, transparent);
  --muted: color-mix(in srgb, currentColor 72%, transparent);
  display: block;
  line-height: 1.6;
}
* { box-sizing: border-box; }
h2 { font: 700 1.5rem/1.3 var(--comments-heading-font, inherit); margin: 0 0 1.25rem; }
.comment ~ h2, .hint ~ h2 { margin-top: 2.5rem; }
h3 { font-size: 1rem; margin: 0; }
ol, ul { list-style: none; margin: 0; padding: 0; }
ol ol { margin-left: 0.5rem; padding-left: 1.25rem; border-left: 2px solid var(--line); }
.comment { padding: 0.75rem 0; }
.comment header { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0 0.75rem; }
.avatar {
  position: relative; align-self: center; flex: none; width: 2rem; height: 2rem; border-radius: 50%; overflow: hidden;
  display: grid; place-items: center; font-weight: 700; line-height: 1; background: var(--line);
}
.avatar img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }
.name { color: inherit; font-weight: 700; text-decoration: none; overflow-wrap: anywhere; }
.name:hover { text-decoration: underline; }
.badge { font-size: 0.8rem; font-weight: 700; padding: 0 0.5em; border-radius: 1em; background: var(--accent); color: var(--comments-accent-text, #000); }
time, .hint, .replying { color: var(--muted); font-size: 0.875rem; }
.text { margin: 0.25rem 0; white-space: pre-wrap; overflow-wrap: anywhere; }
blockquote { margin: 0.25rem 0; padding-left: 0.75rem; border-left: 3px solid var(--accent); color: var(--muted); font-size: 0.9375rem; overflow-wrap: anywhere; }
blockquote button { all: unset; cursor: pointer; }
blockquote button:hover { text-decoration: underline; }
.select, .card {
  position: absolute; margin: 0; z-index: 20; border: 1px solid var(--line);
  background: var(--comments-background, Canvas); color: inherit; box-shadow: 0 4px 20px rgb(0 0 0 / 0.25);
}
.select { font-size: 0.9375rem; font-weight: 700; padding: 0.5rem 1rem; border-radius: 2rem; background: var(--button); color: var(--button-text); }
.card { inset: auto; width: min(26rem, calc(100vw - 1rem)); max-height: min(70vh, 36rem); overflow: auto; overscroll-behavior: contain; scroll-padding: 3.5rem 0 1rem; border-radius: 12px; padding: 0 1.25rem 1.25rem; }
.card.sheet {
  position: fixed; inset: auto 0 var(--covered, 0px); width: 100%; max-width: none; max-height: calc(var(--visible, 100dvh) * 0.7);
  border-width: 1px 0 0; border-radius: 16px 16px 0 0; padding-bottom: max(1.25rem, env(safe-area-inset-bottom));
}
.card .top {
  position: sticky; top: 0; z-index: 1; display: flex; align-items: center; justify-content: space-between; gap: 1rem;
  margin: 0 -1.25rem; padding: 0.5rem 1.25rem; background: inherit;
}
.card h2 { font-size: 1rem; margin: 0; }
.card .about { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; }
.card.beside .about { display: none; }
.card .composer { margin-top: 0.75rem; }
.card textarea { min-height: 4.5rem; }
.card > .secondary { margin-top: 0.5rem; }
.to { color: var(--muted); }
.comment footer, .row { display: flex; flex-wrap: wrap; align-items: center; gap: 0 1.25rem; }
.waiting { margin-top: 1.5rem; padding: 1rem 1.25rem; border: 1px dashed var(--line); border-radius: 12px; }
.bluesky { margin-top: 2.5rem; }
.bluesky h2 { margin-bottom: 0.25rem; }
.bluesky > .hint { margin: 0 0 0.5rem; }
.composer { margin-top: 1.5rem; display: grid; gap: 0.75rem; }
.composer p { margin: 0; }
textarea, input {
  width: 100%; font: inherit; color: inherit; background: transparent;
  border: 1px solid var(--muted); border-radius: 12px; padding: 0.625rem 0.875rem;
}
textarea { resize: vertical; min-height: 6.5rem; }
::placeholder { color: var(--muted); opacity: 1; }
.accounts { display: flex; flex-wrap: wrap; align-items: center; gap: 0.75rem 1.25rem; }
details[open] { flex: 1 1 100%; }
summary { cursor: pointer; font-size: 0.875rem; color: var(--muted); }
details[open] summary { margin-bottom: 0.75rem; }
.signin { display: flex; flex-wrap: wrap; align-items: end; gap: 0.75rem; }
.signin label { flex: 1 1 14rem; }
:is(.signin, .guest) span { display: block; font-size: 0.875rem; font-weight: 700; margin-bottom: 0.25rem; }
button { font: inherit; cursor: pointer; }
button:disabled { opacity: 0.6; cursor: default; }
.primary {
  background: var(--button); color: var(--button-text); font-weight: 700;
  border: 1px solid transparent; border-radius: 12px; padding: 0.625rem 1.25rem;
}
.secondary {
  background: none; color: inherit; font-weight: 700;
  border: 1px solid var(--muted); border-radius: 12px; padding: 0.625rem 1.25rem;
}
.secondary svg { width: 1.25em; height: 1.25em; margin-right: 0.5em; vertical-align: -0.25em; fill: #1185fe; }
.who, .guest { display: grid; gap: 0.75rem; }
.guest { grid-template-columns: repeat(auto-fit, minmax(min(14rem, 100%), 1fr)); align-items: end; }
.guest button { justify-self: start; }
.guest .primary { grid-column: 1; }
.trap { position: absolute; left: -100vw; }
.or { display: flex; align-items: center; gap: 1rem; color: var(--muted); font-size: 0.875rem; }
.or::before, .or::after { content: ""; flex: 1; border-top: 1px solid var(--line); }
.notice p { margin: 0 0 0.5rem; }
.claim { display: flex; gap: 0.75rem; align-items: start; padding: 0.75rem 0; border-top: 1px solid var(--line); }
.claim input { width: auto; margin-top: 0.4rem; }
.claim .text { display: block; }
.link, .page {
  background: none; border: 0; padding: 0.375rem 0; font-size: 0.875rem;
  color: var(--muted); text-decoration: underline; text-underline-offset: 3px;
}
.link:hover, .page:hover { color: inherit; }
.page { overflow-wrap: anywhere; }
:is(button, a, input, textarea, summary):focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; }
.error, .notice { margin: 1rem 0 0; padding: 0.625rem 0.875rem; border-radius: 12px; border: 1px solid var(--line); }
.error { border-color: #d33; }
.decisions li { display: flex; justify-content: space-between; align-items: baseline; gap: 1rem; padding: 0.5rem 0; border-top: 1px solid var(--line); overflow-wrap: anywhere; }
q { color: var(--muted); margin-left: 0.5rem; }
`;

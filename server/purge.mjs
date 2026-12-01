// The home page's own stylesheet (server/index.mjs drawHome): the app's, less the rules for what the page doesn't have.
// It's most of the page's bytes, and most of it is for the app's other screens and themes; the app loads the whole
// stylesheet before it draws (src/app.tsx). Built for the stylesheet Vite makes: minified, flat (no nesting), no
// braces inside strings.

/** The rules of `css` that can apply to a page whose markup is `html`. A style rule stays when one of its selectors
 *  names only classes the page has, not counting those inside parentheses (:not(), :is(), :where(), :has()), which
 *  may or may not need them, or attribute selectors; at-rules with rules inside (@media, @supports, @container) keep the rules of
 *  theirs that stay, and every other at-rule (@font-face, @keyframes, @property) stays as it is. `always`: classes
 *  something adds to the page later (the head script's error box). */
export function purge(css, html, always = []) {
  const have = new Set(always)
  for (const m of html.matchAll(/\bclass="([^"]*)"/g)) for (const k of m[1].split(/\s+/)) k && have.add(k)
  return keep(css, have)
}

// a selector list without what's in its parentheses or attribute selectors ([href$=".pdf"] names no class)
const unwrapped = (s) => {
  s = s.replace(/\[[^\]]*\]/g, '')
  while (/\([^()]*\)/.test(s)) s = s.replace(/\([^()]*\)/g, '')
  return s
}
// (the parentheses go first: the commas inside them don't part selectors)
const fits = (selectors, have) => unwrapped(selectors).split(',').some((s) => [...s.matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)].every((m) => have.has(m[1])))

function keep(css, have) {
  let out = ''
  let i = 0
  while (i < css.length) {
    const open = css.indexOf('{', i)
    if (open < 0) break
    // the block's end, past the blocks inside it
    let depth = 1
    let j = open + 1
    for (; j < css.length && depth; j++) depth += css[j] === '{' ? 1 : css[j] === '}' ? -1 : 0
    const head = css.slice(i, open)
    if (/^\s*@(media|supports|container)\b/.test(head)) {
      const inner = keep(css.slice(open + 1, j - 1), have)
      if (inner) out += `${head}{${inner}}`
    } else if (/^\s*@/.test(head) || fits(head, have)) out += css.slice(i, j)
    i = j
  }
  return out
}

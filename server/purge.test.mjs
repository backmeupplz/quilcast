import assert from 'node:assert/strict'
import { test } from 'node:test'
import { purge } from './purge.mjs'

test("the home page's stylesheet keeps the rules for what the page has and drops the rest", () => {
  const html = '<div class="app ssr-home"><article class="cast"><b class="name x">A</b></article></div>'
  const css = [
    ':root{--bg:#fff}', 'body{margin:0}', '.cast{padding:8px}', '.cast .name,.sheet .name{font-weight:600}', '.sheet{position:fixed}',
    '.cast:not(.big) .name{color:red}', ':root[data-own] .ssr-home{display:none}', '.cast:is(.big,.line){border:0}', '.crash{color:red}', '.name[title$=".x"]{color:blue}',
    '@media (max-width:600px){.cast{padding:4px}.sheet{inset:0}}', '@media print{.sheet{display:none}}', '@container (min-width:1px){.composer{gap:1px}}',
    '@font-face{font-family:Inter;src:url(/a.woff2)}', '@keyframes spin{to{transform:rotate(1turn)}}',
  ].join('')
  assert.equal(purge(css, html, ['crash']), [
    ':root{--bg:#fff}', 'body{margin:0}', '.cast{padding:8px}', '.cast .name,.sheet .name{font-weight:600}',
    '.cast:not(.big) .name{color:red}', ':root[data-own] .ssr-home{display:none}', '.cast:is(.big,.line){border:0}', '.crash{color:red}', '.name[title$=".x"]{color:blue}',
    '@media (max-width:600px){.cast{padding:4px}}', '@font-face{font-family:Inter;src:url(/a.woff2)}', '@keyframes spin{to{transform:rotate(1turn)}}',
  ].join(''))
})

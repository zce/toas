// Stylesheet hygiene: every class defined in stylesheet.css must be used by
// Shell-side code, and every class in prefs.css by prefs.js. A class nobody
// references is dead CSS; catching it here keeps the stylesheets honest.
// The reverse direction (a class used but undefined) is caught at runtime by
// missing styling, so it is not asserted.

import GLib from 'gi://GLib'

import { HUD_HEIGHT, HUD_THEMES } from '../ui/hud/engine.js'
import { expectEqual, expectTruthy, run, test } from './harness.js'

const rootDir = GLib.get_current_dir()

function read(path) {
  const [, contents] = GLib.file_get_contents(path)
  return new TextDecoder().decode(contents)
}

function cssClasses(source) {
  const classes = new Set()
  // Strip comments first so file names like prefs.css are not parsed as
  // class selectors.
  const noComments = source.replace(/\/\*[\s\S]*?\*\//g, '')
  for (const m of noComments.matchAll(/\.([a-z][a-z0-9-]+)/g)) {
    classes.add(m[1])
  }
  return classes
}

function usedClasses(source) {
  const used = new Set()
  for (const m of source.matchAll(/(?:style_class\s*[:=]|add_style_class_name|remove_style_class_name|add_css_class|_setSurfaceClass)\s*\(?\s*['"`]([^'"`]+)/g)) {
    for (const name of m[1].split(/\s+/)) {
      if (name && !name.startsWith('-')) {
        used.add(name)
      }
    }
  }
  return used
}

test('every stylesheet.css class is referenced by Shell-side code', () => {
  const css = read(`${rootDir}/stylesheet.css`)
  const defined = cssClasses(css)

  // Classes the Shell theme itself owns; toas styles only decorate them.
  const shellTheme = new Set(['panel-button', 'icon-button', 'system-status-icon', 'card', 'inline', 'warning', 'popup-menu-content'])

  const sources = ['extension.js', 'ui/indicator.js', 'ui/overlay-presenter.js', 'ui/hud/overlay.js'].map(f => read(`${rootDir}/${f}`)).join('\n')

  const used = usedClasses(sources)
  // Theme classes are applied dynamically from the resolved HUD theme id.
  if (sources.includes('toas-hud-theme-${')) {
    for (const theme of HUD_THEMES) used.add(`toas-hud-theme-${theme.id}`)
  }
  const dead = [...defined].filter(c => !used.has(c) && !shellTheme.has(c))

  expectEqual(dead.sort().join(','), '', `unused classes: ${dead.join(', ')}`)
})

test('every prefs.css class is referenced by Preferences code', () => {
  const css = read(`${rootDir}/prefs.css`)
  const defined = cssClasses(css)

  // libadwaita built-ins the CSS reuses, not toas-owned classes.
  const adwaitaBuiltins = new Set(['card'])

  // libadwaita internal CSS nodes styled structurally (.header .body,
  // banner variants): they target widget internals, so Preferences code
  // cannot reference them by class name.
  const libadwaitaNodes = new Set(['body', 'error', 'header', 'warning'])

  const sources = ['prefs.js', 'ui/prefs/pages.js', 'ui/prefs/widgets.js'].map(f => read(`${rootDir}/${f}`)).join('\n')
  const used = usedClasses(sources)
  const dead = [...defined].filter(c => !used.has(c) && !adwaitaBuiltins.has(c) && !libadwaitaNodes.has(c))

  expectEqual(dead.sort().join(','), '', `unused classes: ${dead.join(', ')}`)
  // Non-text rows must not steal accent title color on initial page focus.
  expectEqual(/row\.(?:combo|spin|switch):focus-within/.test(css), false)
  // EntryRow placeholders are not dimmed by libadwaita's entry > text > placeholder rule.
  expectEqual(/\.toas-entry-row\s+text\s*>\s*placeholder\s*\{[^}]*opacity:\s*var\(--dim-opacity\);/.test(css), true)
})

test('HUD theme CSS hooks cover every shipped theme', () => {
  const css = read(`${rootDir}/stylesheet.css`)
  for (const theme of HUD_THEMES) {
    expectTruthy(new RegExp(`\\.toas-hud-theme-${theme.id}\\b`).test(css), `missing CSS hook for ${theme.id}`)
  }
})

test('HUD capsule keeps the compact circular profile in error state', () => {
  const css = read(`${rootDir}/stylesheet.css`)
  const view = read(`${rootDir}/ui/hud/overlay.js`)

  const radius = css.match(/\.toas-hud-overlay\s*\{[^}]*border-radius:\s*(\d+)px;/)
  expectEqual(Number(radius?.[1]) * 2 >= HUD_HEIGHT, true)
  expectEqual(/\.toas-hud-error-label\s*\{[^}]*padding:\s*0\s+16px\s*;/.test(css), true)
  expectEqual(/this\._overlay\s*=\s*new\s+St\.Button\(\{[\s\S]*?\bheight:\s*HUD_HEIGHT\b/.test(view), true)
})

test('stylesheet and prefs stylesheets stay separate', () => {
  // The two CSS dialects are not interchangeable; shipping the wrong one
  // to a process would silently style nothing.
  const shellCss = read(`${rootDir}/stylesheet.css`)
  const prefsCss = read(`${rootDir}/prefs.css`)

  // St-only syntax in prefs.css would not parse in GTK4.
  expectEqual(shellCss.includes('st-lighten('), true)
  expectEqual(prefsCss.includes('st-lighten('), false)
})

await run()

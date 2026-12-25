import Adw from 'gi://Adw'
import Gdk from 'gi://Gdk'
import Gtk from 'gi://Gtk'
import { ExtensionPreferences } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js'

import { providers as providerRegistry } from './core/providers/registry.js'
import { shouldOpenProcessingFirst } from './ui/prefs/model.js'
import { buildGeneralPage, buildProcessingPage, buildRecordingPage } from './ui/prefs/pages.js'

// Keep Adw imported before Gtk so GTK 4 is pinned in standalone GJS runs.
void Adw

export default class ToasPreferences extends ExtensionPreferences {
  fillPreferencesWindow(window) {
    const settings = this.getSettings()
    const cssProvider = loadPrefsCss(this.path)

    window.connect('close-request', () => {
      Gtk.StyleContext.remove_provider_for_display(Gdk.Display.get_default(), cssProvider)
      return false
    })
    window.set_default_size(780, 760)
    window.search_enabled = false

    const generalPage = buildGeneralPage(settings)
    const processingPage = buildProcessingPage(settings, providerRegistry)
    const recordingPage = buildRecordingPage(settings)

    window.add(generalPage)
    window.add(processingPage)
    window.add(recordingPage)

    if (shouldOpenProcessingFirst(settings, providerRegistry)) {
      window.set_visible_page(processingPage)
    }
  }
}

function loadPrefsCss(path) {
  const provider = new Gtk.CssProvider()
  provider.load_from_path(`${path}/prefs.css`)
  Gtk.StyleContext.add_provider_for_display(Gdk.Display.get_default(), provider, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)
  return provider
}

// Before the app bundle: if this launch will open on the language step, keep
// the paper cover and hide the three-column bones. The skeleton is drawn for
// the workspace, so those columns must not show on the way to the language card.
//
// The cover stays until LanguageStep takes it down. In development React
// StrictMode mounts the tree twice; removing the cover on the first mount
// leaves one blank frame between unmount and remount, which looks like a flash
// of a page that was already visible. LanguageStep waits past that remount.
//
// Matches AuthGate: desktop (window.__TAURI__) or the extension
// (chrome.runtime.id), this build offers a language choice (meta
// app-ask-language, same rule as isLocaleLocked), and
// `${shortName}-onboarding-language-ack` is not set. That key is the one
// stores/onboarding.ts writes. Official and white-label builds both use the
// short name as the localStorage prefix.
//
// Anyone who already answered, a single-locale build, and plain web keep the
// columns, so the hand-off into the workspace stays the same.
(function () {
  var ask = document.querySelector('meta[name="app-ask-language"]');
  if (!ask || ask.getAttribute('content') !== '1') return;

  var tauri = typeof window.__TAURI__ !== 'undefined';
  var runtime = window.chrome && window.chrome.runtime;
  var extension = !!(runtime && runtime.id);
  if (!tauri && !extension) return;

  var snMeta = document.querySelector('meta[name="app-short-name"]');
  var sn = snMeta ? snMeta.getAttribute('content') : '';
  if (!sn || sn === '__APP_SHORT_NAME__') return;

  try {
    if (localStorage.getItem(sn + '-onboarding-language-ack') === '1') return;
  } catch (e) {
    return;
  }

  var skeleton = document.getElementById('skeleton');
  if (!skeleton) return;
  skeleton.setAttribute('data-hold', 'language');
})();

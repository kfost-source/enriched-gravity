// SPDX-License-Identifier: AGPL-3.0-or-later
// How the app looks on this device: its colours, where the menu is, and if the logo shows. Chosen on the
// Settings page. A small classic script in <head>, so all are right from the first paint.
(() => {
  const root = document.documentElement;
  const device = matchMedia('(prefers-color-scheme: light)');
  /** One choice, remembered on this device. Without storage it lasts until the page closes. */
  const keep = (key, options, apply) => {
    let choice = options[0];
    const read = () => {
      try {
        const saved = localStorage.getItem(key);
        choice = options.includes(saved) ? saved : options[0];
      } catch {
        /* storage is off */
      }
      apply(choice);
    };
    window.addEventListener('storage', (e) => { if (e.key === key || e.key === null) read(); });
    read();
    return {
      get: () => choice,
      set(next) {
        choice = next;
        try {
          localStorage.setItem(key, next);
        } catch {
          /* lasts until the page closes */
        }
        apply(choice);
      },
    };
  };
  const colours = (choice) => {
    const theme = choice === 'light' || (choice === 'auto' && device.matches) ? 'light' : 'dark';
    root.dataset.theme = theme;
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme === 'light' ? '#f4f4f5' : '#111111');
    window.dispatchEvent(new Event('eg:theme'));
  };
  window.egTheme = keep('eg-theme', ['dark', 'light', 'auto'], colours);
  // On a phone the menu is always the bar at the bottom, whatever is chosen here.
  window.egMenu = keep('eg-menu', ['full', 'icons', 'tabs'], (choice) => {
    root.dataset.menu = choice;
    window.dispatchEvent(new Event('eg:menu'));
  });
  // Without the logo, the menu moves into its place.
  window.egLogo = keep('eg-logo', ['shown', 'hidden'], (choice) => {
    root.dataset.logo = choice;
    window.dispatchEvent(new Event('eg:menu'));
  });
  device.addEventListener('change', () => colours(window.egTheme.get()));
})();

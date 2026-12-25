// SPDX-License-Identifier: AGPL-3.0-or-later
// How the app looks on this device: its colours (js/colors.js works out the owner's own), where the menu is, and if the logo shows. Chosen on the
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
  const { KEYS, DEFAULTS } = window.egPalette;
  /** Only known names and plain colours, whatever is in the storage. The dark and the light look each have their own. */
  const clean = (saved) => Object.fromEntries(Object.keys(DEFAULTS).map((theme) => [theme, Object.fromEntries(
    KEYS.map((k) => [k, saved?.[theme]?.[k]]).filter(([, c]) => typeof c === 'string' && /^#[0-9a-f]{6}$/.test(c)))]));
  const OWN = 'eg-colors';
  let own = clean(), placed = [];
  const readOwn = () => {
    try {
      own = clean(JSON.parse(localStorage.getItem(OWN)));
    } catch {
      own = clean(); // storage is off, or somebody else wrote there
    }
  };
  readOwn();
  const colours = (choice) => {
    const theme = choice === 'light' || (choice === 'auto' && device.matches) ? 'light' : 'dark';
    root.dataset.theme = theme;
    const { set, shown } = window.egPalette.palette(theme, own[theme]);
    for (const token of placed) if (!(token in set)) root.style.removeProperty(token);
    for (const [token, value] of Object.entries(set)) root.style.setProperty(token, value);
    placed = Object.keys(set);
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', shown.bg);
    window.dispatchEvent(new Event('eg:theme'));
  };
  window.egTheme = keep('eg-theme', ['dark', 'light', 'auto'], colours);
  window.addEventListener('storage', (e) => {
    if (e.key !== OWN && e.key !== null) return;
    readOwn();
    colours(window.egTheme.get());
  });
  /** The owner's own colours for the look that shows now. */
  window.egColors = {
    /** { theme, chosen, shown }: what was chosen, and each colour as it shows, which can differ a little. */
    get: () => { const { theme } = root.dataset; return { theme, chosen: { ...own[theme] }, shown: window.egPalette.palette(theme, own[theme]).shown }; },
    /** `colors` is all that is chosen from now on: {} goes back to the default colours. */
    set(colors) {
      own = clean({ ...own, [root.dataset.theme]: colors });
      try {
        localStorage.setItem(OWN, JSON.stringify(own));
      } catch {
        /* lasts until the page closes */
      }
      colours(window.egTheme.get());
    },
  };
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
  // How a long dashboard is shown. 'auto' goes by the number of sensors and controls (js/views/project.js).
  window.egBoard = keep('eg-board', ['auto', 'cards', 'compact'], () => window.dispatchEvent(new Event('eg:board')));
  device.addEventListener('change', () => colours(window.egTheme.get()));
})();

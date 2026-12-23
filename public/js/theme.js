// SPDX-License-Identifier: AGPL-3.0-or-later
// Light or dark: the owner's choice on this device, otherwise the device's own setting.
// A small classic script in <head>, so the right colours are there from the first paint.
(() => {
  const KEY = 'eg-theme';
  const device = matchMedia('(prefers-color-scheme: light)');
  let choice = 'auto';
  const read = () => {
    try {
      choice = localStorage.getItem(KEY) || 'auto';
    } catch {
      /* storage is off: follow the device */
    }
  };
  const apply = () => {
    const theme = choice === 'light' || choice === 'dark' ? choice : device.matches ? 'light' : 'dark';
    document.documentElement.dataset.theme = theme;
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme === 'light' ? '#f2f6f4' : '#070b0a');
    window.dispatchEvent(new Event('eg:theme'));
  };
  window.egTheme = {
    get: () => choice,
    set(next) {
      choice = next;
      try {
        if (next === 'auto') localStorage.removeItem(KEY);
        else localStorage.setItem(KEY, next);
      } catch {
        /* lasts until the page closes */
      }
      apply();
    },
  };
  device.addEventListener('change', apply);
  window.addEventListener('storage', (e) => { if (e.key === KEY || e.key === null) { read(); apply(); } });
  read();
  apply();
})();

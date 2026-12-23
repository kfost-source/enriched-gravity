// SPDX-License-Identifier: AGPL-3.0-or-later
// Dark unless the owner chose light, or the device's own setting, on this device.
// A small classic script in <head>, so the right colours are there from the first paint.
(() => {
  const KEY = 'eg-theme';
  const device = matchMedia('(prefers-color-scheme: light)');
  let choice = 'dark';
  const read = () => {
    try {
      choice = localStorage.getItem(KEY) || 'dark';
    } catch {
      /* storage is off: dark */
    }
  };
  const apply = () => {
    const theme = choice === 'light' || (choice === 'auto' && device.matches) ? 'light' : 'dark';
    document.documentElement.dataset.theme = theme;
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme === 'light' ? '#f4f4f5' : '#111111');
    window.dispatchEvent(new Event('eg:theme'));
  };
  window.egTheme = {
    get: () => choice,
    set(next) {
      choice = next;
      try {
        localStorage.setItem(KEY, next);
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

// SPDX-License-Identifier: AGPL-3.0-or-later
// A run by hand can give more than the amount for 24 hours. That is the owner's decision, so the page asks.
import { confirmDialog } from '../dom.js';

/** After the hub answered "over_day_amount": ask, and send again only on a yes. */
export async function askAndSend(error, send) {
  if (await confirmDialog('Give more than the amount for 24 hours?', error.message, 'Run it anyway')) return send();
  throw Object.assign(new Error('You chose not to run it.'), { code: 'cancelled' });
}

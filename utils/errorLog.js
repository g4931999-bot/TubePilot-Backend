// Fire-and-forget error logger for the admin "Error Logs" page.
// Safe to call from anywhere: it never throws and never blocks the caller.
//   logError('ai' | 'upload' | 'quota' | 'payment' | 'server', err_or_message, { route, user })
const logError = (type, errOrMessage, { route = '', user = null } = {}) => {
  try {
    const ErrorLog = require('../models/ErrorLog'); // lazy: avoids circular imports at boot
    const message = String((errOrMessage && errOrMessage.message) || errOrMessage || 'Unknown error').slice(0, 2000);
    const userId = user && (user._id || user);
    ErrorLog.create({ type, message, route: String(route || '').slice(0, 300), user: userId || null })
      .catch((e) => console.error('[errorLog] save failed:', e.message));
  } catch (e) {
    console.error('[errorLog] failed:', e.message);
  }
};

module.exports = { logError };

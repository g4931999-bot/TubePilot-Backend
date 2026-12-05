const mongoose = require('mongoose');

// Admin panel "AI Usage" page. COUNTS ONLY - the chat text is never stored.
const AiUsageLogSchema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  intent: { type: String, default: 'chat' },
  createdAt: { type: Date, default: Date.now, index: true, expires: 60 * 60 * 24 * 365 }
});

module.exports = mongoose.model('AiUsageLog', AiUsageLogSchema);

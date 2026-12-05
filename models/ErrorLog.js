const mongoose = require('mongoose');

// Admin panel "Error Logs" page. Written through utils/errorLog.js (never throws).
// Auto-deleted after 30 days so the collection cannot grow forever.
const ErrorLogSchema = new mongoose.Schema({
  type: { type: String, enum: ['ai', 'upload', 'quota', 'payment', 'server'], default: 'server', index: true },
  message: { type: String, default: '' },
  route: { type: String, default: '' },
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  createdAt: { type: Date, default: Date.now, index: true, expires: 60 * 60 * 24 * 30 }
});

module.exports = mongoose.model('ErrorLog', ErrorLogSchema);

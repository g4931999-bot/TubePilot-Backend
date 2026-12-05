const mongoose = require('mongoose');

// History of notifications the admin sent from the admin panel (Notifications page).
const AdminBroadcastSchema = new mongoose.Schema({
  admin: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  target: { type: String, enum: ['all', 'user'], required: true },
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  title: { type: String, required: true },
  message: { type: String, default: '' },
  sentCount: { type: Number, default: 0 }
}, { timestamps: true });

AdminBroadcastSchema.index({ createdAt: -1 });

module.exports = mongoose.model('AdminBroadcast', AdminBroadcastSchema);

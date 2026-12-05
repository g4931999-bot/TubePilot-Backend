const mongoose = require('mongoose');

// Audit trail: every manual diamond / free-upload change made from the admin panel.
const AdminActionSchema = new mongoose.Schema({
  admin: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  action: { type: String, enum: ['diamonds', 'free_uploads'], required: true },
  amount: { type: Number, required: true },   // signed: + gives, - removes
  before: { type: Number, default: 0 },
  after: { type: Number, default: 0 },
  reason: { type: String, default: '' }
}, { timestamps: true });

module.exports = mongoose.model('AdminAction', AdminActionSchema);

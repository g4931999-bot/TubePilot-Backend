const mongoose = require('mongoose');

// Admin-generated codes users can redeem once each for a diamond bonus.
// diamondValue = ANY amount the admin picks (no fixed 2/3 limit any more).
// expiresAt    = optional date-time; after it the code stops working
//                (cron/planExpiry.js switches expired codes off every minute).
const GiftCodeSchema = new mongoose.Schema({
  code: { type: String, required: true, unique: true, uppercase: true, trim: true, index: true },
  diamondValue: { type: Number, required: true, min: 1, max: 100000 },
  label: { type: String, default: '' },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  active: { type: Boolean, default: true },
  expiresAt: { type: Date, default: null },
  maxRedemptions: { type: Number, default: null }, // null = unlimited unique users
  redeemedBy: [
    {
      user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
      redeemedAt: { type: Date, default: Date.now }
    }
  ]
}, { timestamps: true });

GiftCodeSchema.index({ 'redeemedBy.user': 1 });

module.exports = mongoose.model('GiftCode', GiftCodeSchema);

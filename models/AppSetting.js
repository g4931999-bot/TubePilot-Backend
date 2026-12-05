const mongoose = require('mongoose');

// Small key/value store for settings the admin edits from the admin panel (Settings page).
// key 'channelReminder' -> { enabled, days, title, message, buttonText }
const AppSettingSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true },
  value: { type: mongoose.Schema.Types.Mixed, default: {} }
}, { timestamps: true });

module.exports = mongoose.model('AppSetting', AppSettingSchema);

const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');

const YouTubeChannelSchema = new mongoose.Schema({
  channelId: String,
  channelTitle: String,
  thumbnail: String,
  customUrl: String,
  subscriberCount: String,
  category: { type: String, default: null },
  accessToken: String,
  refreshToken: String,
  tokenExpiryDate: Number,
  connectedAt: { type: Date, default: Date.now }
}, { _id: false });

const ConnectedDriveSchema = new mongoose.Schema({
  email: String,
  displayName: String,
  accessToken: String,
  refreshToken: String,
  tokenExpiryDate: Number,
  folderId: { type: String, default: null },
  folderName: { type: String, default: null },
  dailyUploadTime: { type: String, default: null },
  uploadMode: { type: String, enum: ['scheduled', 'live'], default: 'scheduled' },
  lastAutoUploadDate: { type: String, default: null },
  driveProcessedFileIds: [{ type: String }],
  noNewVideoSinceDate: { type: String, default: null },
  connectedAt: { type: Date, default: Date.now }
}, { _id: false });

const ConnectedFacebookSchema = new mongoose.Schema({
  pageId: String,
  pageName: String,
  pageAccessToken: String,
  connectedAt: { type: Date, default: Date.now }
}, { _id: false });

const ConnectedInstagramSchema = new mongoose.Schema({
  igUserId: String,
  igUsername: String,
  igProfilePicture: String,
  linkedPageId: String,
  connectedAt: { type: Date, default: Date.now }
}, { _id: false });

const MetaPendingPageSchema = new mongoose.Schema({
  id: String,
  name: String,
  access_token: String,
  instagram: {
    id: { type: String, default: null },
    username: { type: String, default: null },
    profilePicture: { type: String, default: null }
  }
}, { _id: false });

const LiveStreamPlanSchema = new mongoose.Schema({
  planCategory: { type: String, enum: ['none', 'day', 'month'], default: 'none' },
  planName: { type: String, default: null },
  hoursAllottedSeconds: { type: Number, default: 0 },
  hoursUsedSeconds: { type: Number, default: 0 },
  purchaseAt: { type: Date, default: null },
  freeTrialUsed: { type: Boolean, default: false }
}, { _id: false });

const UserSchema = new mongoose.Schema({
  userId: { type: String, unique: true, index: true },
  name: { type: String, default: '' },
  username: { type: String, unique: true, sparse: true },
  email: { type: String, unique: true, sparse: true, lowercase: true, trim: true },
  phone: { type: String, unique: true, sparse: true },
  mobile: { type: String },
  mobileIsWhatsapp: { type: Boolean },
  password: { type: String, select: false },
  authProvider: { type: String, enum: ['local', 'google', 'phone'], default: 'google' },
  googleId: { type: String, sparse: true },
  avatar: { type: String, default: '' },
  language: { type: String, default: 'English' },
  referralCode: { type: String, unique: true, sparse: true },
  referredBy: { type: String, default: null },

  // ✅ CREDITS SYSTEM: Backend field naam 'diamondBalance' hi hai taaki purana data na toote
  // Frontend me isko 'Credits' dikhate hain. 99 Credits = Rs 10, 299 = Rs 25, 599 = Rs 45, 799 = Rs 55
  diamondBalance: { type: Number, default: 0 },
  autoRefillDiamonds: { type: Boolean, default: false },

  // ✅ FREE UPLOADS: Naye user ko 3 free uploads, ek baar. Koi monthly reset nahi.
  // 3 khatam hone ke baad Credit Store se Credits khareedne honge.
  // Live Stream alag hai - uska apna plan hai, Credits se nahi chalega.
  freeUploadsRemaining: { type: Number, default: 3 },
  freeUploadsResetAt: { type: Date, default: null },
  storageUsedBytes: { type: Number, default: 0 },
  fcmTokens: [{ type: String }],
  oneSignalPlayerIds: [{ type: String }],
  youtubeChannel: { type: YouTubeChannelSchema, default: null },
  connectedDrive: { type: ConnectedDriveSchema, default: null },
  driveConnectCount: { type: Number, default: 0 },
  connectedFacebook: { type: ConnectedFacebookSchema, default: null },
  connectedInstagram: { type: ConnectedInstagramSchema, default: null },
  metaPendingPages: { type: [MetaPendingPageSchema], default: undefined },
  subscription: {
    isActive: { type: Boolean, default: false },
    plan: { type: String, default: null },
    expiresAt: { type: Date, default: null }
  },

  activeTier: { type: Number, default: 0 },
  thumbnailPromptsRemaining: { type: Number, default: 0 },
  seoScoreLevel: { type: String, enum: ['none', 'basic', 'advance'], default: 'none' },
  autoSlotting: { type: Boolean, default: false },
  competitorLevel: { type: String, enum: ['none', 'basic', 'advance'], default: 'none' },

  // Live Stream - Credits se alag system
  // Starter Rs 35 (5 hours, same day), Standard Rs 50 (7 hours, same day), Advanced Rs 75
  liveStream: { type: LiveStreamPlanSchema, default: () => ({}) },

  refreshTokens: [{ type: String }],
  role: { type: String, enum: ['user', 'admin'], default: 'user' },
  isActive: { type: Boolean, default: true },

  mcpConnectedAt: { type: Date, default: null },

  contacted: { type: Boolean, default: false },
  contactedAt: { type: Date, default: null },
  contactNote: { type: String, default: '' },
  contactCampaign: { type: String, default: '' },

  channelReminderMuted: { type: Boolean, default: false }
}, { timestamps: true });

UserSchema.index({ createdAt: -1 });

UserSchema.pre('save', async function (next) {
  if (!this.isModified('password') || !this.password) return next();
  this.password = await bcrypt.hash(this.password, 10);
  next();
});

UserSchema.methods.comparePassword = function (candidate) {
  return bcrypt.compare(candidate, this.password);
};

UserSchema.methods.toSafeObject = function () {
  const obj = this.toObject();
  delete obj.password;
  delete obj.refreshTokens;
  if (obj.youtubeChannel) {
    delete obj.youtubeChannel.accessToken;
    delete obj.youtubeChannel.refreshToken;
  }
  if (obj.connectedDrive) {
    delete obj.connectedDrive.accessToken;
    delete obj.connectedDrive.refreshToken;
    delete obj.connectedDrive.driveProcessedFileIds;
  }
  if (obj.connectedFacebook) {
    delete obj.connectedFacebook.pageAccessToken;
  }
  delete obj.metaPendingPages;
  return obj;
};

module.exports = mongoose.model('User', UserSchema);

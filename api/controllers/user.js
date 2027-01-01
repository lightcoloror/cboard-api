const moment = require('moment');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { OAuth2Client } = require('google-auth-library');

const { paginatedResponse } = require('../helpers/response');
const { getORQuery } = require('../helpers/query');
const User = require('../models/User');
const ResetPassword = require('../models/ResetPassword');
const Settings = require('../models/Settings');
const { nev } = require('../mail');
const auth = require('../helpers/auth');
const { findIpLocation, isLocalIp } = require('../helpers/localize');
const Subscribers = require('../models/Subscribers');
const {
  isDuplicateMainlandChinaPhoneError,
  parseOptionalMainlandChinaPhone
} = require('../helpers/userPhone');
const buildRegistrationUserData = require('../helpers/registrationInput');
const {
  phoneVerificationService
} = require('../helpers/phoneVerificationRuntime');
const { removeAccount } = require('./account');
const {
  consumeEmailVerificationResendLimits,
  emailVerificationResendRateLimit
} = require('../helpers/emailVerificationResendRateLimit');
const {
  consumeAuthRequestLimits,
  getAuthRequestLimiters
} = require('../helpers/authRequestRateLimit');
const {
  compareResetToken,
  hashNewPassword,
  hashResetToken,
  normalizeNewPassword,
  normalizeResetToken
} = require('../helpers/passwordReset');
const { requireAdmin, requireSelfOrAdmin } = require('../helpers/userAccess');
const { configuredEmailAppOrigin } = require('../helpers/emailLinkOrigin');
const {
  sanitizeHttpErrorMessage,
  sanitizeLogError
} = require('../helpers/errorSanitizer');
const { createCareFamilyLifecycle } = require('../helpers/careFamilyLifecycle');

// Only Mongo writes belong in this callback: transactions can retry it.
function withPasswordResetWrite(userId, write) {
  return process.env.CARE_LIFECYCLE_TRANSACTIONS_ENABLED === 'true'
    ? createCareFamilyLifecycle().withOpenAccount(userId, write)
    : write(null);
}

function failPasswordReset(status = 400) {
  const error = new Error('PASSWORD_RESET_FAILED');
  error.passwordResetStatus = status;
  throw error;
}

function passwordResetErrorStatus(error) {
  if (error && error.passwordResetStatus) return error.passwordResetStatus;
  if (error && ['ACCOUNT_CLOSING', 'ACCOUNT_CLOSED', 'ACCOUNT_CLOSE_CONFLICT'].includes(error.code)) {
    return 400;
  }
  return 500;
}

const config = require('../../config');
const {
  INTERNAL_API_KEY
} = config;

const MAIL_SERVICE_UNAVAILABLE_RESPONSE = Object.freeze({
  message: 'Email service is unavailable.',
  error: { code: 'MAIL_SERVICE_UNAVAILABLE' }
});
const MAIL_LINK_CONFIG_UNAVAILABLE_RESPONSE = Object.freeze({
  message: 'Email link configuration is unavailable.',
  error: { code: 'MAIL_LINK_CONFIG_UNAVAILABLE' }
});
const REGISTRATION_ACCEPTED_RESPONSE = Object.freeze({
  success: 1,
  message:
    'If registration can proceed, please check your email for next steps.'
});
const INVITED_REGISTRATION_RESPONSE = Object.freeze({
  success: 1,
  requiresEmailVerification: false,
  message: '如果注册成功，您现在可以直接登录。'
});

function sendInviteCodeError(res, code, message) {
  return res.status(403).json({ message, error: { code } });
}

function inviteCodeMatches(value, configured) {
  const digest = input => crypto.createHash('sha256').update(input).digest();
  return typeof value === 'string' &&
    crypto.timingSafeEqual(digest(value), digest(configured));
}

function hasConfiguredEmailTransport() {
  const transport = config.emailTransport;
  const auth = transport && transport.auth;
  return Boolean(
    transport &&
      String(transport.from || '').trim() &&
      String(transport.host || '').trim() &&
      auth &&
      String(auth.user || '').trim() &&
      String(auth.pass || '').trim()
  );
}

function sendMailServiceUnavailable(res) {
  return res.status(503).json(MAIL_SERVICE_UNAVAILABLE_RESPONSE);
}

function getEmailAppOrigin(res) {
  const origin = configuredEmailAppOrigin(config);
  if (origin) return origin;
  res.status(503).json(MAIL_LINK_CONFIG_UNAVAILABLE_RESPONSE);
  return null;
}

function hasValidInternalApiKey(req) {
  if (!INTERNAL_API_KEY) return false;

  const authHeader = req.get('Authorization') || '';
  if (authHeader.indexOf('Bearer ') !== 0) return false;

  const providedKey = authHeader.slice('Bearer '.length);
  const providedBuffer = Buffer.from(providedKey);
  const expectedBuffer = Buffer.from(INTERNAL_API_KEY);

  if (providedBuffer.length !== expectedBuffer.length) return false;

  return crypto.timingSafeEqual(providedBuffer, expectedBuffer);
}

module.exports = {
  createUser: createUser,
  activateUser: activateUser,
  listUser: listUser,
  removeUser: removeUser,
  getUser: getUser,
  updateUser: updateUser,
  loginUser: loginUser,
  loginUserWithPhone: loginUserWithPhone,
  oauthLoginErrorHandler,
  logoutUser: logoutUser,
  getMe: getMe,
  facebookLogin: facebookLogin,
  googleLogin: googleLogin,
  appleLogin,
  googleIdTokenLogin,
  forgotPassword: forgotPassword,
  resendVerificationEmail: resendVerificationEmail,
  storePassword: storePassword,
  resetPasswordWithPhone: resetPasswordWithPhone,
  proxyOauth: proxyOauth
};

const USER_MODEL_ID_TYPE = {
  facebook: 'facebook.id',
  google: 'google.id',
  apple: 'apple.id'
};

function mapLeanBoardIds(boards) {
  if (!Array.isArray(boards)) return boards;
  return boards.map(board => {
    if (!board || typeof board !== 'object' || !board._id) return board;
    const { _id, __v, ...rest } = board;
    return { ...rest, id: _id };
  });
}

async function getSettings(user) {
  let settings = null;

  try {
    settings = await Settings.getOrCreate({ id: user.id || user._id });
    delete settings.user;
  } catch (e) {}

  return settings;
}

async function getSubscriber(user) {
  let subscriber = null;
  try {
    subscriber = await Subscribers.getByUserId({ id: user.id || user._id });
  } catch (e) {}

  if (subscriber) {
    const product = {
      title: subscriber.product?.title,
      billingPeriod: subscriber.product?.billingPeriod,
      price: subscriber.product?.price
    };
    return {
      id: subscriber._id,
      status: subscriber.status,
      expiryDate: subscriber.transaction?.expiryDate || null,
      product
    };
  }

  return {};
}

async function createUser(req, res) {
  const registrationEmail = normalizedEmail(req.body && req.body.email);
  try {
    await consumeAuthRequestLimits({
      limiters: getAuthRequestLimiters('registration'),
      operation: 'registration',
      email: registrationEmail,
      ip: req.ip
    });
  } catch (error) {
    return sendAuthRateLimitError(res, error, 'registration');
  }

  const inviteCode = process.env.INVITE_CODE;
  const submittedCode = req.body.inviteCode;
  delete req.body.inviteCode;
  if (inviteCode && !inviteCodeMatches(submittedCode, inviteCode)) {
    return submittedCode === undefined || submittedCode === ''
      ? sendInviteCodeError(res, 'INVITE_CODE_REQUIRED', '请输入内测邀请码。')
      : sendInviteCodeError(res, 'INVITE_CODE_INVALID', '内测邀请码不正确。');
  }

  const mailConfigured = hasConfiguredEmailTransport();
  const activateNow = Boolean(inviteCode) &&
    (!mailConfigured || process.env.BETA_INVITE_AUTO_ACTIVATE === 'true');
  let emailAppOrigin;
  if (!activateNow) {
    // NEV persists a temporary user before sending mail.
    if (!mailConfigured) return sendMailServiceUnavailable(res);
    emailAppOrigin = getEmailAppOrigin(res);
    if (!emailAppOrigin) return;
  } else if (typeof req.body.password !== 'string' || !req.body.password.length) {
    return res.status(400).json({ message: '请输入密码。' });
  }
  const accepted = activateNow ? INVITED_REGISTRATION_RESPONSE : REGISTRATION_ACCEPTED_RESPONSE;

  const phoneVerificationToken = req.body.phoneVerificationToken;
  delete req.body.phoneVerificationToken;
  const phoneInput = parseOptionalMainlandChinaPhone(req.body.phone);
  if (!phoneInput.valid) {
    return res.status(400).json({
      message: 'Please enter a valid 11-digit mainland China phone number.'
    });
  }

  if (phoneInput.provided) {
    try {
      await phoneVerificationService.consumeRegistrationVerification({
        phone: phoneInput.phone,
        token: phoneVerificationToken
      });
      const TempUser = nev.options.tempUserModel;
      const [persistentUser, temporaryUser] = await Promise.all([
        User.findOne({ phone: phoneInput.phone }).exec(),
        TempUser ? TempUser.findOne({ phone: phoneInput.phone }).exec() : null
      ]);
      if (persistentUser || temporaryUser) {
        return res.status(200).json(accepted);
      }
      req.body.phone = phoneInput.phone;
    } catch (error) {
      if (/^PHONE_VERIFICATION_[A-Z_]+$/.test(String(error.code || ''))) {
        const status = error.status || 503;
        return res.status(status).json({
          message: sanitizeHttpErrorMessage(
            error,
            status,
            'Unable to validate the phone number.'
          ),
          error: { code: error.code }
        });
      }
      return res.status(500).json({
        message: 'Unable to validate the phone number.'
      });
    }
  } else {
    delete req.body.phone;
  }

  let serverLocation;
  try {
    if (!isLocalIp(req.ip)) serverLocation = await findIpLocation(req.ip);
  } catch (error) {
    console.error(sanitizeLogError(error));
  }
  const user = new User(buildRegistrationUserData(req.body, serverLocation));
  if (activateNow) {
    try {
      user.password = await bcrypt.hash(user.password, 8);
      await user.save();
    } catch (error) {
      if (![11000, 11001].includes(Number(error.code))) {
        return res.status(500).json({ message: 'Unable to create the account.' });
      }
    }
    return res.status(200).json(accepted);
  }
  nev.createTempUser(user, function(err, existingPersistentUser, newTempUser) {
    if (err) {
      if (isDuplicateMainlandChinaPhoneError(err)) {
        return res.status(200).json(REGISTRATION_ACCEPTED_RESPONSE);
      }
      return res.status(500).json({
        message: 'Unable to create the account.'
      });
    }
    // user already exists in persistent collection
    if (existingPersistentUser) {
      return res.status(200).json(REGISTRATION_ACCEPTED_RESPONSE);
    }
    // new user created
    if (newTempUser) {
      const URL = newTempUser[nev.options.URLFieldName];

      try {
        nev.sendVerificationEmail(newTempUser.email, emailAppOrigin, URL, function(
          err
        ) {
          if (err) {
            console.error('Unable to send registration verification email.');
          }
          return res.status(200).json(REGISTRATION_ACCEPTED_RESPONSE);
        });
      } catch (_) {
        console.error('Unable to send registration verification email.');
        return res.status(200).json(REGISTRATION_ACCEPTED_RESPONSE);
      }

      // user already exists in temporary collection!
    } else {
      return res.status(200).json(REGISTRATION_ACCEPTED_RESPONSE);
    }
  });
}

async function proxyOauth(req, res) {
  if (!hasValidInternalApiKey(req)) {
    return res.status(401).json({
      message: 'Not authorized to use the OAuth proxy endpoint.'
    });
  }

  const { accessToken, refreshToken, profile } = req.body;
  const provider = req.swagger.params.provider.value;
  return passportLogin(
    req.ip,
    provider,
    accessToken,
    refreshToken,
    profile,
    (error, authRes) => error ? sendOAuthLoginError(res, error) : res.json(authRes)
  );
}
// Login from Facebook or Google
async function passportLogin(
  ip,
  type,
  accessToken,
  refreshToken,
  profile,
  done,
  rateLimitChecked = false
) {
  try {
    if (!rateLimitChecked) await consumeLoginIp(ip);
    const propertyId = USER_MODEL_ID_TYPE[type];
    let user = await User.findOne({ [propertyId]: profile.id })
      .populate('communicators')
      .populate({ path: 'boards', options: { lean: true } })
      .exec();

    if (!user) {
      if (process.env.INVITE_CODE) {
        const error = new Error('请先使用内测邀请码注册账号。');
        error.status = 403;
        error.code = 'INVITE_CODE_REQUIRED';
        return done(error);
      }
      user = await createOrUpdateUser(accessToken, profile, type);
      await user
        .populate('communicators')
        .populate({ path: 'boards', options: { lean: true } })
        .execPopulate();
    }

    if (!user.location || !user.location.country)
      try {
        await updateUserLocation(ip, user);
      } catch (error) {
        console.error(sanitizeLogError(error));
      }

    const { _id: userId, email } = user;
    const sid = await require('../helpers/deviceSessions').create(userId, type);
    const tokenString = auth.issueToken({
      sid,
      id: userId,
      email,
      authVersion: user.authVersion
    });

    const settings = await getSettings(user);
    const subscriber = await getSubscriber(user);

    const userJSON = user.toJSON();
    userJSON.boards = mapLeanBoardIds(userJSON.boards);
    const response = {
      ...userJSON,
      settings,
      subscriber,
      authToken: tokenString
    };

    done(null, response);
  } catch (err) {
    if (err.status === 429 || err.code === 'LOGIN_RATE_LIMIT_UNAVAILABLE') return done(err);
    console.error('Passport Login error:', sanitizeLogError(err));
    return done(err);
  }
}

async function facebookLogin(req, accessToken, refreshToken, profile, done) {
  const ip = req.ip;
  return passportLogin(
    ip,
    'facebook',
    accessToken,
    refreshToken,
    profile,
    done
  );
}

async function googleLogin(req, accessToken, refreshToken, profile, done) {
  const ip = req.ip;
  return passportLogin(ip, 'google', accessToken, refreshToken, profile, done);
}

async function appleLogin(
  req,
  accessToken,
  refreshToken,
  idToken,
  profile,
  done
) {
  const decodedUser = jwt.decode(idToken);
  const appleProfile = {
    id: decodedUser.sub,
    accessToken: accessToken,
    gender: null,
    displayName: profile?.fullName?.nickName,
    name: profile?.name?.givenName,
    lastname: profile?.name?.familyName,
    email: decodedUser.email,
    emails: profile?.emails || [{ value: decodedUser.email }],
    photos: profile?.photos?.map(photo => photo.value)
  };
  const ip = req.ip;
  return passportLogin(
    ip,
    'apple',
    accessToken,
    refreshToken,
    appleProfile,
    done
  );
}

async function googleIdTokenLogin(req, res) {
  const client = new OAuth2Client();
  const id_token = req.query.id_token;
  async function verify() {
    const ticket = await client.verifyIdToken({
      idToken: id_token,
      audience: [
        process.env.GOOGLE_FIREBASE_SIGN_IN_APP_ID,
        process.env.GOOGLE_FIREBASE_WEB_CLIENT_ID
      ]
      // Or, if multiple clients access the backend:
      //[CLIENT_ID_1, CLIENT_ID_2, CLIENT_ID_3]
    });
    return ticket.getPayload();
  }
  try {
    await consumeLoginIp(req.ip);
    const profile = await verify();
    const googleProfile = {
      id: profile.sub,
      accessToken: id_token,
      gender: null,
      displayName: profile.name,
      name: profile?.given_name,
      lastname: profile?.family_name,
      email: profile.email,
      emails: [{ value: profile.email }],
      photos: [{ value: profile.picture }]
    };
    await passportLogin(req.ip, 'google', id_token, null, googleProfile, (err, response) => {
      if (err) return sendOAuthLoginError(res, err);
      if (response.authToken) res.json(response);
    }, true);
  } catch (err) {
    return sendOAuthLoginError(res, err);
  }
}

function sendOAuthLoginError(res, error) {
  if (error.code === 'INVITE_CODE_REQUIRED') {
    return sendInviteCodeError(res, error.code, error.message);
  }
  if (['LOGIN_RATE_LIMITED', 'LOGIN_RATE_LIMIT_UNAVAILABLE'].includes(error.code)) {
    return sendAuthRateLimitError(res, error, 'login');
  }
  console.error(sanitizeLogError(error));
  return res.status(500).json({ message: 'Unable to complete login.' });
}

function consumeLoginIp(ip) {
  return consumeAuthRequestLimits({
    limiters: getAuthRequestLimiters('login'), operation: 'login', ip
  });
}

function oauthLoginErrorHandler(error, req, res, next) {
  if (!res.headersSent && ['INVITE_CODE_REQUIRED', 'LOGIN_RATE_LIMITED',
    'LOGIN_RATE_LIMIT_UNAVAILABLE'].includes(error.code)) {
    return sendOAuthLoginError(res, error);
  }
  return next(error);
}

async function createOrUpdateUser(accessToken, profile, type = 'facebook') {
  const fnMap = {
    facebook: {
      create: 'createUserFromFacebook',
      update: 'updateUserFromFacebook'
    },
    google: {
      create: 'createUserFromGoogle',
      update: 'updateUserFromGoogle'
    },
    apple: {
      create: 'createUserFromApple',
      update: 'updateUserFromApple'
    }
  };

  const mergedProfile = { ...profile, accessToken };
  const emails = profile.emails.map(email => email.value);
  const existingUser = await User.findOne({ email: { $in: emails } }).exec();

  const userModelFn = existingUser ? fnMap[type].update : fnMap[type].create;
  const user = await User[userModelFn](mergedProfile, existingUser);

  return user;
}

function activateUser(req, res) {
  const url = req.swagger.params.url.value;
  nev.confirmTempUser(url, function(err, user) {
    if (user) {
      try {
        nev.sendConfirmationEmail(user.email, function() {});
      } catch (error) {
        // Confirmation has already persisted; welcome notification is best effort.
      }
      return res.status(200).json({
        success: 1,
        userid: user._id,
        message: 'CONFIRMED!'
      });
    } else {
      return res.status(404).json({
        message:
          'ERROR: confirming your temporary user FAILED, please try to login again',
        error:
          'ERROR: confirming your temporary user FAILED, please try to login again'
      });
    }
  });
}

async function listUser(req, res) {
  const access = requireAdmin(req);
  if (!access.ok) return res.status(access.status).json(access.body);

  const { search = '' } = req.query;
  const searchFields = ['name', 'author', 'email'];
  const query =
    search && search.length ? getORQuery(searchFields, search, true) : {};

  const response = await paginatedResponse(
    User,
    {
      query
    },
    req.query
  );

  return res.status(200).json(response);
}

async function removeUser(req, res) {
  const access = requireAdmin(req);
  if (!access.ok) return res.status(access.status).json(access.body);
  return removeAccount(req, res);
}

async function getUser(req, res) {
  const id = req.swagger.params.id.value;
  const access = requireSelfOrAdmin(req, id);
  if (!access.ok) return res.status(access.status).json(access.body);

  try {
    const user = await User.findById(id).exec();

    if (!user) {
      return res.status(404).json({
        message: `User does not exist. User Id: ${id}`
      });
    }

    const settings = await getSettings(user);
    const response = {
      ...user.toJSON(),
      settings
    };

    return res.status(200).json(response);
  } catch (err) {
    return res.status(500).json({
      message: 'Error getting user.'
    });
  }
}

const UPDATEABLE_FIELDS = [
  'name',
  'birthdate',
  'locale',
  'location',
  'isFirstLogin'
];

async function updateUser(req, res) {
  const id = req.swagger.params.id.value;
  const access = requireSelfOrAdmin(req, id);
  if (!access.ok) return res.status(access.status).json(access.body);

  if (req.body && Object.prototype.hasOwnProperty.call(req.body, 'email')) {
    return res.status(409).json({
      message: 'Changing an email address requires email verification.',
      error: { code: 'EMAIL_CHANGE_REQUIRES_VERIFICATION' }
    });
  }

  try {
    const initial = await User.findById(id).exec();
    if (!initial) {
      return res.status(404).json({
        message: 'Unable to find user. User Id: ' + id
      });
    }
    const changes = {};
    for (const key in req.body || {}) {
      if (UPDATEABLE_FIELDS.includes(key)) {
        if (key === 'location') {
          if ((initial.location && initial.location.country) || isLocalIp(req.ip)) {
            continue;
          }
          try {
            changes.location = await findIpLocation(req.ip);
          } catch (error) {
            console.error(sanitizeLogError(error));
            continue;
          }
        } else {
          changes[key] = req.body[key];
        }
      }
    }

    const write = async session => {
      let user = initial;
      if (session) {
        user = await User.findById(id).session(session).exec();
        if (!user) return { status: 404, body: { message: 'Unable to find user. User Id: ' + id } };
      }
      for (const key of Object.keys(changes)) {
        if (key === 'location' && user.location && user.location.country) continue;
        user[key] = changes[key];
      }
      const dbUser = await user.save(session ? { session } : undefined);
      if (!dbUser) return { status: 404, body: { message: 'Unable to find user. User id: ' + id } };
      return { status: 200, body: dbUser };
    };

    const result = process.env.CARE_LIFECYCLE_TRANSACTIONS_ENABLED === 'true'
      ? await createCareFamilyLifecycle().withOpenFamilyAccounts(
        null,
        [String(access.id), String(id)],
        write
      )
      : await write(null);
    return res.status(result.status).json(result.body);
  } catch (error) {
    if (error && ['ACCOUNT_CLOSING', 'ACCOUNT_CLOSED', 'ACCOUNT_CLOSE_CONFLICT'].includes(error.code)) {
      return res.status(error.status || 409).json({
        message: 'Account is unavailable for this change',
        error: { code: error.code }
      });
    }
    return res.status(500).json({
      message: 'Error saving user.',
      error: { code: 'USER_UPDATE_FAILED' }
    });
  }
}

async function completeUserLogin(req, res, user) {
  const userId = user._id;
  const sid = await require('../helpers/deviceSessions').create(userId, req.get('User-Agent'));
  req.session.userId = userId;
  const tokenString = auth.issueToken({
    sid,
    email: user.email,
    id: userId,
    authVersion: user.authVersion
  });

  if (!user.location || !user.location.country)
    try {
      await updateUserLocation(req.ip, user);
    } catch (error) {
      console.error(sanitizeLogError(error));
    }

  const settings = await getSettings(user);
  const subscriber = await getSubscriber(user);

  const userJSON = user.toJSON();
  userJSON.boards = mapLeanBoardIds(userJSON.boards);
  return res.status(200).json({
    ...userJSON,
    settings,
    subscriber,
    birthdate: moment(user.birthdate).format('YYYY-MM-DD'),
    authToken: tokenString
  });
}

function sendLoginCompletionError(res, error, fallbackStatus = 500) {
  if (error && (error.code === 'ACCOUNT_CLOSING' || error.code === 'ACCOUNT_CLOSED')) {
    return res.status(error.code === 'ACCOUNT_CLOSED' ? 403 : 409).json({
      message: 'Unable to complete login.', error: { code: error.code }
    });
  }
  return res.status(fallbackStatus).json({ message: 'Unable to complete login.' });
}

function sendPhoneLoginFailure(res, status = 401) {
  return res.status(status).json({
    message: 'Unable to sign in with this phone number.',
    error: { code: 'PHONE_LOGIN_FAILED' }
  });
}

async function loginUser(req, res) {
  const { email, password } = req.body || {};

  try {
    await consumeAuthRequestLimits({
      limiters: getAuthRequestLimiters('login'),
      operation: 'login',
      email: normalizedEmail(email),
      ip: req.ip
    });
  } catch (error) {
    return sendAuthRateLimitError(res, error, 'login');
  }

  User.authenticate(email, password, async (error, user) => {
    if (error || !user) {
      return res.status(401).json({
        message: 'Wrong email or password.'
      });
    }
    return completeUserLogin(req, res, user).catch(error => sendLoginCompletionError(res, error));
  });
}

async function loginUserWithPhone(req, res) {
  try {
    await consumeLoginIp(req.ip);
  } catch (error) {
    return sendAuthRateLimitError(res, error, 'login');
  }

  const body = req.body || {};
  const phoneInput = parseOptionalMainlandChinaPhone(body.phone);
  if (!phoneInput.provided || !phoneInput.valid) {
    return sendPhoneLoginFailure(res);
  }

  try {
    await phoneVerificationService.consumeLoginVerification({
      phone: phoneInput.phone,
      token: body.phoneVerificationToken
    });
  } catch (error) {
    return sendPhoneLoginFailure(
      res,
      Number(error && error.status) === 503 ? 503 : 401
    );
  }

  try {
    const user = await User.findOne({ phone: phoneInput.phone })
      .populate('communicators')
      .populate({ path: 'boards', options: { lean: true } })
      .exec();
    if (!user || user.role === 'admin') return sendPhoneLoginFailure(res);
    return await completeUserLogin(req, res, user);
  } catch (error) {
    if (error && (error.code === 'ACCOUNT_CLOSING' || error.code === 'ACCOUNT_CLOSED')) {
      return res.status(error.code === 'ACCOUNT_CLOSED' ? 403 : 409).json({
        message: 'Unable to complete login.', error: { code: error.code }
      });
    }
    return sendPhoneLoginFailure(res, 503);
  }
}

async function updateUserLocation(ip, user) {
  if ((!user.location || !user.location.country) && !isLocalIp(ip)) {
    try {
      const newLocation = await findIpLocation(ip);
      if (newLocation && newLocation.country) {
        if (process.env.CARE_LIFECYCLE_TRANSACTIONS_ENABLED === 'true') {
          const location = await createCareFamilyLifecycle().withOpenAccount(
            String(user._id),
            async session => {
              const current = await User.findById(user._id).session(session).exec();
              if (!current) {
                const error = new Error('ACCOUNT_UNAVAILABLE');
                error.code = 'ACCOUNT_UNAVAILABLE';
                throw error;
              }
              // Another device may have populated it during the external lookup.
              if (!current.location || !current.location.country) {
                current.location = newLocation;
                await current.save({ session });
              }
              return current.location;
            }
          );
          user.location = location;
          return;
        }
        user.location = newLocation;
        try {
          const dbUser = await user.save();
          if (!dbUser) {
            user.location = null;
            console.log('Unable to find user on the DB');
            return;
          }
        } catch (err) {
          console.log('Error saving user location', err);
          user.location = null;
          return;
        }
      }
    } catch (error) {
      console.error(sanitizeLogError(error));
    }
  }
}

async function logoutUser(req, res) {
  try {
    await require('../helpers/deviceSessions').revoke(req.user.id, req.auth.sid);
    if (req.session) await new Promise((resolve, reject) =>
      req.session.destroy(error => error ? reject(error) : resolve()));
    return res.status(200).json({ message: 'User successfully logout' });
  } catch (_) {
    return res.status(503).json({ code: 'SESSION_REVOKE_FAILED' });
  }
}

async function getMe(req, res) {
  if (!req.user) {
    return res
      .status(400)
      .json({ message: 'Are you logged in? Is bearer token present?' });
  }

  const settings = await getSettings(req.user);
  const response = { ...req.user, settings };

  return res.status(200).json(response);
}

const PASSWORD_RESET_REQUEST_RESPONSE = Object.freeze({
  success: 1,
  message:
    'If the account exists, password reset instructions will be sent shortly.'
});

const VERIFICATION_RESEND_REQUEST_RESPONSE = Object.freeze({
  success: 1,
  message:
    'Request accepted. If a pending account exists, check your email or try again later.'
});

function normalizedEmail(value) {
  return String(value || '')
    .trim()
    .toLowerCase();
}

function sendResendRateLimitError(res, error) {
  if (error.status === 429) {
    res.set('Retry-After', String(error.retryAfter));
    return res.status(429).json({
      error: {
        code: error.code,
        message: 'Too many verification requests.'
      }
    });
  }
  return res.status(503).json({
    error: {
      code: 'EMAIL_VERIFICATION_RATE_LIMIT_UNAVAILABLE',
      message: 'Verification requests are temporarily unavailable.'
    }
  });
}

async function resendVerificationEmail(req, res) {
  // This gate precedes the limiter and NEV lookup so an unconfigured service
  // creates no limiter records or temporary-account side effects.
  if (!hasConfiguredEmailTransport()) return sendMailServiceUnavailable(res);
  const emailAppOrigin = getEmailAppOrigin(res);
  if (!emailAppOrigin) return;

  const email = normalizedEmail(req.body && req.body.email);
  try {
    await consumeEmailVerificationResendLimits({
      limiters: emailVerificationResendRateLimit.limiters,
      email,
      ip: req.ip
    });
  } catch (error) {
    return sendResendRateLimitError(res, error);
  }

  // NEV looks up only its temporary-user collection. It rotates the pending
  // URL but preserves createdAt, whose TTL controls the original expiry.
  // Confirmed accounts have no temporary record and are intentionally a no-op.
  try {
    await new Promise(resolve => {
      nev.resendVerificationEmail(
        email,
        emailAppOrigin,
        error => {
          if (error) console.error('Unable to resend verification email.');
          resolve();
        }
      );
    });
  } catch (_) {
    console.error('Unable to resend verification email.');
  }

  return res.status(202).json(VERIFICATION_RESEND_REQUEST_RESPONSE);
}

function sendPasswordResetFailure(res, status = 400) {
  return res.status(status).json({
    message: 'Unable to reset the password.',
    error: { code: 'PASSWORD_RESET_FAILED' }
  });
}

function sendAuthRateLimitError(res, error, operation) {
  const codePrefix =
    operation === 'registration'
      ? 'USER_REGISTRATION'
      : operation === 'login'
        ? 'LOGIN'
        : 'PASSWORD_RESET';
  if (error.status === 429) {
    res.set('Retry-After', String(error.retryAfter));
    return res.status(429).json({
      message: 'Too many authentication requests.',
      error: {
        code: `${codePrefix}_RATE_LIMITED`,
        message: 'Too many authentication requests.'
      }
    });
  }
  return res.status(503).json({
    message: 'Authentication requests are temporarily unavailable.',
    error: {
      code: `${codePrefix}_RATE_LIMIT_UNAVAILABLE`,
      message: 'Authentication requests are temporarily unavailable.'
    }
  });
}

async function forgotPassword(req, res) {
  // Unlike a configured transport's generic response, a globally unavailable
  // transport must not claim that reset instructions are on their way.
  if (!hasConfiguredEmailTransport()) return sendMailServiceUnavailable(res);
  const emailAppOrigin = getEmailAppOrigin(res);
  if (!emailAppOrigin) return;

  const email = String((req.body && req.body.email) || '')
    .trim()
    .toLowerCase();

  try {
    await consumeAuthRequestLimits({
      limiters: getAuthRequestLimiters('passwordReset'),
      operation: 'passwordReset',
      email,
      ip: req.ip
    });
  } catch (error) {
    return sendAuthRateLimitError(res, error, 'passwordReset');
  }

  const token = crypto.randomBytes(32).toString('hex');

  try {
    // Hash work is performed before lookup so unknown and known accounts have
    // a closer response profile and never expose the raw token in the API.
    const tokenHash = await hashResetToken(token);
    const user = email ? await User.findOne({ email }).exec() : null;
    if (user) {
      const userId = String(user.id || user._id);
      await withPasswordResetWrite(userId, async session => {
        if (session) {
          const current = await User.findOne({ _id: userId, email: user.email })
            .session(session).exec();
          if (!current) failPasswordReset();
        }
        await ResetPassword.findOneAndUpdate(
          { userId },
          {
            $set: {
              resetPasswordToken: tokenHash,
              resetPasswordExpires: moment.utc().add(86400, 'seconds'),
              status: false
            }
          },
          { upsert: true, new: true, setDefaultsOnInsert: true, ...(session ? { session } : {}) }
        ).exec();
      });

      try {
        nev.sendResetPasswordEmail(
          user.email,
          emailAppOrigin,
          userId,
          token,
          error => {
            if (error) console.error('Unable to send password reset email.');
          }
        );
      } catch (error) {
        console.error('Unable to send password reset email.');
      }
    }
  } catch (error) {
    console.error('Unable to prepare password reset request.');
  }

  return res.status(200).json(PASSWORD_RESET_REQUEST_RESPONSE);
}

async function storePassword(req, res) {
  const body = req.body || {};
  const userId = String(body.userid || '').trim();
  const password = normalizeNewPassword(body.password);
  const token = normalizeResetToken(body.token);
  if (!userId || !password || !token) return sendPasswordResetFailure(res);

  try {
    const now = new Date();
    const resetPassword = await ResetPassword.findOne({
      userId,
      status: false,
      resetPasswordExpires: { $gt: now }
    }).exec();
    if (
      !resetPassword ||
      !(await compareResetToken(token, resetPassword.resetPasswordToken))
    ) {
      return sendPasswordResetFailure(res);
    }

    const passwordHash = await hashNewPassword(password);
    await withPasswordResetWrite(userId, async session => {
      const consumed = await ResetPassword.findOneAndUpdate(
        {
          _id: resetPassword._id,
          userId,
          resetPasswordToken: resetPassword.resetPasswordToken,
          status: false,
          resetPasswordExpires: { $gt: new Date() }
        },
        { $set: { status: true } },
        { new: true, ...(session ? { session } : {}) }
      ).exec();
      if (!consumed) failPasswordReset(409);

      const user = await User.findOneAndUpdate(
        { _id: userId },
        {
          $set: { password: passwordHash },
          $inc: { authVersion: 1 }
        },
        { new: true, ...(session ? { session } : {}) }
      ).exec();
      if (!user) failPasswordReset();
    });

    return res.status(200).json({
      success: 1,
      message: 'Password reset. Please sign in again.'
    });
  } catch (error) {
    return sendPasswordResetFailure(res, passwordResetErrorStatus(error));
  }
}

async function resetPasswordWithPhone(req, res) {
  const body = req.body || {};
  const phoneInput = parseOptionalMainlandChinaPhone(body.phone);
  const password = normalizeNewPassword(body.password);
  if (!phoneInput.provided || !phoneInput.valid || !password) {
    return sendPasswordResetFailure(res);
  }

  try {
    await phoneVerificationService.consumePasswordResetVerification({
      phone: phoneInput.phone,
      token: body.phoneVerificationToken
    });
  } catch (error) {
    return sendPasswordResetFailure(
      res,
      Number(error && error.status) === 503 ? 503 : 400
    );
  }

  try {
    const user = await User.findOne({ phone: phoneInput.phone }).exec();
    if (!user || user.role === 'admin') {
      return sendPasswordResetFailure(res);
    }

    const passwordHash = await hashNewPassword(password);
    await withPasswordResetWrite(String(user._id), async session => {
      await ResetPassword.updateMany(
        { userId: String(user._id), status: false },
        { $set: { status: true } },
        ...(session ? [{ session }] : [])
      ).exec();

      const updated = await User.findOneAndUpdate(
        { _id: user._id, phone: phoneInput.phone, role: { $ne: 'admin' } },
        {
          $set: { password: passwordHash },
          $inc: { authVersion: 1 }
        },
        { new: true, ...(session ? { session } : {}) }
      ).exec();
      if (!updated) failPasswordReset();
    });

    return res.status(200).json({
      success: 1,
      message: 'Password reset. Please sign in again.'
    });
  } catch (error) {
    return sendPasswordResetFailure(res, passwordResetErrorStatus(error));
  }
}

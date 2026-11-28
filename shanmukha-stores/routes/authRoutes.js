const express = require("express");
const crypto = require("crypto");
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
let OAuth2Client = null;
try {
  OAuth2Client = require("google-auth-library").OAuth2Client;
} catch (e) {
  // Graceful fallback if google-auth-library is not installed in serverless runtime
}
const pool = require("../config/db");
const { sendPasswordResetEmail, sendVerificationEmail } = require("../utils/mailer");
const { sendOTP, verifyOTP } = require("../utils/msg91Service");
const { authLimiter } = require("../middleware/rateLimiter");
const { mergeGuestCart, saveSession } = require("../utils/cartService");

const parseLocalCart = (raw) => {
  if (!raw) return null;
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : null;
    } catch (e) {
      return null;
    }
  }
  return null;
};

const router = express.Router();

const sanitizeReturnUrl = (url) => {
  if (typeof url !== "string") return "/";
  const trimmed = url.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.startsWith("/\\")) {
    return "/";
  }
  return trimmed;
};

const establishAuthenticatedSession = (req, user) => {
  return new Promise((resolve, reject) => {
    const guestCart = req.session ? req.session.guestCart : null;
    const appliedCouponCode = req.session ? req.session.appliedCouponCode : null;
    const returnTo = req.session ? req.session.returnTo : null;

    req.session.regenerate((err) => {
      if (err) return reject(err);
      req.session.csrfToken = crypto.randomBytes(32).toString("hex");
      req.session.user = {
        id: user.id,
        name: user.full_name || user.name,
        role: user.role || "user",
        profile_image: user.profile_image || null,
      };
      if (guestCart) req.session.guestCart = guestCart;
      if (appliedCouponCode) req.session.appliedCouponCode = appliedCouponCode;
      resolve({ returnTo });
    });
  });
};

/* ===============================
   GET LOGIN PAGE
=============================== */
router.get("/login", (req, res) => {
  res.render("login", {
    title: "Login - Shanmukha Stores",
    error: req.query.error || null,
    success: req.query.success || null,
    info: req.query.info || null,
  });
});

/* ===============================
   GET REGISTER PAGE
=============================== */
router.get("/register", (req, res) => {
  res.render("register", {
    title: "Register - Shanmukha Stores",
    error: req.query.error || null,
    success: req.query.success || null,
    info: req.query.info || null,
  });
});

/* ===============================
   SEND OTP
=============================== */
router.post("/send-otp", authLimiter, async (req, res) => {
  try {
    const { phone, context } = req.body;
    if (!phone) {
      return res.status(400).json({ success: false, message: "Phone number is required" });
    }
    
    const existing = await pool.query("SELECT * FROM users WHERE phone = $1", [phone]);
    if (context === "register" && existing.rows.length > 0) {
      return res.status(400).json({ success: false, message: "This mobile number is already registered." });
    } else if ((context === "login" || context === "reset") && existing.rows.length === 0) {
      return res.status(400).json({ success: false, message: "No account found with this mobile number." });
    }

    await sendOTP(phone);
    return res.json({ success: true, message: "OTP sent successfully" });
  } catch (err) {
    console.error("Send OTP error:", err.message);
    return res.status(500).json({ success: false, message: err.message || "Failed to send OTP" });
  }
});

/* ===============================
   REGISTER
=============================== */
router.post("/register", authLimiter, async (req, res) => {
  try {
    const full_name = String(req.body.full_name || req.body.name || req.body.username || "").trim();
    let email = req.body.email ? String(req.body.email).trim() : null;
    const password = String(req.body.password || "");
    const confirm_password = String(req.body.confirm_password || "");
    const rawPhone = String(req.body.phone || req.body.mobile || "").trim();
    const phone = rawPhone.replace(/\D/g, "");

    if (!full_name || !phone || !password || !confirm_password) {
      return res.redirect("/auth/register?error=Please fill all required fields");
    }

    if (phone.length !== 10) {
      return res.redirect("/auth/register?error=Please enter a valid 10-digit mobile number");
    }

    if (password !== confirm_password) {
      return res.redirect("/auth/register?error=Passwords do not match");
    }

    if (email) {
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(email)) {
        return res.redirect("/auth/register?error=Please enter a valid email address");
      }
      const existing = await pool.query("SELECT * FROM users WHERE email = $1", [email]);
      if (existing.rows.length > 0) {
        return res.redirect("/auth/register?error=Email already registered");
      }
    } else {
      email = `${phone.replace(/\D/g, '')}@shanmukha.local`;
      const existing = await pool.query("SELECT * FROM users WHERE email = $1", [email]);
      if (existing.rows.length > 0) {
        return res.redirect("/auth/register?error=This mobile number is already registered.");
      }
    }

    if (password.length < 8) {
      return res.redirect("/auth/register?error=Password must be at least 8 characters long");
    }

    const hashedPassword = await bcrypt.hash(password, 12);
    const insertResult = await pool.query(
      "INSERT INTO users (full_name, email, phone, password, role) VALUES ($1, $2, $3, $4, 'user') RETURNING id",
      [full_name, email, phone, hashedPassword]
    );

    if (process.env.JWT_SECRET && process.env.EMAIL_USER && process.env.EMAIL_PASS) {
      const token = jwt.sign(
        { id: insertResult.rows[0].id, purpose: "verify" },
        process.env.JWT_SECRET,
        { expiresIn: "24h" }
      );
      sendVerificationEmail(email, full_name, token).catch((err) => {
        console.error("Verification email send error:", err.message);
      });
    }

    const newUserId = insertResult.rows[0].id;
    const newUser = {
      id: newUserId,
      full_name,
      role: "user",
      profile_image: null,
    };
    const { returnTo } = await establishAuthenticatedSession(req, newUser);

    // Merge any items added by guest into the user's permanent cart
    const localCartItems = parseLocalCart(req.body.local_cart);
    await mergeGuestCart(req, newUserId, pool, localCartItems);

    const redirectUrl = returnTo ? sanitizeReturnUrl(returnTo) : "/";
    await saveSession(req);
    res.redirect(redirectUrl);
  } catch (err) {
    console.error("Register error:", err.message);
    res.redirect("/auth/register?error=" + encodeURIComponent("Registration failed. Please try again."));
  }
});

/* ===============================
   LOGIN
=============================== */
router.post("/login", authLimiter, async (req, res) => {
  try {
    const login_id = req.body.login_id || req.body.email;
    const password = req.body.password;

    if (!login_id || !password) {
      return res.redirect("/auth/login?error=Please enter email/mobile and password");
    }

    const result = await pool.query("SELECT * FROM users WHERE email = $1 OR phone = $1", [login_id]);
    if (result.rows.length === 0) {
      return res.redirect("/auth/login?error=Invalid email/mobile or password");
    }

    const user = result.rows[0];

    if (user.is_blocked) {
      return res.redirect("/auth/login?error=Your account has been blocked");
    }

    if (!user.password) {
      return res.redirect("/auth/login?error=Please sign in with Google or reset your password");
    }

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      return res.redirect("/auth/login?error=Invalid email/mobile or password");
    }

    const { returnTo } = await establishAuthenticatedSession(req, user);

    // Merge any items added by guest into the user's permanent cart
    const localCartItems = parseLocalCart(req.body.local_cart);
    await mergeGuestCart(req, user.id, pool, localCartItems);

    if (user.role === "admin" || user.role === "staff") {
      await pool.query(
        "INSERT INTO staff_activities (user_id, action, details) VALUES ($1, $2, $3)",
        [
          user.id,
          user.role === "admin" ? "Admin Login" : "Staff Login",
          JSON.stringify({
            role: user.role,
            email: user.email,
            ip: req.ip || null,
            user_agent: req.get("user-agent") || null,
          }),
        ]
      );
    }

    await saveSession(req);

    let redirectUrl = "/";
    if (returnTo) {
      redirectUrl = sanitizeReturnUrl(returnTo);
    } else if (user.role === "admin") {
      redirectUrl = "/admin/dashboard";
    } else if (user.role === "staff") {
      redirectUrl = "/staff/dashboard";
    }

    res.redirect(redirectUrl);
  } catch (err) {
    console.error("Login error:", err.message);
    res.redirect("/auth/login?error=Login failed. Please try again.");
  }
});

/* ===============================
   LOGIN OTP
=============================== */
router.post("/login-otp", authLimiter, async (req, res) => {
  try {
    const phone = String(req.body.phone || "").trim();
    const otp = String(req.body.otp || "").trim();

    if (!phone || !otp) {
      return res.redirect("/auth/login?error=Please enter mobile number and OTP");
    }

    const result = await pool.query("SELECT * FROM users WHERE phone = $1", [phone]);
    if (result.rows.length === 0) {
      return res.redirect("/auth/login?error=No account found with this mobile number");
    }

    const user = result.rows[0];
    if (user.is_blocked) {
      return res.redirect("/auth/login?error=Your account has been blocked");
    }

    // Verify OTP
    try {
      await verifyOTP(phone, otp);
    } catch (otpErr) {
      return res.redirect("/auth/login?error=" + encodeURIComponent(otpErr.message || "Invalid OTP"));
    }

    const { returnTo } = await establishAuthenticatedSession(req, user);

    // Merge any items added by guest into the user's permanent cart
    const localCartItems = parseLocalCart(req.body.local_cart);
    await mergeGuestCart(req, user.id, pool, localCartItems);

    if (user.role === "admin" || user.role === "staff") {
      await pool.query(
        "INSERT INTO staff_activities (user_id, action, details) VALUES ($1, $2, $3)",
        [
          user.id,
          user.role === "admin" ? "Admin Login (OTP)" : "Staff Login (OTP)",
          JSON.stringify({
            role: user.role,
            email: user.email,
            phone: user.phone,
            ip: req.ip || null,
            user_agent: req.get("user-agent") || null,
          }),
        ]
      );
    }

    await saveSession(req);

    let redirectUrl = "/";
    if (returnTo) {
      redirectUrl = sanitizeReturnUrl(returnTo);
    } else if (user.role === "admin") {
      redirectUrl = "/admin/dashboard";
    } else if (user.role === "staff") {
      redirectUrl = "/staff/dashboard";
    }

    res.redirect(redirectUrl);
  } catch (err) {
    console.error("OTP Login error:", err.message);
    res.redirect("/auth/login?error=Login failed. Please try again.");
  }
});

/* ===============================
   LOGOUT
=============================== */
const handleLogout = async (req, res) => {
  try {
    if (req.session && req.session.user && (req.session.user.role === "admin" || req.session.user.role === "staff")) {
      await pool.query(
        "INSERT INTO staff_activities (user_id, action, details) VALUES ($1, $2, $3)",
        [
          req.session.user.id,
          req.session.user.role === "admin" ? "Admin Logout" : "Staff Logout",
          JSON.stringify({
            role: req.session.user.role,
            ip: req.ip || null,
            user_agent: req.get("user-agent") || null,
          }),
        ]
      );
    }
  } catch (err) {
    console.error("Logout activity log error:", err.message);
  }

  req.session.destroy(() => {
    res.clearCookie("token");
    res.redirect("/");
  });
};

router.post("/logout", handleLogout);

/* ===============================
   FORGOT PASSWORD
=============================== */
router.get("/forgot-password", (req, res) => {
  res.render("auth/forgot-password", {
    title: "Forgot Password",
    error: req.query.error || null,
    success: req.query.success || null,
  });
});

router.post("/forgot-password", authLimiter, async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) {
      return res.redirect("/auth/forgot-password?error=Email is required");
    }

    const result = await pool.query(
      "SELECT id, full_name, email, password FROM users WHERE email = $1",
      [email]
    );

    if (result.rows.length === 0) {
      return res.redirect("/auth/forgot-password?success=If this email exists, a reset link has been sent.");
    }

    const user = result.rows[0];
    const baseSecret = process.env.JWT_SECRET;
    if (!baseSecret || !process.env.EMAIL_USER || !process.env.EMAIL_PASS) {
      return res.redirect("/auth/forgot-password?success=Password reset email is temporarily unavailable. Please contact support.");
    }

    const token = jwt.sign(
      { id: user.id, purpose: "reset" },
      `${baseSecret}${user.password}`,
      { expiresIn: "1h" }
    );

    await sendPasswordResetEmail(user.email, user.full_name, token);
    return res.redirect("/auth/forgot-password?success=If this email exists, a reset link has been sent.");
  } catch (err) {
    console.error("Forgot password error:", err.message);
    return res.redirect("/auth/forgot-password?error=Unable to process request right now.");
  }
});

/* ===============================
   RESET PASSWORD
=============================== */
router.get("/reset-password", async (req, res) => {
  try {
    const { token } = req.query;
    if (!token) {
      return res.redirect("/auth/forgot-password?error=Missing reset token");
    }

    const decoded = jwt.decode(token);
    if (!decoded || !decoded.id) {
      return res.redirect("/auth/forgot-password?error=Invalid reset token");
    }

    const userResult = await pool.query("SELECT id, password FROM users WHERE id = $1", [decoded.id]);
    if (userResult.rows.length === 0) {
      return res.redirect("/auth/forgot-password?error=Invalid reset token");
    }

    const baseSecret = process.env.JWT_SECRET;
    if (!baseSecret || !userResult.rows[0].password) {
      return res.redirect("/auth/forgot-password?error=Invalid or expired reset token");
    }

    const secret = `${baseSecret}${userResult.rows[0].password}`;
    jwt.verify(token, secret);

    return res.render("auth/reset-password", {
      title: "Reset Password",
      token,
      error: req.query.error || null,
    });
  } catch (err) {
    return res.redirect("/auth/forgot-password?error=Reset token expired or invalid");
  }
});

router.post("/reset-password", authLimiter, async (req, res) => {
  try {
    const { token, password, confirm_password } = req.body;

    if (!token) return res.redirect("/auth/forgot-password?error=Missing reset token");
    if (!password || password.length < 8) {
      return res.redirect(`/auth/reset-password?token=${encodeURIComponent(token)}&error=Password must be at least 8 characters long`);
    }
    if (password !== confirm_password) {
      return res.redirect(`/auth/reset-password?token=${encodeURIComponent(token)}&error=Passwords do not match`);
    }

    const decoded = jwt.decode(token);
    if (!decoded || !decoded.id) {
      return res.redirect("/auth/forgot-password?error=Invalid reset token");
    }

    const userResult = await pool.query("SELECT id, password FROM users WHERE id = $1", [decoded.id]);
    if (userResult.rows.length === 0) {
      return res.redirect("/auth/forgot-password?error=Invalid reset token");
    }

    const baseSecret = process.env.JWT_SECRET;
    if (!baseSecret || !userResult.rows[0].password) {
      return res.redirect("/auth/forgot-password?error=Invalid or expired reset token");
    }

    const secret = `${baseSecret}${userResult.rows[0].password}`;
    const verified = jwt.verify(token, secret);
    if (!verified || verified.purpose !== "reset") {
      return res.redirect("/auth/forgot-password?error=Invalid reset token");
    }

    const hashedPassword = await bcrypt.hash(password, 12);
    await pool.query("UPDATE users SET password = $1 WHERE id = $2", [hashedPassword, decoded.id]);

    return res.redirect("/auth/login?success=Password reset successful. Please login.");
  } catch (err) {
    return res.redirect("/auth/forgot-password?error=Reset token expired or invalid");
  }
});

/* ===============================
   RESET PASSWORD (OTP)
=============================== */
router.post("/reset-password-otp", authLimiter, async (req, res) => {
  try {
    const phone = String(req.body.phone || "").trim();
    const otp = String(req.body.otp || "").trim();
    const password = req.body.password;
    const confirm_password = req.body.confirm_password;

    if (!phone || !otp || !password || !confirm_password) {
      return res.redirect("/auth/forgot-password?error=Please fill all required fields");
    }
    if (password.length < 8) {
      return res.redirect("/auth/forgot-password?error=Password must be at least 8 characters long");
    }
    if (password !== confirm_password) {
      return res.redirect("/auth/forgot-password?error=Passwords do not match");
    }

    const result = await pool.query("SELECT id FROM users WHERE phone = $1", [phone]);
    if (result.rows.length === 0) {
      return res.redirect("/auth/forgot-password?error=No account found with this mobile number");
    }
    const userId = result.rows[0].id;

    // Verify OTP
    try {
      await verifyOTP(phone, otp);
    } catch (otpErr) {
      return res.redirect("/auth/forgot-password?error=" + encodeURIComponent(otpErr.message || "Invalid OTP"));
    }

    const hashedPassword = await bcrypt.hash(password, 12);
    await pool.query("UPDATE users SET password = $1 WHERE id = $2", [hashedPassword, userId]);

    return res.redirect("/auth/login?success=Password reset successful. Please login.");
  } catch (err) {
    console.error("OTP Reset Password error:", err.message);
    return res.redirect("/auth/forgot-password?error=Failed to reset password. Please try again.");
  }
});

/* ===============================
   EMAIL VERIFICATION
=============================== */
router.get("/verify-email", async (req, res) => {
  try {
    const { token } = req.query;
    if (!token || !process.env.JWT_SECRET) {
      return res.redirect("/auth/login?error=Invalid verification link");
    }

    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    if (!decoded || decoded.purpose !== "verify" || !decoded.id) {
      return res.redirect("/auth/login?error=Invalid verification link");
    }

    await pool.query("UPDATE users SET is_verified = true WHERE id = $1", [decoded.id]);
    return res.redirect("/auth/login?success=Email verified successfully. You can login now.");
  } catch (err) {
    return res.redirect("/auth/login?error=Verification link expired or invalid");
  }
});

router.post("/resend-verification", authLimiter, async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) return res.redirect("/auth/login?error=Email is required");

    const userResult = await pool.query(
      "SELECT id, full_name, email, is_verified FROM users WHERE email = $1",
      [email]
    );

    if (userResult.rows.length === 0) {
      return res.redirect("/auth/login?success=If your email exists, a verification link was sent.");
    }

    const user = userResult.rows[0];
    if (user.is_verified) {
      return res.redirect("/auth/login?success=Your email is already verified.");
    }

    if (!process.env.JWT_SECRET || !process.env.EMAIL_USER || !process.env.EMAIL_PASS) {
      return res.redirect("/auth/login?error=Email service is not configured.");
    }

    const token = jwt.sign(
      { id: user.id, purpose: "verify" },
      process.env.JWT_SECRET,
      { expiresIn: "24h" }
    );

    await sendVerificationEmail(user.email, user.full_name, token);
    return res.redirect("/auth/login?success=Verification email sent.");
  } catch (err) {
    console.error("Resend verification error:", err.message);
    return res.redirect("/auth/login?error=Unable to resend verification email.");
  }
});

/* ===============================
   GOOGLE OAUTH (Modern GIS SDK + google-auth-library)
=============================== */

// Helper to instantiate Google OAuth2Client
function getGoogleAuthClient(redirectUri = "postmessage") {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  if (!clientId) return null;
  return new OAuth2Client(clientId, clientSecret, redirectUri);
}

// POST /auth/google - Called from the custom button popup (code or credential token)
router.post("/google", authLimiter, async (req, res) => {
  try {
    const { code, credential } = req.body;
    const clientId = process.env.GOOGLE_CLIENT_ID;

    if (!clientId || clientId === "your_google_client_id") {
      return res.status(400).json({
        success: false,
        message: "Google Sign-In is not configured yet on the server. Please configure GOOGLE_CLIENT_ID in .env.",
      });
    }

    let payload = null;

    // 1. If authorization code received from google.accounts.oauth2.initCodeClient popup
    if (code) {
      const oauth2Client = getGoogleAuthClient("postmessage");
      const { tokens } = await oauth2Client.getToken(code);
      
      if (!tokens || !tokens.id_token) {
        return res.status(401).json({
          success: false,
          message: "No ID token received from Google.",
        });
      }

      const ticket = await oauth2Client.verifyIdToken({
        idToken: tokens.id_token,
        audience: clientId,
      });
      payload = ticket.getPayload();
    }
    // 2. If direct ID Token / Credential received (e.g., from One Tap)
    else if (credential) {
      const oauth2Client = getGoogleAuthClient();
      const ticket = await oauth2Client.verifyIdToken({
        idToken: credential,
        audience: clientId,
      });
      payload = ticket.getPayload();
    } else {
      return res.status(400).json({
        success: false,
        message: "Missing Google authorization code or token.",
      });
    }

    if (!payload || !payload.email) {
      return res.status(400).json({
        success: false,
        message: "Unable to extract email profile from Google token.",
      });
    }

    const googleId = payload.sub;
    const email = payload.email.toLowerCase().trim();
    const isEmailVerified = payload.email_verified;
    const fullName = payload.name || "Customer";
    const profileImage = payload.picture || null;

    // Security check: Never trust unverified Google emails for automated account linking
    if (!isEmailVerified) {
      return res.status(403).json({
        success: false,
        message: "Your Google email address is unverified.",
      });
    }

    // Find existing user by google_id or email
    const userResult = await pool.query(
      "SELECT * FROM users WHERE google_id = $1 OR email = $2",
      [googleId, email]
    );

    let user;

    if (userResult.rows.length === 0) {
      // Create new user (password is nullable for OAuth accounts)
      const insertResult = await pool.query(
        `INSERT INTO users (full_name, email, google_id, role, is_verified, profile_image)
         VALUES ($1, $2, $3, 'user', true, $4)
         RETURNING *`,
        [fullName, email, googleId, profileImage]
      );
      user = insertResult.rows[0];
    } else {
      user = userResult.rows[0];

      if (user.is_blocked) {
        return res.status(403).json({
          success: false,
          message: "Your account has been suspended. Please contact support.",
        });
      }

      // Link google_id if account was originally created with password
      if (!user.google_id || !user.is_verified || (profileImage && !user.profile_image)) {
        await pool.query(
          `UPDATE users 
           SET google_id = COALESCE(google_id, $1),
               is_verified = true,
               profile_image = COALESCE(profile_image, $2)
           WHERE id = $3`,
          [googleId, profileImage, user.id]
        );
      }
    }

    // Session Fixation Defense: regenerate session ID on privilege transition
    const returnTo = req.session ? req.session.returnTo : null;
    const guestCart = req.session ? req.session.guestCart : null;
    const appliedCouponCode = req.session ? req.session.appliedCouponCode : null;
    const localCartItems = parseLocalCart(req.body.local_cart);

    req.session.regenerate(async (err) => {
      if (err) {
        console.error("Session regeneration error:", err);
        return res.status(500).json({
          success: false,
          message: "Failed to establish secure session.",
        });
      }

      req.session.csrfToken = crypto.randomBytes(32).toString("hex");
      req.session.user = {
        id: user.id,
        name: user.full_name,
        role: user.role || "user",
        profile_image: user.profile_image || profileImage,
      };

      if (guestCart) req.session.guestCart = guestCart;
      if (appliedCouponCode) req.session.appliedCouponCode = appliedCouponCode;
      await mergeGuestCart(req, user.id, pool, localCartItems);

      // Staff or Admin audit log
      if (user.role === "admin" || user.role === "staff") {
        try {
          await pool.query(
            "INSERT INTO staff_activities (user_id, action, details) VALUES ($1, $2, $3)",
            [
              user.id,
              user.role === "admin" ? "Admin Google Login" : "Staff Google Login",
              JSON.stringify({
                role: user.role,
                email: user.email,
                google_id: googleId,
                ip: req.ip || null,
                user_agent: req.get("user-agent") || null,
              }),
            ]
          );
        } catch (logErr) {
          console.warn("Staff activity log error:", logErr.message);
        }
      }

      let redirectUrl = "/";
      if (returnTo) {
        redirectUrl = returnTo;
      } else if (user.role === "admin") {
        redirectUrl = "/admin/dashboard";
      } else if (user.role === "staff") {
        redirectUrl = "/staff/dashboard";
      }

      await saveSession(req);

      return res.status(200).json({
        success: true,
        message: "Successfully signed in with Google.",
        redirectUrl,
      });
    });
  } catch (err) {
    console.error("Google Auth Verification Error:", err);
    return res.status(500).json({
      success: false,
      message: err.message || "Failed to authenticate with Google.",
    });
  }
});

// GET /auth/google - Direct navigation to Google's OAuth consent screen
router.get("/google", async (req, res) => {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  if (!clientId || clientId === "your_google_client_id") {
    return res.redirect("/auth/login?error=" + encodeURIComponent("Google Sign-In is not configured."));
  }
  const callbackUrl = process.env.GOOGLE_CALLBACK_URL || `${req.protocol}://${req.get("host")}/auth/google/callback`;
  const state = crypto.randomBytes(24).toString("hex");
  if (req.session) {
    req.session.oauthState = state;
    await saveSession(req);
  }

  const googleAuthUrl = `https://accounts.google.com/o/oauth2/v2/auth?` +
    `client_id=${encodeURIComponent(clientId)}` +
    `&redirect_uri=${encodeURIComponent(callbackUrl)}` +
    `&response_type=code` +
    `&scope=${encodeURIComponent("openid email profile")}` +
    `&state=${encodeURIComponent(state)}` +
    `&access_type=offline` +
    `&prompt=select_account`;

  return res.redirect(googleAuthUrl);
});

// GET /auth/google/callback - Fallback redirect callback handler
router.get("/google/callback", async (req, res) => {
  try {
    const { code, error, state } = req.query;
    const expectedState = req.session ? req.session.oauthState : null;
    if (req.session) delete req.session.oauthState;

    if (!state || !expectedState || state !== expectedState) {
      return res.redirect("/auth/login?error=" + encodeURIComponent("Invalid OAuth state. Please try again."));
    }
    if (error || !code) {
      return res.redirect("/auth/login?error=" + encodeURIComponent(error || "Google login was cancelled."));
    }

    const clientId = process.env.GOOGLE_CLIENT_ID;
    const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
    const callbackUrl = process.env.GOOGLE_CALLBACK_URL || `${req.protocol}://${req.get("host")}/auth/google/callback`;

    if (!clientId || !clientSecret) {
      return res.redirect("/auth/login?error=" + encodeURIComponent("Google OAuth credentials are not fully configured."));
    }

    const oauth2Client = new OAuth2Client(clientId, clientSecret, callbackUrl);
    const { tokens } = await oauth2Client.getToken(code);

    if (!tokens || !tokens.id_token) {
      return res.redirect("/auth/login?error=" + encodeURIComponent("Failed to retrieve ID token from Google."));
    }

    const ticket = await oauth2Client.verifyIdToken({
      idToken: tokens.id_token,
      audience: clientId,
    });
    const payload = ticket.getPayload();

    if (!payload || !payload.email) {
      return res.redirect("/auth/login?error=" + encodeURIComponent("Could not retrieve email from Google."));
    }
    if (!payload.email_verified) {
      return res.redirect("/auth/login?error=" + encodeURIComponent("Your Google email address is unverified."));
    }

    const googleId = payload.sub;
    const email = payload.email.toLowerCase().trim();
    const fullName = payload.name || "Customer";
    const profileImage = payload.picture || null;

    const userResult = await pool.query(
      "SELECT * FROM users WHERE google_id = $1 OR email = $2",
      [googleId, email]
    );

    let user;

    if (userResult.rows.length === 0) {
      const insertResult = await pool.query(
        `INSERT INTO users (full_name, email, google_id, role, is_verified, profile_image) 
         VALUES ($1, $2, $3, 'user', true, $4) 
         RETURNING *`,
        [fullName, email, googleId, profileImage]
      );
      user = insertResult.rows[0];
    } else {
      user = userResult.rows[0];
      if (user.is_blocked) {
        return res.redirect("/auth/login?error=" + encodeURIComponent("Your account has been blocked."));
      }
      if (!user.google_id || !user.is_verified || (profileImage && !user.profile_image)) {
        await pool.query(
          `UPDATE users 
           SET google_id = COALESCE(google_id, $1), 
               is_verified = true, 
               profile_image = COALESCE(profile_image, $2) 
           WHERE id = $3`,
          [googleId, profileImage, user.id]
        );
      }
    }

    const returnTo = req.session ? req.session.returnTo : null;
    const guestCart = req.session ? req.session.guestCart : null;
    const appliedCouponCode = req.session ? req.session.appliedCouponCode : null;

    req.session.regenerate(async (err) => {
      if (err) {
        console.error("Session regeneration error in callback:", err);
        return res.redirect("/auth/login?error=" + encodeURIComponent("Failed to establish secure session."));
      }
      req.session.csrfToken = crypto.randomBytes(32).toString("hex");
      req.session.user = {
        id: user.id,
        name: user.full_name,
        role: user.role || "user",
        profile_image: user.profile_image || profileImage,
      };

      if (guestCart) req.session.guestCart = guestCart;
      if (appliedCouponCode) req.session.appliedCouponCode = appliedCouponCode;
      await mergeGuestCart(req, user.id, pool);

      let redirectUrl = "/";
      if (returnTo) {
        redirectUrl = sanitizeReturnUrl(returnTo);
      } else if (user.role === "admin") {
        redirectUrl = "/admin/dashboard";
      } else if (user.role === "staff") {
        redirectUrl = "/staff/dashboard";
      }

      await saveSession(req);

      return res.redirect(redirectUrl);
    });
  } catch (err) {
    console.error("Google callback error:", err);
    return res.redirect("/auth/login?error=" + encodeURIComponent("Google login failed. Please try again."));
  }
});

router.use((req, res) => {
  res.status(404).render("errors/404", {
    title: "Page Not Found",
    user: res.locals.user,
  });
});

module.exports = router;

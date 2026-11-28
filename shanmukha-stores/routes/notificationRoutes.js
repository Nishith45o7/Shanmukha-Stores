const express = require("express");
const pool = require("../config/db");

const router = express.Router();

const requireAuth = (req, res, next) => {
  if (!req.session.user) return res.redirect("/auth/login");
  next();
};

const safeBackUrl = (req) => {
  const ref = req.get("referer");
  if (!ref) return "/";
  try {
    const parsed = new URL(ref);
    const host = req.get("host");
    if (host && parsed.host === host && parsed.pathname.startsWith("/")) {
      return parsed.pathname + parsed.search;
    }
  } catch (e) {
    if (ref.startsWith("/") && !ref.startsWith("//")) return ref;
  }
  return "/";
};

router.post("/read/:id", requireAuth, async (req, res) => {
  try {
    await pool.query(
      "UPDATE notifications SET is_read = true WHERE id = $1 AND user_id = $2",
      [req.params.id, req.session.user.id]
    );
    return res.redirect(safeBackUrl(req));
  } catch (err) {
    return res.redirect(safeBackUrl(req));
  }
});

router.post("/read-all", requireAuth, async (req, res) => {
  try {
    await pool.query(
      "UPDATE notifications SET is_read = true WHERE user_id = $1 AND is_read = false",
      [req.session.user.id]
    );
    return res.redirect(safeBackUrl(req));
  } catch (err) {
    return res.redirect(safeBackUrl(req));
  }
});

router.use((req, res) => {
  res.status(404).render("errors/404", {
    title: "Page Not Found",
    user: res.locals.user,
  });
});

module.exports = router;

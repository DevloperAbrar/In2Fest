// Public staff QR check-in page. Plain HTML + a normal form POST (no JavaScript), same style as the member check-in page.
const express = require("express");
const rateLimit = require("express-rate-limit");
const U = require("../gym/gym.utils");
const qr = require("./staff.qr.service");

const CSS = `*{box-sizing:border-box}body{font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:#f1f5f9;margin:0;padding:16px;color:#0f172a}
.card{max-width:440px;margin:12px auto;background:#fff;border-radius:22px;padding:26px 22px;box-shadow:0 4px 24px #0f172a14;text-align:center}
h1{font-size:24px;margin:0 0 6px;line-height:1.25}.sub{color:#64748b;font-size:15px;margin:0 0 18px;line-height:1.5}
label{display:block;text-align:left;font-weight:700;font-size:16px;margin:16px 0 6px}
input{width:100%;font-size:26px;padding:16px;border:2px solid #cbd5e1;border-radius:14px;text-align:center;letter-spacing:2px;text-transform:uppercase}
input:focus{outline:none;border-color:#16a34a}.hint{color:#64748b;font-size:13px;text-align:left;margin:6px 2px 0;line-height:1.5}
.btn{display:block;width:100%;margin-top:20px;background:#16a34a;color:#fff;border:0;border-radius:16px;padding:18px;font-size:20px;font-weight:800;cursor:pointer;text-decoration:none}
.icon{width:84px;height:84px;border-radius:50%;margin:4px auto 14px;display:flex;align-items:center;justify-content:center;font-size:44px;color:#fff}
.ok{background:#16a34a}.warn{background:#f59e0b}.bad{background:#dc2626}.info{background:#2563eb}
.big{font-size:30px;font-weight:800;margin:6px 0}
.err{margin:0 0 6px;padding:12px;border-radius:12px;background:#fef2f2;color:#b91c1c;font-size:15px;font-weight:600}`;

const page = (title, inner) => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${U.esc(title)}</title>
<style>${CSS}</style></head><body><div class="card">${inner}</div></body></html>`;

const send = (res, status, html) =>
  res.status(status).set({ "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex" }).send(html);

const fmtTime = (d) =>
  d ? new Date(d).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit", hour12: true, timeZone: "Asia/Kolkata" }).toUpperCase() : "";

const STATUS_LABEL = { absent: "Leave", half_day: "Half day", paid_leave: "Paid leave", holiday: "Holiday" };

const notFound = (res) =>
  send(res, 404, page("Not found", `<div class="icon bad">!</div><h1>Link not found</h1><p class="sub">This QR code is not valid any more. Please ask your manager for the new one.<br>यह QR अब मान्य नहीं है। कृपया मैनेजर से नया QR लें।</p>`));

function formHtml(action, venue, settings, { error = "", id = "" } = {}) {
  return `<h1>${U.esc(venue.hall_name)}</h1>
<p class="sub">Staff attendance<br>स्टाफ हाज़िरी</p>
${error ? `<p class="err">${U.esc(error)}</p>` : ""}
<form method="POST" action="${U.esc(action)}" autocomplete="off">
<label for="id">Staff ID / स्टाफ आईडी</label>
<input id="id" name="id" type="text" inputmode="text" autocapitalize="characters" autocomplete="off" maxlength="20" placeholder="S001" required value="${U.esc(id)}">
<p class="hint">Example: S001 (or just 1). You can also type your mobile number.<br>उदाहरण: S001 (या सिर्फ़ 1) — या अपना मोबाइल नंबर लिखें।</p>
${settings.require_phone ? `<label for="last4">Last 4 digits of your mobile / मोबाइल के आख़िरी 4 अंक</label>
<input id="last4" name="last4" type="text" inputmode="numeric" autocomplete="off" maxlength="4" placeholder="1234">` : ""}
<button class="btn" type="submit">Mark Attendance<br><span style="font-size:15px;font-weight:600">हाज़िरी लगाएं</span></button>
</form>`;
}

const actionOf = (req) => String(req.originalUrl || "").split("?")[0];

async function formPage(req, res, next) {
  try {
    const gate = await qr.findByToken(req.params.token);
    if (!gate) return notFound(res);
    send(res, 200, page("Staff attendance", formHtml(actionOf(req), gate.venue, gate.settings)));
  } catch (e) { next(e); }
}

async function submit(req, res, next) {
  try {
    const body = req.body || {};
    const out = await qr.checkIn(req.params.token, { id: body.id, last4: body.last4 });
    if (out.code === "not_found") return notFound(res);
    const { venue, settings, staff } = out;
    const biz = U.esc(venue.hall_name);
    const first = staff ? U.esc(U.firstName(staff.name)) : "";
    const result = (status, tone, icon, title, text, extra = "") =>
      send(res, status, page("Attendance", `<div class="icon ${tone}">${icon}</div><h1>${title}</h1><p class="sub">${text}</p>${extra}<p class="sub" style="margin:14px 0 0">${biz}</p>`));

    switch (out.code) {
      case "disabled":
        return result(200, "warn", "!", "QR attendance is off", "Please ask your manager to mark your attendance.<br>कृपया मैनेजर से हाज़िरी लगवाएं।");
      case "closed":
        return result(200, "info", "✓", "Holiday today", `${U.esc(out.reason)}. No need to mark attendance.<br>आज छुट्टी है, हाज़िरी लगाने की ज़रूरत नहीं।`);
      case "bad_id":
      case "no_staff":
        return send(res, 422, page("Staff attendance", formHtml(actionOf(req), venue, settings, {
          error: "We could not find this ID. Please check and try again. / यह आईडी नहीं मिली, कृपया दोबारा जांचें।",
          id: String(body.id || "").slice(0, 20)
        })));
      case "not_started":
        return result(403, "warn", "!", `Hi ${first}`, `Your joining date is <b>${U.esc(U.fmtDate(out.date))}</b>.<br>आपकी जॉइनिंग ${U.esc(U.fmtDate(out.date))} की है।`);
      case "week_off":
        return result(200, "info", "✓", `Hi ${first}`, "Today is your weekly off. No need to mark attendance.<br>आज आपका साप्ताहिक अवकाश है।");
      case "locked":
        return result(200, "warn", "!", `Hi ${first}`,
          `Your attendance for today is already set to <b>${U.esc(STATUS_LABEL[out.status] || "marked")}</b> by your manager. Please contact them to change it.<br>आज की हाज़िरी मैनेजर ने पहले ही लगा दी है।`);
      case "already":
        return result(200, "info", "✓", `Hi ${first}`,
          `Your attendance is already marked${out.at ? ` at <b>${U.esc(fmtTime(out.at))}</b>` : " today"}.<br>आपकी हाज़िरी पहले ही लग चुकी है।`);
      case "ok":
        return result(200, "ok", "✓", `Welcome, ${first}!`, "Attendance marked<br>आपकी हाज़िरी लग गई",
          `<div class="big">${U.esc(fmtTime(out.at))}</div><p class="sub" style="margin:0 0 10px">${U.esc(U.fmtDate(U.todayIST()))}</p>`);
      default:
        return notFound(res);
    }
  } catch (e) { next(e); }
}

const tooMany = (req, res) =>
  send(res, 429, page("Please wait", `<div class="icon warn">!</div><h1>Too many tries</h1><p class="sub">Please wait a few minutes and try again.<br>कृपया कुछ मिनट बाद दोबारा कोशिश करें।</p>`));

const getLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 600, standardHeaders: true, legacyHeaders: false, handler: tooMany });
// Only FAILED tries count (wrong ID...), so normal check-ins on one WiFi are never blocked.
const postLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 40, skipSuccessfulRequests: true, standardHeaders: true, legacyHeaders: false, handler: tooMany });

const router = express.Router();
router.get("/:token", getLimiter, formPage);
router.post("/:token", postLimiter, submit);

module.exports = router;
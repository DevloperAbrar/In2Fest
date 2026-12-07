// Staff QR attendance: one QR per business. Staff scan it, type their Staff ID and the day is marked present.
const QRCode = require("qrcode");
const PDFDocument = require("pdfkit");
const { Venue } = require("../../database/models");
const { AppError } = require("../../middleware/error.middleware");
const U = require("../gym/gym.utils");
const { gymIdentity } = require("../gym/gym.brand");
const { GymStaff, GymStaffAttendance, GymStaffQrSettings } = require("./staff.models");
const K = require("./staff.calc");

const realDate = (v) => U.isYmd(v) && U.addDays(v, 0) === v;

/* ===================== settings ===================== */
async function getSettings(venueId) {
  const [s] = await GymStaffQrSettings.findOrCreate({ where: { venue_id: venueId }, defaults: { venue_id: venueId, qr_token: U.token() } });
  return s;
}
const checkinUrl = (s) => `${U.publicApiBase()}/public/gym/staff-checkin/${s.qr_token}`;

const presentSettings = (s) => ({
  qr_enabled: !!s.qr_enabled,
  require_phone: !!s.require_phone,
  auto_absent: !!s.auto_absent,
  auto_absent_from: s.auto_absent_from || null,
  holidays: Array.isArray(s.holidays) ? s.holidays : [],
  checkin_url: checkinUrl(s)
});

async function publicSettings(venueId) {
  return presentSettings(await getSettings(venueId));
}

async function updateSettings(venueId, b = {}) {
  const s = await getSettings(venueId);
  const up = {};
  if (b.qr_enabled !== undefined) up.qr_enabled = !!b.qr_enabled;
  if (b.require_phone !== undefined) up.require_phone = !!b.require_phone;
  if (b.holidays !== undefined) {
    if (!Array.isArray(b.holidays) || b.holidays.length > 200) throw new AppError("Too many holidays", 400);
    const seen = new Map();
    for (const h of b.holidays) {
      const d = h ? String(h.date || "") : "";
      if (!realDate(d)) throw new AppError("A holiday date is invalid", 400);
      seen.set(d, { date: d, name: String((h && h.name) || "").trim().slice(0, 60) });
    }
    up.holidays = [...seen.values()].sort((a, c) => a.date.localeCompare(c.date));
  }
  if (b.auto_absent !== undefined) {
    const on = !!b.auto_absent;
    up.auto_absent = on;
    // Judging starts tomorrow, so staff have time to see the poster. Turning it off clears the start day.
    if (on && (!s.auto_absent || !s.auto_absent_from)) up.auto_absent_from = U.addDays(U.todayIST(), 1);
    if (!on) up.auto_absent_from = null;
  }
  const qrOn = up.qr_enabled !== undefined ? up.qr_enabled : s.qr_enabled;
  const autoOn = up.auto_absent !== undefined ? up.auto_absent : s.auto_absent;
  if (autoOn && !qrOn) throw new AppError("Turn QR attendance ON to use automatic leave", 400);
  if (Object.keys(up).length) await s.update(up);
  return presentSettings(s);
}

async function regenerateQr(venueId) {
  const s = await getSettings(venueId);
  await s.update({ qr_token: U.token() });
  return presentSettings(s);
}

/* ===================== QR image + poster ===================== */
async function qrPng(venueId) {
  const s = await getSettings(venueId);
  return QRCode.toBuffer(checkinUrl(s), { width: 900, margin: 2, errorCorrectionLevel: "M" });
}

async function posterPdf(venue, res) {
  const s = await getSettings(venue.id);
  const url = checkinUrl(s);
  const [png, id] = await Promise.all([
    QRCode.toBuffer(url, { width: 900, margin: 1, errorCorrectionLevel: "M" }),
    gymIdentity(venue)
  ]);
  const doc = new PDFDocument({ size: "A4", margin: 0, info: { Title: `Staff attendance QR - ${id.name}`, Author: id.name } });
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", 'attachment; filename="staff-attendance-qr-poster.pdf"');
  doc.pipe(res);
  const W = doc.page.width;

  doc.rect(0, 0, W, 170).fill("#0b1b3a");
  let nameX = 40;
  let nameW = W - 80;
  if (id.logo) {
    try {
      doc.save().roundedRect(40, 45, 80, 80, 14).fill("#ffffff").restore();
      doc.image(id.logo, 46, 51, { fit: [68, 68], align: "center", valign: "center" });
      nameX = 140;
      nameW = W - 180;
    } catch (e) { nameX = 40; nameW = W - 80; }
  }
  const name = String(id.name || "Your Business");
  doc.fillColor("#ffffff").font("Helvetica-Bold").fontSize(name.length > 26 ? 26 : 34)
    .text(name, nameX, 62, { width: nameW, height: 70, ellipsis: true, align: nameX === 40 ? "center" : "left" });

  doc.fillColor("#0f172a").font("Helvetica-Bold").fontSize(28).text("STAFF: SCAN TO MARK ATTENDANCE", 40, 200, { width: W - 80, align: "center" });
  doc.fillColor("#475569").font("Helvetica").fontSize(15).text("Staff hazri lagane ke liye scan karein", 40, 240, { width: W - 80, align: "center" });

  const size = 320;
  const qx = (W - size) / 2;
  const qy = 285;
  doc.roundedRect(qx - 18, qy - 18, size + 36, size + 36, 20).lineWidth(3).strokeColor("#0b1b3a").stroke();
  doc.image(png, qx, qy, { width: size, height: size });

  const steps = [
    ["1", "Open your phone camera and scan this QR code"],
    ["2", "Type your Staff ID (example: S001)"],
    ["3", "Type last 4 digits of your mobile, tap  MARK ATTENDANCE"]
  ];
  let y = qy + size + 45;
  steps.forEach(([n, t]) => {
    doc.circle(90, y + 11, 15).fill("#16a34a");
    doc.fillColor("#ffffff").font("Helvetica-Bold").fontSize(16).text(n, 75, y + 5, { width: 30, align: "center" });
    doc.fillColor("#0f172a").font("Helvetica").fontSize(17).text(t, 125, y + 3, { width: W - 170 });
    y += 40;
  });
  doc.fillColor("#94a3b8").font("Helvetica").fontSize(9).text(url, 40, 805, { width: W - 80, align: "center" });
  doc.end();
}

/* ===================== public QR check-in ===================== */
async function findByToken(token) {
  if (!token || !/^[A-Za-z0-9_-]{10,60}$/.test(String(token))) return null;
  const settings = await GymStaffQrSettings.findOne({ where: { qr_token: String(token) } });
  const venue = settings ? await Venue.findOne({ where: { id: settings.venue_id, is_active: true } }) : null;
  return settings && venue ? { settings, venue } : null;
}

// "S001", "s1", "1" => staff code. 10-digit mobile => phone.
function normalizeId(raw) {
  const s = String(raw || "").replace(/[\s\-+]/g, "").toUpperCase();
  const digits = s.replace(/\D/g, "");
  if (/^\d+$/.test(s)) {
    if (digits.length === 10) return { phone: digits };
    if (digits.length === 12 && digits.startsWith("91")) return { phone: digits.slice(2) };
    if (digits.length === 11 && digits.startsWith("0")) return { phone: digits.slice(1) };
  }
  const m = s.match(/^S?(\d{1,6})$/);
  return m ? { code: `S${String(Number(m[1])).padStart(3, "0")}` } : null;
}

// Returns { code, ... }. code: not_found | disabled | closed | bad_id | no_staff | not_started | week_off | locked | already | ok
async function checkIn(token, input) {
  const gate = await findByToken(token);
  if (!gate) return { code: "not_found" };
  const { settings, venue } = gate;
  const base = { venue, settings };
  if (!settings.qr_enabled) return { ...base, code: "disabled" };
  const today = U.todayIST();
  const hol = (Array.isArray(settings.holidays) ? settings.holidays : []).find((h) => h && h.date === today);
  if (hol) return { ...base, code: "closed", reason: hol.name || "Holiday" };

  const key = normalizeId(input && input.id);
  if (!key) return { ...base, code: "bad_id" };
  const where = { venue_id: venue.id, is_active: true };
  if (key.phone) where.phone = key.phone; else where.staff_code = key.code;
  const staff = await GymStaff.findOne({ where });
  if (!staff) return { ...base, code: "no_staff" };
  if (settings.require_phone && !key.phone) {
    const last4 = String((input && input.last4) || "").replace(/\D/g, "");
    if (last4.length !== 4 || !String(staff.phone).endsWith(last4)) return { ...base, code: "no_staff" }; // same answer, reveals nothing
  }
  if (staff.left_date && String(staff.left_date) < today) return { ...base, code: "no_staff" };
  if (String(staff.joining_date) > today) return { ...base, code: "not_started", staff, date: staff.joining_date };
  if ((staff.weekly_off_days || []).includes(K.weekday(today))) return { ...base, code: "week_off", staff };

  const where2 = { venue_id: venue.id, staff_id: staff.id, date: today };
  const now = new Date();
  let row = await GymStaffAttendance.findOne({ where: where2 });
  if (row) {
    if (row.status === "present") return { ...base, code: "already", staff, at: row.check_in_at };
    // Leave / half day / paid leave / holiday set by the owner is never overwritten by a scan.
    return { ...base, code: "locked", staff, status: row.status };
  }
  try {
    await GymStaffAttendance.create({ ...where2, status: "present", check_in_at: now, source: "qr", marked_by: "QR scan" });
  } catch (e) {
    if (e.name !== "SequelizeUniqueConstraintError") throw e;
    row = await GymStaffAttendance.findOne({ where: where2 }); // scanned twice at the same moment
    return { ...base, code: row && row.status === "present" ? "already" : "locked", staff, at: row ? row.check_in_at : null, status: row ? row.status : null };
  }
  return { ...base, code: "ok", staff, at: now };
}

module.exports = { getSettings, publicSettings, updateSettings, regenerateQr, qrPng, posterPdf, findByToken, checkIn };
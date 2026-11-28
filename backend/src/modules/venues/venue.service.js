const { sanitizeSecondaryCategories } = require("../../utils/sanitizeSecondaryCategories");
const { Op } = require("sequelize");
const { Venue, Subscription, Plan, User, ServiceItem } = require("../../database/models");
const { calculateCompletion } = require("../marketplace-profile/marketplaceProfile.service");
const { buildDefaultSections, normalizeSections } = require("../../utils/pageSections");
const { SECTION_TYPES } = require("../../config/sectionLibrary");
const { AppError } = require("../../middleware/error.middleware");
const { uploadToR2 } = require("../../middleware/upload.middleware");
const sharp = require("sharp");
const { createFreeSubscription, createSubscription, adminAssignPlan } = require("../subscriptions/subscription.service");
const { sanitizeBusinessHours, sanitizeServices, sanitizeNavConfig } = require("../../utils/venueContentSanitizer");
const otherBiz = require("../../config/otherBusinessTaxonomy");
const { getBusinessTypeKey: bizTypeKey } = require("../../config/businessTypes");
const { activeAddonKeys } = require("../addons/addon.access");
const { normalizeCityName } = require("../../utils/normalizeCity");

function slugify(text) {
  return text
    .toString()
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)+/g, "");
}

async function generateUniqueSubdomain(hallName) {
  let base = slugify(hallName) || "venue";
  let subdomain = base;
  let counter = 1;

  while (await Venue.findOne({ where: { subdomain } })) {
    subdomain = `${base}-${counter}`;
    counter++;
  }

  return subdomain;
}

async function compressBuffer(buffer, mimetype, options = {}) {
  const { maxWidth = 1600, quality = 75 } = options;

  let pipeline = sharp(buffer).resize({ width: maxWidth, withoutEnlargement: true });

  if (mimetype === "image/png") {
    pipeline = pipeline.png({ quality, compressionLevel: 8 });
  } else if (mimetype === "image/webp") {
    pipeline = pipeline.webp({ quality });
  } else {
    pipeline = pipeline.jpeg({ quality, mozjpeg: true });
  }

  return pipeline.toBuffer();
}

/**
 * Gives a new venue its starting subscription.
 * - Free plan (or no plan chosen): subscription is created right away.
 * - Paid plan WITH trial days (for example 5): the trial starts right away, no payment yet.
 *   The vendor pays from Settings > Subscription before the trial ends.
 * - Paid plan with no trial: nothing is created here. The subscription is created only after
 *   Cashfree confirms payment (payment.controller.verifyPayment).
 */
async function assignInitialSubscription(venueId, planId, billingCycle) {
  if (planId) {
    const plan = await Plan.findByPk(planId);
    if (!plan || !plan.is_active) throw new AppError("Plan not found", 404);
    if (Number(plan.monthly_price) > 0) {
      if (Number(plan.trial_days) > 0) {
        return createSubscription(venueId, plan.id, { billingCycle });
      }
      return null;
    }
  }
  return createFreeSubscription(venueId, planId || null);
}

/**
 * Self-heal: a venue with no subscription gets the free plan, so its owner
 * always gets the features of the plan they picked. verifyPayment switches an
 * existing subscription to a paid plan, so this never blocks a later upgrade.
 * Fixes accounts already broken by the missing-subscription bug.
 */
async function ensureSubscription(venue) {
  if (venue.subscription) return venue;

  try {
    await createFreeSubscription(venue.id);
  } catch (err) {
    console.error("[VENUE] Could not auto-assign free subscription:", err.message);
  }

  const subscription = await Subscription.findOne({
    where: { venue_id: venue.id },
    include: [{ model: Plan, as: "plan" }]
  });
  if (subscription) {
    venue.subscription = subscription;
    venue.setDataValue("subscription", subscription);
  }
  return venue;
}

async function createVenue(payload) {
  const existingVenue = await Venue.findOne({ where: { owner_id: payload.owner_id } });
  if (existingVenue) {
    const existingSub = await Subscription.findOne({ where: { venue_id: existingVenue.id } });
    if (existingSub) {
      throw new AppError("You already have a business profile. Only one profile is allowed per account.", 409);
    }
    // Venue exists but has no subscription (earlier attempt failed or payment was abandoned).
    // Free plan: create the subscription now. Paid plan: frontend resumes payment.
    await assignInitialSubscription(existingVenue.id, payload.plan_id, payload.billing_cycle);
    return existingVenue;
  }

  const subdomain = await generateUniqueSubdomain(payload.hall_name);

  const secondaryCategories = await sanitizeSecondaryCategories(payload.secondary_categories, payload.business_category);

  const venueTypes =
    Array.isArray(payload.venue_type) && payload.venue_type.length > 0
      ? payload.venue_type
      : Array.from(new Set([payload.business_category, ...secondaryCategories].filter(Boolean)));

  const venue = await Venue.create({
    owner_id: payload.owner_id,
    hall_name: payload.hall_name,
    subdomain,
    owner_name: payload.owner_name,
    phone: payload.phone,
    city: payload.city ? normalizeCityName(payload.city) : payload.city,
    address: payload.address,
    google_maps_link: payload.google_maps_link,
    capacity: payload.capacity,
    venue_type: venueTypes,
    business_category: payload.business_category,
    secondary_categories: secondaryCategories,
    primary_locality: payload.primary_locality,
    team_size: payload.team_size,
    starting_price: payload.starting_price,
    is_live: true,
    is_active: true
  });

  venue.page_sections = buildDefaultSections(payload.business_category);
  await venue.save();

  await assignInitialSubscription(venue.id, payload.plan_id, payload.billing_cycle);

  // Apply referral if code was sent from frontend (stored in localStorage)
  if (payload.referral_code) {
    const ownerUser = await User.findByPk(payload.owner_id);
    const referralService = require("../referrals/referral.service");
    await referralService.applyReferralAtSignup(venue, payload.referral_code, ownerUser);
  }

  return venue;
}

/**
 * Finds an existing venue_owner account by email, or creates a new one.
 * No password_hash and no google_id are set  - the account sits "unclaimed"
 * until the real vendor signs in with Google using this same email, at
 * which point google.strategy.js links it automatically (it already looks
 * up by email when google_id isn't found).
 */
async function findOrCreateOwnerByEmail(email, name) {
  const normalizedEmail = String(email).toLowerCase().trim();
  let user = await User.findOne({ where: { email: normalizedEmail } });

  if (user) {
    if (user.role !== "venue_owner") {
      throw new AppError("This email is already registered as a different type of account.", 409);
    }
    if (!user.is_active) {
      throw new AppError("This email belongs to a deactivated account.", 409);
    }
    return user;
  }

  return User.create({
    name: name && name.trim() ? name.trim() : normalizedEmail.split("@")[0],
    email: normalizedEmail,
    role: "venue_owner"
  });
}

/**
 * Super-admin creates a vendor + venue on the vendor's behalf, using only
 * the vendor's email  - no password/Google login needed from the vendor at
 * this point. Reuses the normal createVenue() so the resulting venue is
 * identical (subdomain, default sections, free trial subscription) to one
 * a vendor would have made themselves.
 *
 * Idempotent by email: if this vendor already has a venue (an earlier admin
 * submission succeeded, or the vendor already signed up on their own),
 * this does NOT error out  - it just hands back their existing venue so
 * "Add Vendor" behaves like "Open vendor" instead of dead-ending.
 */
async function adminCreateVenue(payload, adminUser = null) {
  const {
    owner_email,
    owner_name,
    plan_id,
    billing_cycle,
    payment_received,
    payment_method,
    payment_amount,
    payment_notes,
    ...venuePayload
  } = payload;

  if (!owner_email) {
    throw new AppError("Vendor email is required", 400);
  }
  if (!venuePayload.hall_name) {
    throw new AppError("Business/venue name is required", 400);
  }

  // Validate the plan first so we never create a half-set-up vendor.
  if (plan_id) {
    const plan = await Plan.findByPk(plan_id);
    // Admin can pick hidden plans too (custom deals).
    if (!plan) throw new AppError("Selected plan not found", 404);
  }

  const owner = await findOrCreateOwnerByEmail(owner_email, owner_name);

  const applyPlan = async (venueId) => {
    if (!plan_id) return null;
    return adminAssignPlan(venueId, plan_id, {
      billingCycle: billing_cycle,
      paymentReceived: payment_received === true,
      paymentMethod: payment_method,
      amount: payment_amount,
      notes: payment_notes,
      adminId: adminUser ? adminUser.id : null
    });
  };

  const existingVenue = await Venue.findOne({ where: { owner_id: owner.id } });
  if (existingVenue) {
    const subscription = await applyPlan(existingVenue.id);
    return {
      venue: existingVenue,
      owner: { id: owner.id, name: owner.name, email: owner.email },
      subscription,
      already_existed: true
    };
  }

  const venue = await createVenue({
    ...venuePayload,
    plan_id,
    owner_name: owner_name || venuePayload.owner_name,
    owner_id: owner.id
  });

  const subscription = await applyPlan(venue.id);

  return {
    venue,
    owner: { id: owner.id, name: owner.name, email: owner.email },
    subscription,
    already_existed: false
  };
}

/**
 * Issues a short-lived access token for the venue's owner so a super_admin
 * can open the vendor dashboard exactly as the vendor would see it, without
 * ever having (or needing) the vendor's password.
 */
async function impersonateVenueOwner(venueId, adminUser) {
  const venue = await Venue.findByPk(venueId, {
    include: [{ model: User, as: "owner" }]
  });
  if (!venue) throw new AppError("Venue not found", 404);

  const owner = venue.owner;
  if (!owner) throw new AppError("This venue has no owner account", 404);
  if (!owner.is_active) throw new AppError("This vendor's account is deactivated", 403);

  const { generateImpersonationToken } = require("../auth/jwt.service");
  const accessToken = generateImpersonationToken(owner, adminUser.id);

  // Lightweight audit trail  - who impersonated whom, and when.
  console.log(
    `[IMPERSONATION] admin=${adminUser.email} (${adminUser.id}) -> owner=${owner.email} (${owner.id}) venue=${venue.id} at=${new Date().toISOString()}`
  );

  return {
    accessToken,
    venue: { id: venue.id, hall_name: venue.hall_name },
    owner: { id: owner.id, name: owner.name, email: owner.email }
  };
}

async function getVenueById(venueId) {
  const venue = await Venue.findByPk(venueId, {
    include: [
      { model: Subscription, as: "subscription", include: [{ model: Plan, as: "plan" }] },
      { model: User, as: "owner", attributes: ["id", "email"] }
    ]
  });

  if (!venue) throw new AppError("Venue not found", 404);

  await ensureSubscription(venue);

  // Self-heal stale checklist data (only writes if something changed)
  await recalculateSetupChecklist(venue);

  const { percentage, missing_fields } = calculateCompletion(venue);
  venue.setDataValue("marketplace_completion", { percentage, missing_fields });
  venue.setDataValue("page_sections", normalizeSections(venue));
  // Add-ons the vendor has right now (frontend adds them to the plan's features).
  venue.setDataValue("active_addons", await activeAddonKeys(venue.id));

  return venue;
}

async function getVenuesByOwner(ownerId) {
  const venues = await Venue.findAll({
    where: { owner_id: ownerId },
    include: [
      { model: Subscription, as: "subscription", include: [{ model: Plan, as: "plan" }] }
    ]
  });

  for (const venue of venues) {
    await ensureSubscription(venue);
    // Self-heal stale checklist data (only writes if something changed)
    await recalculateSetupChecklist(venue);
    venue.setDataValue("page_sections", normalizeSections(venue));
    venue.setDataValue("active_addons", await activeAddonKeys(venue.id));
  }
  return venues;
}

/**
 * Super Admin edit of a vendor's core details: business name, owner name, phone, city,
 * main category and the owner's LOGIN EMAIL. The subdomain never changes, so the website link stays the same.
 * When the main category changes, the vendor's own data (members, products, website sections,
 * labels they typed themselves) is NOT touched; only the category-driven behaviour changes.
 *
 * Changing the email only changes the email on the SAME user row (same id), so every venue, plan,
 * payment, client and booking stays attached. The old Google link is removed and all sessions
 * issued before the change are invalidated, so the old email can no longer reach this vendor's data.
 */
async function adminUpdateVenue(venueId, updates = {}, adminUser = null) {
  const { City, Category } = require("../../database/models");
  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

  const venue = await Venue.findByPk(venueId);
  if (!venue) throw new AppError("Venue not found", 404);

  const patch = {};

  if (updates.hall_name !== undefined) {
    const name = String(updates.hall_name || "").trim();
    if (name.length < 2 || name.length > 150) {
      throw new AppError("Business name must be 2 to 150 characters", 400);
    }
    patch.hall_name = name;
  }

  if (updates.owner_name !== undefined) {
    const owner = String(updates.owner_name || "").trim();
    if (owner.length < 2 || owner.length > 100) {
      throw new AppError("Owner name must be 2 to 100 characters", 400);
    }
    patch.owner_name = owner;
  }

  if (updates.phone !== undefined) {
    const raw = String(updates.phone || "").trim();
    const digits = raw.replace(/\D/g, "");
    if (digits.length < 10 || digits.length > 13) {
      throw new AppError("Enter a valid phone number (10 to 13 digits)", 400);
    }
    patch.phone = raw;
  }

  if (updates.city !== undefined) {
    const cityName = String(updates.city || "").trim();
    if (!cityName) throw new AppError("City is required", 400);
    // Must be a city from the cities list, otherwise the vendor would vanish from the marketplace.
    const escaped = cityName.replace(/[\\%_]/g, "\\$&");
    const city = await City.findOne({ where: { name: { [Op.iLike]: escaped } } });
    if (!city) throw new AppError(`"${cityName}" is not in the cities list. Add the city first.`, 400);
    patch.city = city.name;
  }

  let categoryChange = null;
  if (updates.business_category !== undefined) {
    const slug = String(updates.business_category || "").trim();
    if (!slug) throw new AppError("Category is required", 400);

    const category = await Category.findOne({ where: { slug, active: true }, attributes: ["slug", "name"] });
    if (!category) throw new AppError("Selected category was not found or is not active", 400);

    const oldSlug = venue.business_category;
    if (slug !== oldSlug) {
      patch.business_category = slug;

      // The auto-filled venue type (old category slug) follows the new category.
      // Labels the vendor typed themselves (for example "sport academy") are left alone.
      const storedTypes = venue.getDataValue("venue_type");
      if (Array.isArray(storedTypes) && storedTypes.length > 0) {
        patch.venue_type = Array.from(new Set(storedTypes.map((t) => (t === oldSlug ? slug : t))));
      }

      // The new main category can not also be an extra category.
      const secondary = Array.isArray(venue.secondary_categories) ? venue.secondary_categories : [];
      patch.secondary_categories = secondary.filter((s) => s !== slug);

      categoryChange = { from: oldSlug, to: slug };
    }
  }

  // ---- Owner login email ----
  // Only acts when an email is sent AND it really differs from the current one.
  let emailChange = null;
  if (updates.owner_email !== undefined) {
    const newEmail = String(updates.owner_email || "").trim().toLowerCase();
    if (!newEmail) throw new AppError("Email is required", 400);
    if (newEmail.length > 254 || !EMAIL_RE.test(newEmail)) {
      throw new AppError("Enter a valid email address", 400);
    }

    const ownerUser = await User.findByPk(venue.owner_id);
    if (!ownerUser) throw new AppError("This venue has no owner account", 404);
    if (ownerUser.role !== "venue_owner") {
      throw new AppError("Only a vendor's email can be changed here", 400);
    }

    if (String(ownerUser.email || "").trim().toLowerCase() !== newEmail) {
      // Case-insensitive check, so "A@x.com" and "a@x.com" can never become two accounts.
      const escapedEmail = newEmail.replace(/[\\%_]/g, "\\$&");
      const clash = await User.findOne({
        where: { email: { [Op.iLike]: escapedEmail }, id: { [Op.ne]: ownerUser.id } },
        attributes: ["id"]
      });
      if (clash) {
        throw new AppError("This email is already registered with another account.", 409);
      }
      emailChange = { ownerUser, from: ownerUser.email, to: newEmail };
    }
  }

  if (Object.keys(patch).length === 0 && !emailChange) return venue;

  if (emailChange) {
    // One transaction: either the email change AND the other edits all save, or nothing changes.
    try {
      await Venue.sequelize.transaction(async (t) => {
        await emailChange.ownerUser.update(
          {
            email: emailChange.to,
            google_id: null, // old Google account can no longer log in as this vendor
            sessions_valid_after: new Date() // every older login / refresh token stops working
          },
          { transaction: t }
        );
        if (Object.keys(patch).length > 0) {
          await venue.update(patch, { transaction: t });
        }
      });
    } catch (err) {
      if (err && err.name === "SequelizeUniqueConstraintError") {
        throw new AppError("This email is already registered with another account.", 409);
      }
      throw err;
    }

    console.log(
      `[ADMIN-EDIT] ${adminUser ? adminUser.email : "admin"} changed login email of venue=${venue.id} ` +
      `owner=${emailChange.ownerUser.id} ${emailChange.from} -> ${emailChange.to} at=${new Date().toISOString()}`
    );
  } else {
    await venue.update(patch);
  }

  if (categoryChange) {
    // Marketplace pages are cached per category; the change shows up as the cache expires.
    console.log(
      `[ADMIN-EDIT] ${adminUser ? adminUser.email : "admin"} changed category of venue=${venue.id} ` +
      `${categoryChange.from} -> ${categoryChange.to} at=${new Date().toISOString()}`
    );
  }

  await recalculateSetupChecklist(venue);
  return getVenueById(venue.id);
}

async function updateVenue(venueId, ownerId, updates) {
  const venue = await Venue.findOne({ where: { id: venueId, owner_id: ownerId } });
  if (!venue) throw new AppError("Venue not found or access denied", 404);

  // NOTE: "services", "business_hours", "nav_config", "show_availability" and
  // "show_slots_packages" are handled separately below so they get validated.
  const allowedFields = [
    "hall_name", "owner_name", "phone", "city", "address", "google_maps_link",
    "capacity", "venue_type", "business_category", "secondary_categories",
    "primary_locality", "team_size", "starting_price", "about_text",
    "gst_enabled", "gst_number", "upi_id", "bank_details", "page_sections",
    "gallery", "custom_domain", "whatsapp_token", "whatsapp_phone_number_id",
    "lead_notify_email", "lead_notify_whatsapp", "primary_color",
    "hero_heading", "hero_subheading",
    "meta_title", "meta_description",
    // Website builder fields (dropped by mistake in the R2 update commit)
    "template_id", "theme_color", "hero_button_text",
    "about_highlights", "testimonials", "show_pricing_section"
  ];

  if (updates.secondary_categories !== undefined) {
    const primaryCategory = updates.business_category !== undefined ? updates.business_category : venue.business_category;
    updates.secondary_categories = await sanitizeSecondaryCategories(updates.secondary_categories, primaryCategory);
  }

  allowedFields.forEach((field) => {
    if (updates[field] !== undefined) venue[field] = updates[field];
  });

  // Always store the city in one consistent format ("Bhopal", never "bhopal" / "BHOPAL")
  if (updates.city !== undefined && updates.city) {
    venue.city = normalizeCityName(updates.city);
  }

  if (updates.services !== undefined) {
    venue.services = sanitizeServices(updates.services);
  }

  if (updates.business_hours !== undefined) {
    venue.business_hours = sanitizeBusinessHours(updates.business_hours);
  }

  if (updates.nav_config !== undefined) {
    venue.nav_config = sanitizeNavConfig(updates.nav_config);
  }

  ["show_availability", "show_slots_packages"].forEach((field) => {
    if (updates[field] !== undefined) {
      venue[field] = updates[field] === true || updates[field] === "true";
    }
  });

  if (updates.page_sections !== undefined) {
    venue.page_sections = normalizeSections(venue);
  }

  const locationChanged = ["google_maps_link", "address", "city", "primary_locality"].some((f) => updates[f] !== undefined);

  await venue.save();
  await recalculateSetupChecklist(venue);
  // The map location is refreshed in the background. It never delays or fails the save.
  if (locationChanged) require("../discovery/geo.service").refreshVenue(venue.id).catch(() => {});
  return venue;
}

async function uploadHeroImage(venueId, ownerId, file) {
  const venue = await Venue.findOne({ where: { id: venueId, owner_id: ownerId } });
  if (!venue) throw new AppError("Venue not found or access denied", 404);

  const compressed = await compressBuffer(file.buffer, file.mimetype, { maxWidth: 1920, quality: 78 });

  const url = await uploadToR2(compressed, file.originalname, "venues", file.mimetype);
  if (!url) throw new AppError("Storage not configured. Please set R2 credentials.", 500);

  venue.hero_image_url = url;
  await venue.save();
  await recalculateSetupChecklist(venue);
  return venue;
}

async function addGalleryImages(venueId, ownerId, files) {
  const venue = await Venue.findOne({ where: { id: venueId, owner_id: ownerId } });
  if (!venue) throw new AppError("Venue not found or access denied", 404);

  const existing = venue.gallery || [];
  if (existing.length + files.length > 20) {
    throw new AppError("Gallery limit is 20 photos", 400);
  }

  const newImages = await Promise.all(
    files.map(async (file, idx) => {
      const compressed = await compressBuffer(file.buffer, file.mimetype, { maxWidth: 1600, quality: 72 });
      const url = await uploadToR2(compressed, file.originalname, "gallery", file.mimetype);
      if (!url) throw new AppError("Storage not configured. Please set R2 credentials.", 500);
      return {
        id: `${Date.now()}-${idx}`,
        url,
        category: null,
        order: existing.length + idx
      };
    })
  );

  venue.gallery = [...existing, ...newImages];
  await venue.save();
  await recalculateSetupChecklist(venue);
  return venue;
}

async function deleteGalleryImage(venueId, ownerId, imageId) {
  const venue = await Venue.findOne({ where: { id: venueId, owner_id: ownerId } });
  if (!venue) throw new AppError("Venue not found or access denied", 404);

  const existing = venue.gallery || [];
  const filtered = existing.filter((img) => String(img.id) !== String(imageId));

  if (filtered.length === existing.length) {
    throw new AppError("Image not found in gallery", 404);
  }

  venue.gallery = filtered;
  await venue.save();
  await recalculateSetupChecklist(venue);
  return venue;
}

async function uploadSectionImage(venueId, ownerId, file) {
  const venue = await Venue.findOne({ where: { id: venueId, owner_id: ownerId } });
  if (!venue) throw new AppError("Venue not found or access denied", 404);

  const compressed = await compressBuffer(file.buffer, file.mimetype, { maxWidth: 1200, quality: 75 });
  const url = await uploadToR2(compressed, file.originalname, "venues", file.mimetype);
  if (!url) throw new AppError("Storage not configured. Please set R2 credentials.", 500);

  return { url };
}

// async function getPublicVenueBySubdomain(subdomain) {
//   const venue = await Venue.findOne({
//     where: {
//       subdomain,
//       is_active: true
//       // is_live check removed for dev; add back in production
//     }
//   });

//   if (!venue) {
//     throw new AppError("Venue not found", 404);
//   }

//   venue.setDataValue("page_sections", normalizeSections(venue));
//   return venue;
// }

/**
 * The branded public website (subdomain site) is a paid feature: only venues
 * whose plan includes "website_builder" get one. Marketplace-only vendors are
 * listed on the marketplace but have no website of their own.
 * Looked up separately so plan/price data is never attached to the public payload.
 */
async function venueHasWebsiteFeature(venueId) {
  const subscription = await Subscription.findOne({
    where: { venue_id: venueId },
    include: [{ model: Plan, as: "plan" }]
  });
  const features = subscription?.plan?.features;
  return Array.isArray(features) && features.includes("website_builder");
}



// Products the vendor chose to show on the website. Never exposes SKU, tax, cost or exact stock.
async function attachCatalogItems(venue) {
  let items = [];
  try {
    const rows = await ServiceItem.findAll({
      where: { venue_id: venue.id, item_type: "product", is_active: true, show_on_website: true },
      attributes: [
        "id", "name", "default_price", "mrp", "offer_label", "offer_ends_at", "brand", "description",
        "image_url", "category", "variants", "variant_stock", "track_stock", "stock_qty", "low_stock_threshold"
      ],
      order: [["createdAt", "DESC"]],
      limit: 300
    });
    const today = new Date().toISOString().slice(0, 10);
    items = rows.map((r) => {
      const price = Number(r.default_price);
      const mrp = r.mrp !== null && r.mrp !== undefined ? Number(r.mrp) : 0;
      const labels = Array.isArray(r.variants) ? r.variants.map((v) => v.label).filter(Boolean) : [];
      const vs = r.variant_stock || {};
      const perSize = r.track_stock && labels.length > 0 && Object.keys(vs).length > 0;
      const qty = Number(r.stock_qty || 0);
      const threshold = r.low_stock_threshold !== null && r.low_stock_threshold !== undefined ? Number(r.low_stock_threshold) : 5;
      const offerLive = !r.offer_ends_at || String(r.offer_ends_at) >= today;
      return {
        id: r.id,
        title: r.name,
        brand: r.brand || "",
        price,
        mrp: mrp > price ? mrp : null,
        discount_percent: mrp > price ? Math.round(((mrp - price) / mrp) * 100) : 0,
        offer_label: offerLive ? r.offer_label || "" : "",
        description: r.description || "",
        image_url: r.image_url || "",
        category: r.category || "",
        // only sizes that are still available when stock is tracked per size
        variants: perSize ? labels.filter((l) => Number(vs[l] || 0) > 0) : labels,
        in_stock: !r.track_stock || qty > 0,
        low_stock: Boolean(r.track_stock) && qty > 0 && qty <= threshold
      };
    });
  } catch (e) {
    console.error("[CATALOG] could not load website catalog:", e.message);
  }
  venue.setDataValue("catalog_items", items);
}

// General businesses (Other Business): enter services once in the marketplace profile and they also
// appear in the website's "Our Services" section, unless the vendor has added website services of their own.
// Also adds the business type so the website banner shows "CCTV & Security Systems", not "other-business".
function decorateGeneralVenue(venue) {
  if (otherBiz.isGeneralVenue(venue, bizTypeKey)) {
    const own = Array.isArray(venue.services) ? venue.services : [];
    if (!own.length) venue.setDataValue("services", otherBiz.deriveWebsiteServices(venue));
    const types = otherBiz.classifyVenue(venue);
    venue.setDataValue("business_type_label", types.length ? types[0].label : null);
  }
}

async function getPublicVenueBySubdomain(subdomain) {
  const venue = await Venue.findOne({
    where: {
      subdomain,
      is_active: true,
      website_suspended: false // Super Admin switched the website off
      // is_live check removed for dev; add back in production
    }
  });

  if (!venue) {
    throw new AppError("Venue not found", 404);
  }

  // Plan without a website  - behave exactly like a page that doesn't exist.
  if (!(await venueHasWebsiteFeature(venue.id))) {
    throw new AppError("Venue not found", 404);
  }

  venue.setDataValue("page_sections", normalizeSections(venue));
  decorateGeneralVenue(venue);
  await attachCatalogItems(venue);
  return venue;
}

async function getVenueBySubdomainForPreview(subdomain) {
  const venue = await Venue.findOne({ where: { subdomain } });

  if (!venue) {
    throw new AppError("Venue not found", 404);
  }

  venue.setDataValue("page_sections", normalizeSections(venue));
  await attachCatalogItems(venue);
  return venue;
}

async function listAllVenues(query = {}) {
  const page = parseInt(query.page, 10) || 1;
  const limit = parseInt(query.limit, 10) || 50;
  const offset = (page - 1) * limit;

  const where = {};
  where.id = { [Op.notIn]: require("sequelize").literal("(SELECT venue_id FROM demo_accounts)") }; // demo venues live on their own admin page

  if (query.search) {
    where[Op.or] = [
      { hall_name: { [Op.iLike]: `%${query.search}%` } },
      { subdomain: { [Op.iLike]: `%${query.search}%` } },
      { city: { [Op.iLike]: `%${query.search}%` } }
    ];
  }

  if (query.city) where.city = query.city;
  if (query.business_category) where.business_category = query.business_category;
  if (query.is_active !== undefined) where.is_active = query.is_active === "true" || query.is_active === true;

  const { rows, count } = await Venue.findAndCountAll({
    where,
    limit,
    offset,
    order: [["createdAt", "DESC"]],
    include: [
      { model: Subscription, as: "subscription", include: [{ model: Plan, as: "plan" }] },
      { model: User, as: "owner", attributes: ["id", "email"] }
    ]
  });

  return {
    venues: rows,
    pagination: {
      total: count,
      page,
      limit,
      pages: Math.ceil(count / limit)
    }
  };
}

// What is switched off for a venue. Older deactivations only set is_active = false,
// which switched everything off, so that still counts as "all off".
function deactivationState(venue) {
  const all = venue.is_active === false;
  return {
    website: all || !!venue.website_suspended,
    marketplace: all || !!venue.marketplace_suspended,
    application: all || !!venue.app_suspended
  };
}

// Super Admin > Deactivate. Accepts:
//   { website, marketplace, application }  true = switch that part OFF, false = switch it ON
//   { is_active }                          (old format) false = everything off, true = everything on
// is_active is false only when all three parts are off, so every existing check
// that reads is_active keeps working exactly as before.
async function toggleVenueActive(venueId, input) {
  const venue = await Venue.findByPk(venueId);
  if (!venue) throw new AppError("Venue not found", 404);

  const body = input && typeof input === "object" ? input : { is_active: input };
  const KEYS = ["website", "marketplace", "application"];
  const hasParts = KEYS.some((k) => body[k] !== undefined);

  let next;
  if (hasParts) {
    const cur = deactivationState(venue);
    next = {};
    for (const k of KEYS) {
      if (body[k] !== undefined && typeof body[k] !== "boolean") throw new AppError(`"${k}" must be true or false`, 400);
      next[k] = body[k] === undefined ? cur[k] : body[k];
    }
  } else {
    if (body.is_active === undefined) throw new AppError("Nothing to update", 400);
    const off = !body.is_active;
    next = { website: off, marketplace: off, application: off };
  }

  venue.is_active = !(next.website && next.marketplace && next.application);
  venue.website_suspended = next.website;
  venue.marketplace_suspended = next.marketplace;
  venue.app_suspended = next.application;
  await venue.save();
  return venue;
}

async function deleteVenue(venueId) {
  const venue = await Venue.findByPk(venueId);
  if (!venue) throw new AppError("Venue not found", 404);

  await venue.destroy();
  return true;
}
function hasText(value) {
  return typeof value === "string" && value.trim().length > 0;
}

// Decides whether a pluggable website section counts as "filled in" for the setup checklist.
function isPluggableSectionFilled(section, venue) {
  const items = Array.isArray(section.config?.items) ? section.config.items : [];

  // Opening hours are saved by the Opening Hours editor into venue.business_hours,
  // not into the section's items, so check that instead.
  if (section.type === "hours") {
    const bh = venue.business_hours;
    if (bh && typeof bh === "object" && !Array.isArray(bh)) return true;
    return items.length > 0;
  }

  // The banner is filled once it has an entry with text, or the vendor changed the default heading.
  if (section.type === "cta_banner") {
    if (items.some((it) => it && (hasText(it.title) || hasText(it.description)))) return true;
    const heading = section.config?.title;
    const defaultHeading = SECTION_TYPES.cta_banner?.defaultConfig?.title;
    return hasText(heading) && heading.trim() !== defaultHeading;
  }

  return items.length > 0;
}

async function recalculateSetupChecklist(venue) {
  const { Slot } = require("../../database/models");

  const sections = normalizeSections(venue);
  const sectionByType = new Map(sections.map((s) => [s.type, s]));
  const steps = [];

  if (venue.hero_image_url) steps.push("hero_image");

  const aboutSection = sectionByType.get("about");
  if (aboutSection?.visible !== false && venue.about_text) steps.push("about");

  const servicesSection = sectionByType.get("services");
  if (servicesSection?.visible !== false && venue.services?.length > 0) steps.push("services");

  const gallerySection = sectionByType.get("gallery");
  if (gallerySection?.visible !== false && venue.gallery?.length > 0) steps.push("gallery");

  const slotCount = await Slot.count({ where: { venue_id: venue.id, is_active: true } });
  if (slotCount > 0) steps.push("slots");

  // Products added through Products & Catalog (billing items shown on the website)
  let catalogCount = 0;
  try {
    catalogCount = await ServiceItem.count({
      where: { venue_id: venue.id, item_type: "product", is_active: true, show_on_website: true }
    });
  } catch (err) {
    console.error("[CHECKLIST] could not count catalog items:", err.message);
  }

  // Restaurants add dishes in Restaurant > Menu, so the "menu" step is done once they have dishes.
  let foodDishCount = 0;
  try {
    const { subtypeFor } = require("../food/food.constants");
    if (subtypeFor(venue)) {
      const { FoodItem } = require("../food/food.models");
      foodDishCount = await FoodItem.count({ where: { venue_id: venue.id, is_active: true } });
    }
  } catch (err) {
    console.error("[CHECKLIST] could not count food items:", err.message);
  }

  let hasFilledPluggableSection = false;
  sections.forEach((section) => {
    const def = SECTION_TYPES[section.type];
    if (!def?.removable || section.visible === false) return;

    if (section.type === "menu" && foodDishCount > 0) {
      steps.push("menu");
      hasFilledPluggableSection = true;
      return;
    }
    // Slots & Packages are managed on the Slots page and shown automatically
    // on the public site, so "packages" is not a checklist step.
    if (section.type === "packages") return;

    if (section.type === "product_catalog") {
      if (catalogCount > 0 || section.config?.items?.length > 0) {
        steps.push("product_catalog");
        hasFilledPluggableSection = true;
      }
      return;
    }

    if (isPluggableSectionFilled(section, venue)) {
      steps.push(section.type);
      hasFilledPluggableSection = true;
    }
  });

  if (hasFilledPluggableSection) steps.push("pluggable_section");

  const previous = Array.isArray(venue.setup_completed_steps) ? venue.setup_completed_steps : [];
  const changed = previous.length !== steps.length || steps.some((s) => !previous.includes(s));

  if (changed) {
    await Venue.update({ setup_completed_steps: steps }, { where: { id: venue.id } });
    venue.setDataValue("setup_completed_steps", steps);
  }

  return steps;
}

module.exports = {
  createVenue,
  adminCreateVenue,
  impersonateVenueOwner,
  getVenueById,
  getVenuesByOwner,
  updateVenue,
  adminUpdateVenue,
  uploadHeroImage,
  addGalleryImages,
  deleteGalleryImage,
  uploadSectionImage,
  recalculateSetupChecklist,
  getVenueBySubdomainForPreview,
  listAllVenues,
  toggleVenueActive,
  deleteVenue,
  venueHasWebsiteFeature,
  getPublicVenueBySubdomain
};
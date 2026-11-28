// One place that decides how a city name is stored and compared,
// so "bhopal", "Bhopal" and " BHOPAL " are always treated as the same city.

// Used for comparing / grouping: trims, collapses spaces, lowercases.
function cityKey(name) {
    return String(name || "").replace(/\s+/g, " ").trim().toLowerCase();
  }
  
  // Used for saving / showing: "  bHOPAL " -> "Bhopal", "sri ganga-nagar" -> "Sri Ganga-Nagar".
  function normalizeCityName(name) {
    const cleaned = cityKey(name);
    if (!cleaned) return "";
    return cleaned.replace(/(^|[\s\-(])(\p{L})/gu, (_, sep, ch) => sep + ch.toUpperCase());
  }
  
  module.exports = { cityKey, normalizeCityName };
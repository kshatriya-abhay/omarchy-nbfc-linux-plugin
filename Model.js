// Pure helpers for the nbfc fan-control panel. No state — anything stateful
// belongs on Panel.qml.
//
// The nbfc CLI is the single source of truth: `nbfc status` is parsed here
// into fan records, and the panel stages edits (mode / fan / percent) that are
// only written back via `nbfc set` when the user presses Save.

function clampPercent(value) {
  var n = Number(value)
  if (!isFinite(n)) return 50
  return Math.max(0, Math.min(100, Math.round(n)))
}

// "CPU fan" -> "CPU", "GPU fan" -> "GPU". Strips a trailing "fan"/"Fan"
// word; leaves everything else untouched.
function shortName(name) {
  var n = String(name || "").replace(/\s*fan\s*$/i, "").trim()
  return n || String(name || "")
}

// Parse the human-readable `nbfc status` output into fan records.
//
//   Read-only                : false
//   Selected Config Name     : Acer Nitro AN515-57
//
//   Fan Display Name         : CPU fan
//   Temperature              : 62.50
//   Auto Control Enabled     : true
//   Critical Mode Enabled    : false
//   Current Fan Speed        : 59.31
//   Target Fan Speed         : 47.00
//   Fan Speed Steps          : 100
//
// "Current Fan Speed" is a percentage of the config's read range, never RPM.
// (nbfc 0.4 passed out-of-range readings through unchanged, so a config whose
// read range was 0-100 showed raw RPM by accident; nbfc 0.5 clamps them to
// 100.) fanRpm() below turns it back into RPM using the config's read range.
//
// Returns { readOnly, configName, fans: [{ name, shortName, temperature,
// auto, critical, speed, target, steps }] }.
function parseStatus(text) {
  var out = { readOnly: false, configName: "", fans: [] }
  var lines = String(text || "").split("\n")
  var current = null
  var i, line, m, key, value
  for (i = 0; i < lines.length; i++) {
    line = lines[i].replace(/\r$/, "")
    m = line.match(/^\s*([^:]+?)\s*:\s*(.*?)\s*$/)
    if (!m) continue
    key = m[1].replace(/\s+$/, "")
    value = m[2].trim()
    if (key === "Fan Display Name") {
      current = {
        name: value,
        shortName: shortName(value),
        temperature: 0,
        auto: true,
        critical: false,
        speed: 0,
        target: 0,
        steps: 100
      }
      out.fans.push(current)
    } else if (key === "Read-only") {
      out.readOnly = value === "true"
    } else if (key === "Selected Config Name") {
      out.configName = value
    } else if (current) {
      if (key === "Temperature") current.temperature = Number(value)
      else if (key === "Auto Control Enabled") current.auto = value === "true"
      else if (key === "Critical Mode Enabled") current.critical = value === "true"
      else if (key === "Current Fan Speed") current.speed = Number(value)
      else if (key === "Target Fan Speed") current.target = Number(value)
      else if (key === "Fan Speed Steps") current.steps = Number(value)
    }
  }
  return out
}

// Read each fan's read range from an nbfc model config (JSON text).
// With IndependentReadMinMaxValues the range is MinSpeedValueRead..
// MaxSpeedValueRead, otherwise MinSpeedValue..MaxSpeedValue, as in nbfc's
// fan.c. Returns one { min, max } (or null) per fan, in config order; [] when
// the text isn't a usable config. The config is untrusted input: only finite
// numbers in 0-65535 (the EC registers are at most 16 bits) are accepted.
function readRanges(configText) {
  var config
  try {
    config = JSON.parse(String(configText || ""))
  } catch (e) {
    return []
  }
  var fans = config && Array.isArray(config.FanConfigurations) ? config.FanConfigurations : []
  var out = []
  for (var i = 0; i < fans.length && i < 16; i++) {
    var f = fans[i] || {}
    var independent = f.IndependentReadMinMaxValues === true
    var min = Number(independent ? f.MinSpeedValueRead : f.MinSpeedValue)
    var max = Number(independent ? f.MaxSpeedValueRead : f.MaxSpeedValue)
    var valid = isFinite(min) && isFinite(max) && min >= 0 && max >= 0 && min <= 65535 && max <= 65535 && min !== max
    out.push(valid ? { min: min, max: max } : null)
  }
  return out
}

// RPM for a fan reported at speedPercent of its read range, or -1 when the
// range isn't in RPM. A range topping out at 100 or less is a percentage
// scale (the fan's speed register isn't RPM, or the config never set an RPM
// range), so there is no RPM to show, with one exception: a "percentage"
// above 100 on such a range is nbfc 0.4 passing an out-of-range raw reading
// through, which for these configs is the fan's RPM.
function fanRpm(speedPercent, range) {
  var p = Number(speedPercent)
  if (!range || !isFinite(p)) return -1
  if (Math.max(range.min, range.max) <= 100) return p > 100 ? Math.round(p) : -1
  return Math.max(0, Math.round(range.min + (p / 100) * (range.max - range.min)))
}

// Derive the applied (on-system) UI state from a fan list:
//   - all fans in auto   -> mode "auto" (fan/percent irrelevant)
//   - one fan manual     -> mode "manual" selecting that fan at its target %
//   - all fans manual at the same % -> mode "manual", "all fans" at that %
//   - otherwise          -> first manual fan at its target %
// Returns { mode, fanIndex, percent } where fanIndex -1 = all fans.
function deriveApplied(fans) {
  var manual = []
  var i
  for (i = 0; i < fans.length; i++) if (!fans[i].auto) manual.push(i)
  if (manual.length === 0) return { mode: "auto", fanIndex: -1, percent: 50 }

  var first = manual[0]
  var allManual = manual.length === fans.length
  var same = true
  for (i = 0; i < manual.length; i++) {
    if (Math.round(fans[manual[i]].target) !== Math.round(fans[first].target)) same = false
  }
  if (allManual && same) return { mode: "manual", fanIndex: -1, percent: clampPercent(fans[first].target) }
  return { mode: "manual", fanIndex: first, percent: clampPercent(fans[first].target) }
}

// ASCII fan art: 2 frames the fan oscillates between to look like it spins —
// one with vertical/horizontal spokes (cross), one with diagonal spokes (X).
// The swap rate comes from spinInterval() below. Both frames are 5 chars wide
// so the art box stays put as they alternate.
var FAN_FRAMES = [
  // Frame 0: Cross (+)
  " .---.  \n /  |  \\ \n |--()--|\n \\  |  / \n  '---' ",

  // Frame 1: Diagonal (x)
  " .---.  \n / \\ / \\ \n |  ()  |\n \\ / \\ / \n  '---' "
];

// Swap interval (ms) for the fan art at a given speed percent (0-100).
// Lower speeds turn slower, higher speeds faster, per the speed quartiles.
function spinInterval(speedPercent) {
  var p = Number(speedPercent) || 0
  if (p < 25) return 1000
  if (p < 50) return 500
  if (p < 75) return 333
  return 250
}

if (typeof module !== "undefined") {
  module.exports = {
    clampPercent: clampPercent,
    shortName: shortName,
    parseStatus: parseStatus,
    readRanges: readRanges,
    fanRpm: fanRpm,
    deriveApplied: deriveApplied,
    FAN_FRAMES: FAN_FRAMES,
    spinInterval: spinInterval
  }
}
const fs = require("fs");
const os = require("os");

/**
 * Detect container cgroup memory limit (in MB) when running under Docker/ECS,
 * falling back to os.totalmem() on bare metal or Windows.
 */
function getEffectiveMemoryMb() {
  const hostMemMb = Math.round(os.totalmem() / (1024 * 1024));
  const cgroupPaths = [
    "/sys/fs/cgroup/memory.max",
    "/sys/fs/cgroup/memory/memory.limit_in_bytes",
  ];

  for (const p of cgroupPaths) {
    try {
      if (!fs.existsSync(p)) continue;
      const raw = fs.readFileSync(p, "utf8").trim();
      if (!raw || raw === "max") continue;
      const bytes = Number(raw);
      if (Number.isFinite(bytes) && bytes > 0) {
        const limitMb = Math.round(bytes / (1024 * 1024));
        if (limitMb > 0 && limitMb < hostMemMb) {
          return limitMb;
        }
      }
    } catch (_err) {}
  }

  return hostMemMb;
}

function isLowMemoryEnvironment() {
  return getEffectiveMemoryMb() <= 1024;
}

module.exports = {
  getEffectiveMemoryMb,
  isLowMemoryEnvironment,
};

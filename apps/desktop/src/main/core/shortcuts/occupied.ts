export function isSimulatedOccupiedShortcut(accelerator: string): boolean {
  if (process.env.XHELPER_TEST_MODE !== '1') return false;
  const occupiedSim = process.env.XHELPER_SIMULATE_OCCUPIED_SHORTCUT;
  if (!occupiedSim) return false;
  return occupiedSim
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean)
    .includes(accelerator.toLowerCase());
}

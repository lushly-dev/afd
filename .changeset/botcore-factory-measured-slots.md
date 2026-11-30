---
"lushly-botcore": minor
---

### Added

- **`botcore-factory` measures the lane host's `suggestedSlots`:** while exactly one validation runs on the lane host, each lane step samples memory in use above the baseline read when it started and CPU busy in cores' worth (the new `Machine.cpu_busy_cores`: `GetSystemTimes` on Windows, the one-minute load average elsewhere). A validation that passed with a sample and no overlap (another validation or a coverage run) puts `peakMemoryGb` and `peakCpuCores` on its `validated` record. From the third such validation the lane publishes its host record with `measured: true`, the largest of the last five peaks, `measuredAt`, `measuredValidations` and `suggestedSlots = max(1, min(floor(0.8 * memoryGb / peakMemoryGb), floor(cores / peakCpuCores), 4))`, so `dial-set lane.slots` can go above 1. `lane-host-probe` carries the measurement over, and `lane-status` shows it as `slots.capacity`. A failed reading or publish never fails a lane step; it shows as `slots.capacity.measureError` (#3498).

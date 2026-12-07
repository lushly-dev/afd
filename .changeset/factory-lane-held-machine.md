---
"lushly-botcore": patch
---

### Fixed

- **The factory lane validates again a machine pass whose final stop was not confirmed** ([#4276](https://github.com/lushly-dev/afd/issues/4276)). When a Loam OS run passed but its final stop was not confirmed (`stopUnconfirmed`), the host copied no verify record, so the lane used to eject the branch at the push as `final-failed`. That blamed the branch for the host's fault. The lane now treats such a pass as a host fault and validates the branch again in a new machine (`rerun` `stop-unconfirmed`), counted with the host's other faults for that head. It destroys the held machine first, which releases the hold only once the container is shown gone. When the destroy cannot confirm that, or the call fails, the branch cannot validate again, since Loam OS gives a branch one machine: the lane emits a `machine-held` event naming the machine (`machineId`) and the run (`machineRun`) and pauses until the operator releases it and resumes the lane; only `event-resolve` answers the event. Lane events now show `machineId` and `machineRun`, so an `ejected` event's `machineRun` also reaches the foreman.

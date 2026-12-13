# Protecting a retained assignment

The gateway portion of #5072 is an offline integration boundary. No production authority or
public hold command is installed. Only a trusted adapter with exclusive access to the original
operation could prepare or resume a fence. The isolated tests supply this adapter.

## Taking the fence

Under the shared gateway state lock, obtain an exclusive, current observation of the exact
operation, including its generation, claim incarnation and full private hold binding. The
authority owns the independent checks of the head, membership, ownership, ledger freshness
and completion of earlier effects, including operations outside the gateway. It must keep
that evidence valid through persistence and reject rollback. A public receipt omits the
binding. A lane that cannot obtain exclusive evidence must keep the original seat occupied.

Persist exclusion before confirming drainage. An uncertain write, pending claim, review,
merge or publication keeps the fence in place. Reconcile the same operation against durable
evidence before retrying. Never infer success from a timeout or issue a replacement proof
to get around pending work. A restart loads the same protections. Commands check the resources
they can change, including secondary issues, writer identity and publication targets.
An old inbox reference with no reliable branch association needs independent reconciliation
before deletion. A known disjoint assignment can still progress.

## Resumption

Only the full matching committed resume for the same owner after capacity reacquisition
can remove exclusion. Publish the completed operation and remove the active record in one
state update. A lost reply can be reconciled against that exact record. An old generation
cannot authorize another transition.

The exclusive foreman retains control of adoption and use. Checkpoint recovery (#5085),
local execution control, direct publication controls, and prevention of untracked session
resumption remain separate prerequisites. Gateway protection alone never frees capacity.

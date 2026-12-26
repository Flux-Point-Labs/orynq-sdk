# Compare a dispatch ledger with a destination inventory

Use one plan for one tenant, destination, stage and half-open observation window in Unix seconds. Examples of distinct stages are saved copy, recipient delivery and filing. An accepted submission can still lack every one of those outcomes.

1. Take the dispatcher's own list of attempts due for this stage, including uncertain responses and any older work whose outcome is due in the window. Acknowledgment describes the attempt only. Pin the plan independently with `destinationPlanRef` before reading the destination. Use null for an unknown dispatch inventory and an empty array only for a confirmed empty one.
2. Collect the provider's whole scoped population with a separate reader, including manual activity and records without correlation IDs. Do not limit the inventory to IDs the dispatcher knows. Capture the exclusive coverage end, last scan position, pagination result, exceptions and skipped scopes. Supply only records from the stated tenant and destination. The caller must verify these boundaries and the reader's provenance.
3. For each side independently render the same stage-specific normalized projection. Include its exact field names and a private digest in `requestRef`. Bind the recipient, content and attachment version where observable. Use the original request reference only if the reader can actually reproduce it. A transformed or omitted field may require a different profile. An empty or different observed field set cannot confirm a match.
4. Call `reconcileDestination(plan, inventory, trustedPlanRef)`. Resolve every difference with the destination owner. Preserve the result and raw evidence in private custody. A report only describes the supplied evidence. The SDK neither fetches the inventory nor verifies a provider signature.

## Read the result

A duplicate means more than one distinct external ID for one operation. Each copy retains its own status, field inventory and difference names, even on a partial scan. Repeated external IDs make the input ambiguous and are rejected. An unlinked record can be manual work or delayed evidence. Missing is reported only after a full scan of the window. A partial scan can still show a known difference. A matching individual record cannot establish a complete population.

Preserve the original operation ID while investigating. When recording a result in the operation journal, independently verify the original operation, exact submitted request and the required destination stage. A stage projection alone may not cover the complete operation. Never authorize a repeated call from an incomplete or missing result.

For a mail adapter, [Microsoft Graph accepts a send for processing](https://learn.microsoft.com/en-us/graph/api/user-sendmail?view=graph-rest-1.0). When using an [immutable draft ID](https://learn.microsoft.com/en-us/graph/outlook-immutable-id), set `expectedExternalId` for the saved-copy stage. Allow for the copy to appear later. A saved copy does not establish recipient delivery. See the [offline examples](../tests/destination.test.ts).

# Go-live changes

One change turns on Salesforce Tasks. Until it is made, every request is routed and recorded, but no Task is created.

- node "Create Task now?" rulesConditionalConfig.rules.0.condition.items.0.value: "off" → "live"

"Routing settings" always gives the release value "live", so the rule can match only after this change. The rule's second condition still limits Tasks to webhook submissions, so CSV rows never create one.

Build confirms the path by reading the node back. The key that holds a rule's comparison value is inferred from Clay's docs, not verified.

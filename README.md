# xtrac-plugin-model-router

Routes complex prompts to Sonnet while keeping most interactions on Haiku. Conservative compound-pattern matching — no external API calls, <1ms overhead.

Plugin id: `xtrac-model-router` · version: `4.0.0`

## Install (via OpenClaw gateway)

```json
{
  "plugins": {
    "install": [
      { "source": "npm", "spec": "github:Anilsworld/xtrac-plugin-model-router#v4.0.0" }
    ]
  }
}
```

Or pin by commit SHA for reproducible installs:

```json
{ "source": "npm", "spec": "github:Anilsworld/xtrac-plugin-model-router#<sha>" }
```

## Origin

Relocated from `xTrac-AI/extensions/xtrac-model-router/` as part of Track 3 (zero fork-core dependencies, upstream-primitive-only).
